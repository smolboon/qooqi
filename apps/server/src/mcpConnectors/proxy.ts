// FILE: proxy.ts
// Purpose: Forwards one MCP Streamable HTTP exchange from a provider session to a
//   connector's upstream server and returns a plain JSON answer.
// Layer: Connectors runtime (promise-based; driven by the McpConnectors layer)
// Exports: forwardMcpConnectorRequest, SseJsonRpcCollector, jsonRpcRequestIds,
//   jsonRpcErrorResult

import { hasMcpControlChars, validateMcpConnectorHeaderName } from "@qooqi/shared/mcpConnectors";
import {
  OutboundHttpError,
  outboundHttp,
  type OutboundHttpPolicy,
  type OutboundHttpResponse,
} from "@qooqi/shared/outboundHttp";

export const MCP_CONNECTOR_PROXY_TIMEOUT_MS = 5 * 60_000;
export const MCP_CONNECTOR_PROXY_MAX_REQUEST_BYTES = 1024 * 1024;
export const MCP_CONNECTOR_PROXY_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const UTF8_DECODER = new TextDecoder();
const CRLF_RE = /\r\n?/gu;
const AUTH_RESOURCE_METADATA_RE = /resource_metadata="([^"]*)"/u;
const AUTH_SCOPE_RE = /scope="([^"]*)"/u;
// Advertised by the probe; servers negotiate down when they need to.
export const MCP_CONNECTOR_PROTOCOL_VERSION = "2025-06-18";

export type McpConnectorProxyBody =
  | { readonly kind: "json"; readonly value: unknown }
  | { readonly kind: "text"; readonly value: string; readonly contentType: string }
  | { readonly kind: "empty" };

export interface McpConnectorProxyResult {
  readonly status: number;
  /** Upstream `Mcp-Session-Id`, passed back so the client keeps its session. */
  readonly sessionId: string | null;
  readonly body: McpConnectorProxyBody;
}

export interface McpConnectorAuthHeader {
  readonly name: string;
  readonly value: string;
}

export interface McpConnectorUpstreamRequest {
  readonly url: string;
  readonly method: "POST" | "DELETE";
  /** Parsed JSON-RPC message (or legacy batch) for POST. */
  readonly body?: unknown;
  readonly sessionId?: string | undefined;
  readonly protocolVersion?: string | undefined;
  readonly accessToken?: string | undefined;
  /** Server-side API-key auth header injected exclusively at the proxy boundary. */
  readonly authHeader?: McpConnectorAuthHeader | undefined;
  readonly signal?: AbortSignal | undefined;
}

function applyAuthHeader(headers: Headers, authHeader: McpConnectorAuthHeader): boolean {
  const checkedName = validateMcpConnectorHeaderName(authHeader.name);
  if (!checkedName.ok) return false;
  if (!authHeader.value || hasMcpControlChars(authHeader.value)) return false;
  headers.set(checkedName.value, authHeader.value);
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const idKey = (id: unknown): string => JSON.stringify(id);

/** Keys of the request ids a POST expects answers for; notifications have none. */
export function jsonRpcRequestIds(body: unknown): string[] {
  const messages = Array.isArray(body) ? body : [body];
  return messages.flatMap((message) =>
    isRecord(message) &&
    typeof message.method === "string" &&
    "id" in message &&
    message.id !== null &&
    message.id !== undefined
      ? [idKey(message.id)]
      : [],
  );
}

/**
 * A JSON-RPC error for every request in `body`, so the model reads the reason
 * (HTTP-level failures surface to it as an opaque transport error).
 */
export function jsonRpcErrorResult(
  body: unknown,
  message: string,
  fallbackStatus = 502,
): McpConnectorProxyResult {
  const messages = Array.isArray(body) ? body : [body];
  const errors = messages.flatMap((entry) =>
    isRecord(entry) &&
    typeof entry.method === "string" &&
    "id" in entry &&
    entry.id !== null &&
    entry.id !== undefined
      ? [{ jsonrpc: "2.0", id: entry.id, error: { code: -32001, message } }]
      : [],
  );
  if (errors.length === 0) {
    return {
      status: fallbackStatus,
      sessionId: null,
      body: { kind: "json", value: { jsonrpc: "2.0", id: null, error: { code: -32001, message } } },
    };
  }
  return {
    status: 200,
    sessionId: null,
    body: { kind: "json", value: Array.isArray(body) ? errors : errors[0] },
  };
}

/**
 * Incremental `text/event-stream` reader that keeps the JSON-RPC messages
 * and reports when every expected response has arrived, so a stream the
 * server keeps open does not stall the proxy until its deadline.
 */
export class SseJsonRpcCollector {
  private readonly decoder = new TextDecoder();
  private readonly pending: Set<string>;
  private buffer = "";
  private scanOffset = 0;
  private carriageReturn = false;
  readonly messages: unknown[] = [];

  constructor(private readonly expectedIds: ReadonlyArray<string>) {
    this.pending = new Set(expectedIds);
  }

  /** Feeds one chunk; true once all expected responses were seen. */
  push(chunk: Uint8Array): boolean {
    let text = this.decoder.decode(chunk, { stream: true });
    if (this.carriageReturn) text = `\r${text}`;
    // A CRLF split across chunks must not read as two line breaks.
    this.carriageReturn = text.endsWith("\r");
    if (this.carriageReturn) text = text.slice(0, -1);
    const previousLength = this.buffer.length;
    const normalized = text.includes("\r") ? text.replace(CRLF_RE, "\n") : text;
    this.buffer += normalized;
    let pos = 0;
    const searchFrom = Math.max(0, previousLength - 1, this.scanOffset);
    let boundary = this.buffer.indexOf("\n\n", searchFrom);
    while (boundary >= 0) {
      this.readEvent(this.buffer.slice(pos, boundary));
      pos = boundary + 2;
      boundary = this.buffer.indexOf("\n\n", pos);
    }
    if (pos > 0) this.buffer = this.buffer.slice(pos);
    this.scanOffset = Math.max(0, this.buffer.length - 1);
    return this.isComplete();
  }

  finish(): void {
    const rest = this.buffer + this.decoder.decode() + (this.carriageReturn ? "\n" : "");
    this.buffer = "";
    this.scanOffset = 0;
    this.carriageReturn = false;
    if (rest.trim()) this.readEvent(rest.includes("\r") ? rest.replace(CRLF_RE, "\n") : rest);
  }

  isComplete(): boolean {
    return this.expectedIds.length > 0 && this.pending.size === 0;
  }

  /** Responses to the expected ids, in request order. */
  responses(): unknown[] {
    const byId = new Map<string, unknown>();
    for (const message of this.messages) {
      if (isRecord(message) && "id" in message && ("result" in message || "error" in message)) {
        byId.set(idKey(message.id), message);
      }
    }
    return this.expectedIds.flatMap((id) => (byId.has(id) ? [byId.get(id)] : []));
  }

  private readEvent(raw: string): void {
    let data = "";
    let hasData = false;
    let cursor = 0;
    const length = raw.length;
    while (cursor <= length) {
      const newline = raw.indexOf("\n", cursor);
      const end = newline === -1 ? length : newline;
      if (raw.startsWith("data:", cursor)) {
        const valueStart = raw.charCodeAt(cursor + 5) === 0x20 ? cursor + 6 : cursor + 5;
        const piece = raw.slice(valueStart, end);
        data = hasData ? `${data}\n${piece}` : piece;
        hasData = true;
      }
      if (newline === -1) break;
      cursor = newline + 1;
    }
    if (!hasData || !data.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (Array.isArray(parsed)) {
      for (let index = 0; index < parsed.length; index += 1) {
        const message = parsed[index];
        this.messages.push(message);
        if (isRecord(message) && "id" in message && ("result" in message || "error" in message)) {
          this.pending.delete(idKey(message.id));
        }
      }
    } else {
      this.messages.push(parsed);
      if (isRecord(parsed) && "id" in parsed && ("result" in parsed || "error" in parsed)) {
        this.pending.delete(idKey(parsed.id));
      }
    }
  }
}

// One admission gate per server: a slow vendor must not queue every other
// connector (or the Settings probe) behind its long-running tool calls.
function proxyPolicy(url: string): OutboundHttpPolicy {
  const origin = new URL(url).origin;
  return {
    service: `mcp-connector-proxy:${origin}`,
    allowedOrigins: [origin],
    timeoutMs: MCP_CONNECTOR_PROXY_TIMEOUT_MS,
    maxRequestBytes: MCP_CONNECTOR_PROXY_MAX_REQUEST_BYTES,
    maxResponseBytes: MCP_CONNECTOR_PROXY_MAX_RESPONSE_BYTES,
    maxRedirects: 0,
    maxConcurrent: 8,
    maxQueued: 64,
    requirePublicAddress: true,
    allowLoopbackHttp: "ipv4-subnet",
  };
}

const isEventStream = (headers: Headers) =>
  (headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream");
const isJson = (headers: Headers) =>
  (headers.get("content-type") ?? "").toLowerCase().includes("json");

/**
 * Sends the exchange upstream. SSE answers are collapsed to their JSON-RPC
 * responses (the gateway has no standalone stream, so server-initiated
 * notifications in the stream are dropped). Network failures resolve to a
 * JSON-RPC error rather than throwing.
 */
export async function forwardMcpConnectorRequest(
  request: McpConnectorUpstreamRequest,
  displayName: string,
): Promise<McpConnectorProxyResult> {
  const requestIds = request.method === "POST" ? jsonRpcRequestIds(request.body) : [];
  const headers = new Headers({ accept: "application/json, text/event-stream" });
  if (request.method === "POST") headers.set("content-type", "application/json");
  if (request.sessionId) headers.set("mcp-session-id", request.sessionId);
  if (request.protocolVersion) headers.set("mcp-protocol-version", request.protocolVersion);
  if (request.authHeader) {
    if (!applyAuthHeader(headers, request.authHeader)) {
      return jsonRpcErrorResult(
        request.body,
        `Qooqi could not apply authentication headers for ${displayName}.`,
      );
    }
  } else if (request.accessToken) {
    headers.set("authorization", `Bearer ${request.accessToken}`);
  }

  let collector: SseJsonRpcCollector | undefined;
  let response: OutboundHttpResponse;
  try {
    response = await outboundHttp.request({
      policy: proxyPolicy(request.url),
      url: request.url,
      method: request.method,
      headers,
      ...(request.method === "POST" ? { body: JSON.stringify(request.body) } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
      stopReadingAfter: (chunk, responseHeaders) => {
        if (!isEventStream(responseHeaders)) return false;
        collector ??= new SseJsonRpcCollector(requestIds);
        return collector.push(chunk);
      },
    });
  } catch (cause) {
    const message =
      cause instanceof OutboundHttpError && cause.code === "timeout"
        ? `${displayName} did not answer in time.`
        : cause instanceof OutboundHttpError && cause.code === "response-too-large"
          ? `${displayName} sent a response larger than Qooqi accepts.`
          : `Qooqi could not reach ${displayName}.`;
    return jsonRpcErrorResult(request.body, message);
  }

  const sessionId = response.headers.get("mcp-session-id");
  if (isEventStream(response.headers) && response.status < 300) {
    collector ??= new SseJsonRpcCollector(requestIds);
    if (!collector.isComplete()) collector.finish();
    if (requestIds.length === 0) return { status: 202, sessionId, body: { kind: "empty" } };
    const responses = collector.responses();
    if (!collector.isComplete()) {
      return jsonRpcErrorResult(
        request.body,
        `${displayName} closed the stream without answering every request.`,
      );
    }
    return {
      status: 200,
      sessionId,
      body: { kind: "json", value: Array.isArray(request.body) ? responses : responses[0] },
    };
  }
  if (response.body.byteLength === 0) {
    return { status: response.status, sessionId, body: { kind: "empty" } };
  }
  const text = UTF8_DECODER.decode(response.body);
  if (isJson(response.headers)) {
    try {
      return {
        status: response.status,
        sessionId,
        body: { kind: "json", value: JSON.parse(text) },
      };
    } catch {
      // Fall through and pass the text along unchanged.
    }
  }
  return {
    status: response.status,
    sessionId,
    body: {
      kind: "text",
      value: text,
      contentType: response.headers.get("content-type") ?? "text/plain; charset=utf-8",
    },
  };
}

export type McpConnectorProbeResult =
  | { readonly kind: "open" }
  | {
      readonly kind: "oauth";
      readonly resourceMetadataUrl: string | undefined;
      readonly scope: string | undefined;
    }
  | { readonly kind: "unavailable"; readonly message: string };

function authenticateParameter(
  header: string,
  name: "resource_metadata" | "scope",
): string | undefined {
  const pattern = name === "resource_metadata" ? AUTH_RESOURCE_METADATA_RE : AUTH_SCOPE_RE;
  const match = pattern.exec(header);
  return match?.[1] || undefined;
}

/** Sends an `initialize` probe (optionally authenticated via an API-key header). */
export async function probeMcpConnector(
  url: string,
  displayName: string,
  clientVersion: string,
  options?: { readonly authHeader?: McpConnectorAuthHeader | undefined },
): Promise<McpConnectorProbeResult> {
  const body = {
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: {
      protocolVersion: MCP_CONNECTOR_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "Qooqi", version: clientVersion },
    },
  };
  const headers = new Headers({
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  });
  if (options?.authHeader && !applyAuthHeader(headers, options.authHeader)) {
    return {
      kind: "unavailable",
      message: `Invalid authentication header configuration for ${displayName}.`,
    };
  }
  let collector: SseJsonRpcCollector | undefined;
  let response: OutboundHttpResponse;
  try {
    response = await outboundHttp.request({
      policy: {
        ...proxyPolicy(url),
        service: "mcp-connector-probe",
        timeoutMs: new URL(url).protocol === "http:" ? 2_000 : 20_000,
        maxResponseBytes: 1024 * 1024,
      },
      url,
      method: "POST",
      headers,
      body: JSON.stringify(body),
      stopReadingAfter: (chunk, responseHeaders) => {
        if (!isEventStream(responseHeaders)) return false;
        collector ??= new SseJsonRpcCollector([idKey(0)]);
        return collector.push(chunk);
      },
    });
  } catch {
    return { kind: "unavailable", message: `Qooqi could not reach ${displayName}.` };
  }
  if (response.status === 401) {
    const challenge = response.headers.get("www-authenticate") ?? "";
    return {
      kind: "oauth",
      resourceMetadataUrl: authenticateParameter(challenge, "resource_metadata"),
      scope: authenticateParameter(challenge, "scope"),
    };
  }
  if (response.status >= 200 && response.status < 300) {
    // Close the probe session, if the server keeps one.
    const sessionId = response.headers.get("mcp-session-id");
    if (sessionId) {
      void forwardMcpConnectorRequest(
        {
          url,
          method: "DELETE",
          sessionId,
          ...(options?.authHeader ? { authHeader: options.authHeader } : {}),
        },
        displayName,
      );
    }
    let answer: unknown;
    if (isEventStream(response.headers)) {
      collector?.finish();
      answer = collector?.responses()[0];
    } else if (isJson(response.headers)) {
      try {
        answer = JSON.parse(UTF8_DECODER.decode(response.body));
      } catch {
        /* Not an MCP response. */
      }
    }
    // A website, login page, 202 stream acknowledgement or JSON-RPC error
    // must not be saved as a connected MCP server.
    const result = isRecord(answer) ? answer.result : undefined;
    if (
      isRecord(answer) &&
      answer.jsonrpc === "2.0" &&
      answer.id === 0 &&
      !("error" in answer) &&
      isRecord(result) &&
      typeof result.protocolVersion === "string" &&
      isRecord(result.capabilities) &&
      isRecord(result.serverInfo) &&
      typeof result.serverInfo.name === "string" &&
      typeof result.serverInfo.version === "string"
    ) {
      return { kind: "open" };
    }
    return {
      kind: "unavailable",
      message: `${displayName} did not return a valid MCP initialize response.`,
    };
  }
  if (response.status === 403) {
    return { kind: "unavailable", message: `${displayName} refused the connection.` };
  }
  if (response.status === 404 || response.status === 405) {
    return { kind: "unavailable", message: `No MCP server answered at this URL.` };
  }
  return {
    kind: "unavailable",
    message: `${displayName} answered with HTTP ${response.status}.`,
  };
}
