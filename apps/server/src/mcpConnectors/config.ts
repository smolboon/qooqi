import { homedir } from "node:os";
import * as Path from "node:path";
import { McpConnectorConnectInput } from "@qooqi/contracts";
import {
  hasMcpControlChars,
  MCP_CONNECTOR_MAX_HEADER_PREFIX_LENGTH,
  validateMcpConnectorEnvVarName,
  validateMcpConnectorHeaderName,
  validateMcpConnectorHeaderValue,
} from "@qooqi/shared/mcpConnectors";
import { Schema } from "effect";

const HOME_PREFIX_RE = /^~[/\\]/u;
const decodeConnectorConnectInput = Schema.decodeUnknownSync(McpConnectorConnectInput);

const expandHome = (value: string) =>
  value === "~"
    ? homedir()
    : HOME_PREFIX_RE.test(value)
      ? Path.join(homedir(), value.slice(2))
      : value;

function validateEnvRecord(
  env: Readonly<Record<string, string>> | undefined,
  enforceRestrictedNames: boolean,
): void {
  if (!env) return;
  const entries = Object.entries(env);
  if (entries.length > 128) throw new Error("Use at most 128 environment variables.");
  for (const [key, value] of entries) {
    if (value.includes("\0")) {
      throw new Error("MCP process settings cannot contain NUL characters.");
    }
    if (enforceRestrictedNames) {
      const checked = validateMcpConnectorEnvVarName(key);
      if (!checked.ok) throw new Error(checked.reason);
    }
  }
}

export function normalizeConnectorInput(raw: unknown, cwd = homedir()): McpConnectorConnectInput {
  let input: McpConnectorConnectInput;
  try {
    input = decodeConnectorConnectInput(raw);
  } catch {
    throw new Error(
      "Provide a preset, a URL, or a name, command and argument array. Environment keys must be valid variable names.",
    );
  }

  if ("command" in input) {
    if (
      [input.command, ...input.args, input.cwd ?? "", ...Object.values(input.env ?? {})].some(
        (value) => value.includes("\0"),
      )
    ) {
      throw new Error("MCP process settings cannot contain NUL characters.");
    }
    validateEnvRecord(input.env, input.authKind === "api-key-env");
    if (
      input.authKind === "api-key-env" &&
      Object.values(input.env ?? {}).every((value) => value.trim().length === 0)
    ) {
      throw new Error("Provide at least one environment credential for an API-key env connector.");
    }
    return {
      ...input,
      command: expandHome(input.command),
      args: input.args.map(expandHome),
      cwd: Path.resolve(cwd, expandHome(input.cwd ?? cwd)),
    };
  }

  if (input.headerName !== undefined) {
    const checkedName = validateMcpConnectorHeaderName(input.headerName);
    if (!checkedName.ok) throw new Error(checkedName.reason);
  }
  if (input.headerPrefix !== undefined) {
    if (
      hasMcpControlChars(input.headerPrefix) ||
      input.headerPrefix.length > MCP_CONNECTOR_MAX_HEADER_PREFIX_LENGTH
    ) {
      throw new Error("Invalid API-key header prefix.");
    }
  }
  if (input.apiKey !== undefined) {
    const checkedValue = validateMcpConnectorHeaderValue(input.headerPrefix ?? "", input.apiKey);
    if (!checkedValue.ok) throw new Error(checkedValue.reason);
  }
  if ("presetId" in input) {
    validateEnvRecord(input.env, true);
    if (input.cwd !== undefined) {
      if (input.cwd.includes("\0")) {
        throw new Error("MCP process settings cannot contain NUL characters.");
      }
      return {
        ...input,
        cwd: Path.resolve(cwd, expandHome(input.cwd)),
      };
    }
  }
  return input;
}
