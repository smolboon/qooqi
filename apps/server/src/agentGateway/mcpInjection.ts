/**
 * Provider-facing config builders for the Qooqi agent gateway.
 *
 * One shared module shapes the same MCP connection (endpoint URL + per-thread
 * bearer token) into every provider's native MCP configuration format so the
 * injection rules cannot drift between adapters:
 *
 * - Codex: a shared endpoint-only TOML block plus per-thread HTTP authorization,
 *   or the legacy `bearer_token_env_var` transport for environment-based callers.
 * - Claude Agent SDK: `mcpServers` record with an HTTP entry.
 * - ACP agents (cursor/grok/droid/antigravity): `mcpServers` session entries; HTTP when
 *   the agent advertises `mcpCapabilities.http`, otherwise a stdio proxy that
 *   forwards to the HTTP endpoint.
 *
 * @module agentGateway/mcpInjection
 */
import type * as Acp from "@agentclientprotocol/sdk";
import { QOOQI_MCP_SERVER_NAME } from "@qooqi/shared/mcpConnectors";
export { QOOQI_MCP_SERVER_NAME } from "@qooqi/shared/mcpConnectors";

import type {
  AgentGatewayMcpConnection,
  AgentGatewayStdioProxySpawn,
} from "./Services/AgentGatewayCredentials.ts";
import {
  discardResponseBody,
  readResponseJsonWithinLimit,
  withRequestDeadline,
} from "../httpResponseBounds.ts";

export const QOOQI_AGENT_GATEWAY_TOKEN_ENV = "QOOQI_AGENT_GATEWAY_TOKEN";
export const QOOQI_AGENT_GATEWAY_BOOTSTRAP_TOKEN_ENV = "QOOQI_AGENT_GATEWAY_BOOTSTRAP_TOKEN";
export const QOOQI_AGENT_GATEWAY_URL_ENV = "QOOQI_AGENT_GATEWAY_URL";
export const AGENT_GATEWAY_MCP_LIST_TIMEOUT_MS = 30_000;
export const AGENT_GATEWAY_MCP_LIST_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const AGENT_GATEWAY_MCP_CALL_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

function authorizationHeader(connection: AgentGatewayMcpConnection): string {
  return `Bearer ${connection.bearerToken}`;
}

/**
 * Codex reads MCP servers from `config.toml`; the config file is shared by all
 * sessions of one Codex home, so the token is never written into it. Instead
 * the block references an env var for environment-based callers, or omits it
 * when the manager supplies authorization in per-thread protocol configuration.
 *
 * The shell_environment_policy table keeps that env var out of exec tool
 * subprocesses: codex defaults to `ignore_default_excludes = true`, so the
 * built-in *TOKEN* filter is inactive and workspace commands would otherwise
 * inherit the gateway bearer token. Appended per-table, so a user-defined
 * policy table is never duplicated (their policy then governs).
 */
/**
 * Codex cancels an MCP tool call after 60s by default. Qooqi tools that wait on
 * the user (secret requests, approval cards) need longer and bound themselves,
 * the longest at one hour.
 */
export const QOOQI_CODEX_MCP_TOOL_TIMEOUT_SEC = 3_700;
export const AGENT_GATEWAY_MCP_CALL_TIMEOUT_MS = QOOQI_CODEX_MCP_TOOL_TIMEOUT_SEC * 1_000;

export function buildCodexMcpConfigToml(
  endpointUrl: string,
  credentialTransport: "environment" | "thread" = "environment",
): string {
  return [
    `[mcp_servers.${QOOQI_MCP_SERVER_NAME}]`,
    `url = ${JSON.stringify(endpointUrl)}`,
    `tool_timeout_sec = ${QOOQI_CODEX_MCP_TOOL_TIMEOUT_SEC}`,
    ...(credentialTransport === "environment"
      ? [`bearer_token_env_var = ${JSON.stringify(QOOQI_AGENT_GATEWAY_TOKEN_ENV)}`]
      : []),
    "",
    "[shell_environment_policy]",
    `exclude = [${JSON.stringify(QOOQI_AGENT_GATEWAY_TOKEN_ENV)}]`,
  ].join("\n");
}

/** Sent only over the owned app-server pipe, never written to the shared home. */
export function buildCodexMcpThreadConfig(connection: AgentGatewayMcpConnection) {
  const headers = { Authorization: authorizationHeader(connection) };
  const mcpServers: Record<
    string,
    {
      readonly url: string;
      readonly http_headers: Record<string, string>;
      readonly tool_timeout_sec?: number;
    }
  > = {
    [QOOQI_MCP_SERVER_NAME]: {
      url: connection.url,
      http_headers: headers,
      tool_timeout_sec: QOOQI_CODEX_MCP_TOOL_TIMEOUT_SEC,
    },
  };
  // Connectors only exist in the per-thread config: Codex starts servers it
  // first sees here, and the shared config.toml must stay secret-free.
  for (const connector of connection.connectors ?? []) {
    mcpServers[connector.name] = { url: connector.url, http_headers: headers };
  }
  return { mcp_servers: mcpServers };
}

export interface ClaudeMcpHttpServerConfig {
  readonly type: "http";
  readonly url: string;
  readonly headers: Record<string, string>;
}

export interface OpenCodeMcpRemoteServerConfig {
  readonly type: "remote";
  readonly url: string;
  readonly enabled: true;
  readonly headers: Record<string, string>;
  readonly oauth: false;
}

/**
 * OpenCode's dynamic `mcp.add` endpoint is server/directory scoped rather
 * than session scoped. Callers must install this config through either a
 * provider process dedicated to the owning Qooqi thread or an exclusive
 * external-server/directory lock held for the full agent turn.
 */
export function buildOpenCodeMcpServer(
  connection: AgentGatewayMcpConnection,
): OpenCodeMcpRemoteServerConfig {
  return {
    type: "remote",
    url: connection.url,
    enabled: true,
    headers: { Authorization: authorizationHeader(connection) },
    oauth: false,
  };
}

/** Connector proxies in OpenCode's `mcp.add` shape; same scoping rules as above. */
export function buildOpenCodeConnectorMcpServers(
  connection: AgentGatewayMcpConnection,
): Array<{ readonly name: string; readonly config: OpenCodeMcpRemoteServerConfig }> {
  return (connection.connectors ?? []).map((connector) => ({
    name: connector.name,
    config: {
      type: "remote",
      url: connector.url,
      enabled: true,
      headers: { Authorization: authorizationHeader(connection) },
      oauth: false,
    },
  }));
}

export interface AgentGatewayMcpToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export type AgentGatewayMcpFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function postAgentGatewayJsonRpc(input: {
  readonly connection: AgentGatewayMcpConnection;
  readonly method: string;
  readonly params?: Record<string, unknown>;
  readonly signal?: AbortSignal;
  readonly fetch?: AgentGatewayMcpFetch;
  readonly timeoutMs?: number;
  readonly maxResponseBytes: number;
}): Promise<unknown> {
  const id = globalThis.crypto.randomUUID();
  const fetchImpl = input.fetch ?? globalThis.fetch;
  const signal =
    input.timeoutMs !== undefined
      ? withRequestDeadline(input.signal, input.timeoutMs)
      : input.signal;
  const response = await fetchImpl(input.connection.url, {
    method: "POST",
    headers: {
      Authorization: authorizationHeader(input.connection),
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: input.method,
      ...(input.params === undefined ? {} : { params: input.params }),
    }),
    ...(signal === undefined ? {} : { signal }),
  });
  if (!response.ok) {
    await discardResponseBody(response);
    throw new Error(`Qooqi MCP request failed with HTTP ${String(response.status)}.`);
  }
  const payload = await readResponseJsonWithinLimit(response, input.maxResponseBytes);
  if (!isRecord(payload) || payload.jsonrpc !== "2.0") {
    throw new Error("Qooqi MCP returned an invalid JSON-RPC response.");
  }
  if ("error" in payload) {
    const failure = isRecord(payload.error) ? payload.error : null;
    throw new Error(failure?.message ? String(failure.message) : "Qooqi MCP request failed.");
  }
  if (payload.id !== id || !("result" in payload)) {
    throw new Error("Qooqi MCP returned a mismatched JSON-RPC response.");
  }
  return payload.result;
}

/** Load the canonical gateway tool descriptors for native-tool providers. */
export async function listAgentGatewayMcpTools(input: {
  readonly connection: AgentGatewayMcpConnection;
  readonly fetch?: AgentGatewayMcpFetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}): Promise<ReadonlyArray<AgentGatewayMcpToolDescriptor>> {
  const result = await postAgentGatewayJsonRpc({
    ...input,
    method: "tools/list",
    timeoutMs: input.timeoutMs ?? AGENT_GATEWAY_MCP_LIST_TIMEOUT_MS,
    maxResponseBytes: input.maxResponseBytes ?? AGENT_GATEWAY_MCP_LIST_MAX_RESPONSE_BYTES,
  });
  if (!isRecord(result) || !Array.isArray(result.tools)) {
    throw new Error("Qooqi MCP tools/list returned an invalid tool catalog.");
  }
  return result.tools.map((value) => {
    if (
      !isRecord(value) ||
      typeof value.name !== "string" ||
      typeof value.description !== "string" ||
      !isRecord(value.inputSchema)
    ) {
      throw new Error("Qooqi MCP tools/list returned an invalid tool descriptor.");
    }
    return {
      name: value.name,
      description: value.description,
      inputSchema: value.inputSchema,
    };
  });
}

/** Invoke the canonical gateway dispatcher through its authenticated MCP route. */
export function callAgentGatewayMcpTool(input: {
  readonly connection: AgentGatewayMcpConnection;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly fetch?: AgentGatewayMcpFetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}): Promise<unknown> {
  const timeoutMs =
    input.timeoutMs ?? (input.signal === undefined ? AGENT_GATEWAY_MCP_CALL_TIMEOUT_MS : undefined);
  return postAgentGatewayJsonRpc({
    connection: input.connection,
    method: "tools/call",
    params: { name: input.name, arguments: input.arguments },
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    maxResponseBytes: input.maxResponseBytes ?? AGENT_GATEWAY_MCP_CALL_MAX_RESPONSE_BYTES,
    ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
}

export function buildClaudeMcpServers(
  connection: AgentGatewayMcpConnection,
): Record<string, ClaudeMcpHttpServerConfig> {
  const headers = { Authorization: authorizationHeader(connection) };
  const servers: Record<string, ClaudeMcpHttpServerConfig> = {
    [QOOQI_MCP_SERVER_NAME]: { type: "http", url: connection.url, headers },
  };
  for (const connector of connection.connectors ?? []) {
    servers[connector.name] = { type: "http", url: connector.url, headers };
  }
  return servers;
}

export type AcpStdioProxySpawn = AgentGatewayStdioProxySpawn;

// Structural view of an ACP initialize response so callers with untyped
// (raw JSON) responses can reuse the same transport negotiation.
export interface AcpInitializeCapabilitiesView {
  readonly agentCapabilities?: {
    readonly mcpCapabilities?: {
      readonly http?: boolean;
    };
  } | null;
}

/**
 * Build the `mcpServers` entries for an ACP `session/new` / `session/load`
 * payload. Prefers the HTTP transport when the agent advertises support and
 * falls back to the stdio->HTTP proxy script otherwise (stdio is the ACP
 * baseline every agent must accept).
 */
export function buildAcpQooqiMcpServers(input: {
  readonly connection: AgentGatewayMcpConnection;
  readonly initializeResult: AcpInitializeCapabilitiesView;
  readonly stdioProxy: AcpStdioProxySpawn;
}): Array<Acp.McpServer> {
  const supportsHttp = input.initializeResult.agentCapabilities?.mcpCapabilities?.http === true;
  if (supportsHttp) {
    const headers = [{ name: "Authorization", value: authorizationHeader(input.connection) }];
    return [
      { type: "http", name: QOOQI_MCP_SERVER_NAME, url: input.connection.url, headers },
      ...(input.connection.connectors ?? []).map(
        (connector): Acp.McpServer => ({
          type: "http",
          name: connector.name,
          url: connector.url,
          headers: [...headers],
        }),
      ),
    ];
  }
  return [
    {
      name: QOOQI_MCP_SERVER_NAME,
      command: input.stdioProxy.command,
      args: [...input.stdioProxy.args],
      env: [
        { name: QOOQI_AGENT_GATEWAY_URL_ENV, value: input.connection.url },
        { name: QOOQI_AGENT_GATEWAY_TOKEN_ENV, value: input.connection.bearerToken },
        // Provider environments strip this flag; the desktop proxy still needs Node mode.
        { name: "ELECTRON_RUN_AS_NODE", value: "1" },
      ],
    },
    ...(input.connection.connectors ?? []).map((connector) => ({
      name: connector.name,
      command: input.stdioProxy.command,
      args: [...input.stdioProxy.args],
      env: [
        { name: QOOQI_AGENT_GATEWAY_URL_ENV, value: connector.url },
        { name: QOOQI_AGENT_GATEWAY_TOKEN_ENV, value: input.connection.bearerToken },
        { name: "ELECTRON_RUN_AS_NODE", value: "1" },
      ],
    })),
  ];
}
