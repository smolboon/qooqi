import type { ProviderKind, ThreadId } from "@qooqi/contracts";
import { Cause, Effect } from "effect";

import { isSensitiveKey } from "../../sensitiveKeys.ts";
import type { EventNdjsonLogger } from "../Layers/EventNdjsonLogger.ts";
import type {
  AcpProtocolLogEvent,
  AcpSessionRequestLogEvent,
  AcpSessionRuntimeOptions,
} from "./AcpSessionRuntime.ts";

export const ACP_LOG_REDACTED_VALUE = "[REDACTED]";

const utf8Decoder = new TextDecoder();
const WHITESPACE_OR_DELIMITER_PATTERN = /[\s:=]/u;
const WHITESPACE_PATTERN = /\s/u;

const URL_CREDENTIALS_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:]*:[^/\s]+@/giu;
const QUERY_SECRET_PARAM_PATTERN =
  /([?&](?:access[-_]?token|api[-_]?key|api[-_]?token|auth|auth[-_]?token|authorization|client[-_]?secret|cookie|credential|credentials|id[-_]?token|passphrase|passwd|password|private[-_]?key|refresh[-_]?token|secret|secret[-_]?key|session[-_]?token|token)=)[^&#\s]*/giu;
const SCHEMED_CREDENTIAL_PATTERN =
  /\b(bearer|basic|digest|apikey|api[_-]?key)\s+[A-Za-z0-9._~+/=-]+/giu;
const COOKIE_HEADER_PATTERN = /\b((?:set[-_ ]?cookie|cookie)\s*:\s*)[^,\r\n]+/giu;
const JSON_KEY_VALUE_PATTERN = /("((?:\\[\s\S]|[^"\\])*)"\s*:\s*")((?:\\[\s\S]|[^"\\])*)"/giu;
const NAMED_VALUE_PATTERN =
  /("name"\s*:\s*")((?:\\[\s\S]|[^"\\])*)("\s*,\s*"value"\s*:\s*")((?:\\[\s\S]|[^"\\])*)"/giu;
const HEADER_VALUE_PATTERN =
  /\b(([A-Za-z0-9_-]+(?:\s+[A-Za-z0-9_-]+)*)\s*:\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/giu;
const ENV_ASSIGNMENT_PATTERN =
  /\b([A-Za-z0-9_.-]+)\s*=\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[^\s"',}\]]+)/gu;

const SENSITIVE_ENV_NAME_SUFFIXES = [
  "accesskeyid",
  "apikey",
  "passphrase",
  "passwd",
  "password",
  "privatekey",
  "pwd",
  "secret",
  "secretkey",
  "token",
] as const;

/** True for environment/credential names (e.g. `AWS_SECRET_ACCESS_KEY`). */
function isSensitiveEnvName(name: string): boolean {
  if (isSensitiveKey(name)) {
    return true;
  }
  const normalized = name.replace(/[^a-z0-9]/giu, "").toLowerCase();
  return SENSITIVE_ENV_NAME_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

function jsonKeyValueReplacement(match: string, keyPrefix: string, key: string): string {
  if (!isSensitiveKey(key) || match.includes(ACP_LOG_REDACTED_VALUE)) {
    return match;
  }
  return `${keyPrefix}${ACP_LOG_REDACTED_VALUE}"`;
}

function namedValueReplacement(
  match: string,
  namePrefix: string,
  name: string,
  separator: string,
): string {
  if (!isSensitiveEnvName(name) || match.includes(ACP_LOG_REDACTED_VALUE)) {
    return match;
  }
  return `${namePrefix}${name}${separator}${ACP_LOG_REDACTED_VALUE}"`;
}

function headerValueReplacement(match: string, prefix: string, name: string): string {
  if (!isSensitiveKey(name) || match.includes(ACP_LOG_REDACTED_VALUE)) {
    return match;
  }
  return `${prefix}${ACP_LOG_REDACTED_VALUE}`;
}

function envAssignmentReplacement(match: string, name: string): string {
  if (!isSensitiveEnvName(name) || match.includes(ACP_LOG_REDACTED_VALUE)) {
    return match;
  }
  return `${name}=${ACP_LOG_REDACTED_VALUE}`;
}

function redactSecretText(value: string): string {
  if (!WHITESPACE_OR_DELIMITER_PATTERN.test(value)) {
    return value;
  }
  let result = value;
  if (result.includes("://") && result.includes("@")) {
    result = result.replace(URL_CREDENTIALS_PATTERN, `$1${ACP_LOG_REDACTED_VALUE}@`);
  }
  if (result.includes("=") && (result.includes("?") || result.includes("&"))) {
    result = result.replace(QUERY_SECRET_PARAM_PATTERN, `$1${ACP_LOG_REDACTED_VALUE}`);
  }
  if (WHITESPACE_PATTERN.test(result)) {
    result = result.replace(SCHEMED_CREDENTIAL_PATTERN, `$1${ACP_LOG_REDACTED_VALUE}`);
  }
  if (result.includes(":")) {
    result = result.replace(COOKIE_HEADER_PATTERN, `$1${ACP_LOG_REDACTED_VALUE}`);
    if (result.includes('"')) {
      result = result
        .replace(JSON_KEY_VALUE_PATTERN, jsonKeyValueReplacement)
        .replace(NAMED_VALUE_PATTERN, namedValueReplacement);
    }
    result = result.replace(HEADER_VALUE_PATTERN, headerValueReplacement);
  }
  if (result.includes("=")) {
    result = result.replace(ENV_ASSIGNMENT_PATTERN, envAssignmentReplacement);
  }
  return result;
}

interface RedactionState {
  changed: boolean;
}

function redactJsonDocument(value: string): string | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    const state: RedactionState = { changed: false };
    const redacted = visit(parsed, new Map(), state);
    if (!state.changed) {
      return null;
    }
    return JSON.stringify(redacted);
  } catch {
    return null;
  }
}

function redactSecretString(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const redactedJson = redactJsonDocument(value);
    if (redactedJson !== null) {
      return redactedJson;
    }
  }
  return redactSecretText(value);
}

function visit(current: unknown, seen: Map<object, unknown>, state: RedactionState): unknown {
  if (typeof current === "string") {
    const redacted = redactSecretString(current);
    if (redacted !== current) {
      state.changed = true;
    }
    return redacted;
  }
  if (current instanceof Uint8Array) {
    state.changed = true;
    return redactSecretString(utf8Decoder.decode(current));
  }
  if (current === null || typeof current !== "object") {
    return current;
  }
  const existing = seen.get(current);
  if (existing !== undefined) {
    return existing;
  }
  if (current instanceof Date) {
    const result = Number.isNaN(current.getTime()) ? String(current) : current.toISOString();
    seen.set(current, result);
    state.changed = true;
    return result;
  }
  if (current instanceof URL) {
    const result = redactSecretString(current.toString());
    seen.set(current, result);
    state.changed = true;
    return result;
  }
  if (current instanceof Error) {
    const clone: Record<string, unknown> = {};
    seen.set(current, clone);
    clone.name = current.name;
    clone.message = visit(current.message, seen, state);
    if (current.stack !== undefined) {
      clone.stack = visit(current.stack, seen, state);
    }
    for (const [key, entry] of Object.entries(current)) {
      clone[key] = visit(entry, seen, state);
    }
    state.changed = true;
    return clone;
  }
  if (Array.isArray(current)) {
    const clone: unknown[] = [];
    clone.length = current.length;
    seen.set(current, clone);
    for (let i = 0; i < current.length; i += 1) {
      clone[i] = visit(current[i], seen, state);
    }
    return clone;
  }

  // Covers plain objects, null-prototype objects, and custom-prototype instances.
  const source = current as Record<string, unknown>;
  const clone: Record<string, unknown> = {};
  seen.set(current, clone);
  const namedEntry = typeof source.name === "string" ? source.name : undefined;
  for (const key of Object.keys(source)) {
    const entry = source[key];
    if (
      isSensitiveKey(key) ||
      (key.toLowerCase() === "value" && namedEntry !== undefined && isSensitiveEnvName(namedEntry))
    ) {
      clone[key] = ACP_LOG_REDACTED_VALUE;
      if (entry !== ACP_LOG_REDACTED_VALUE) {
        state.changed = true;
      }
    } else {
      clone[key] = visit(entry, seen, state);
    }
  }
  return clone;
}

/** Recursively sanitize both decoded ACP payloads and raw JSON protocol frames. */
export function redactAcpLogSecrets(value: unknown): unknown {
  if (typeof value === "string") {
    return redactSecretString(value);
  }
  if (value instanceof Uint8Array) {
    return redactSecretString(utf8Decoder.decode(value));
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  return visit(value, new Map(), { changed: false });
}

function writeNativeAcpLog(input: {
  readonly nativeEventLogger: EventNdjsonLogger | undefined;
  readonly provider: ProviderKind;
  readonly threadId: ThreadId;
  readonly kind: "request" | "protocol";
  readonly payload: unknown;
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    if (!input.nativeEventLogger) return;
    const observedAt = new Date().toISOString();
    yield* input.nativeEventLogger.write(
      {
        observedAt,
        event: {
          id: crypto.randomUUID(),
          kind: input.kind,
          provider: input.provider,
          createdAt: observedAt,
          threadId: input.threadId,
          payload: redactAcpLogSecrets(input.payload),
        },
      },
      input.threadId,
    );
  });
}

function formatRequestLogPayload(event: AcpSessionRequestLogEvent) {
  return {
    method: event.method,
    status: event.status,
    request: event.payload,
    ...(event.result !== undefined ? { result: event.result } : {}),
    ...(event.cause !== undefined ? { cause: redactAcpLogSecrets(Cause.pretty(event.cause)) } : {}),
  };
}

function stringifyAcpLogPayload(payload: unknown): string {
  if (typeof payload === "string") return payload;
  if (payload instanceof Uint8Array) return utf8Decoder.decode(payload);
  try {
    return JSON.stringify(payload, null, 2);
  } catch {
    return String(payload);
  }
}

export function summarizeAcpLogPayload(payload: unknown, limit: number): string {
  const text = stringifyAcpLogPayload(payload);
  return text.length <= limit
    ? text
    : `${text.slice(0, limit)}... [truncated ${text.length - limit} chars]`;
}

export function makeAcpDebugLoggers(input: {
  readonly base: Pick<AcpSessionRuntimeOptions, "requestLogger" | "protocolLogging">;
  readonly enabled: boolean;
  readonly provider: ProviderKind;
  readonly marker: string;
  readonly payloadLimit: number;
  readonly shouldMirrorIncomingRaw: (payload: string) => boolean;
}): Pick<AcpSessionRuntimeOptions, "requestLogger" | "protocolLogging"> {
  const summarize = (payload: unknown) =>
    summarizeAcpLogPayload(redactAcpLogSecrets(payload), input.payloadLimit);
  const requestLogger: AcpSessionRuntimeOptions["requestLogger"] =
    input.base.requestLogger || input.enabled
      ? (event) =>
          Effect.gen(function* () {
            if (input.base.requestLogger) yield* input.base.requestLogger(event);
            if (input.enabled && event.status === "failed") {
              yield* Effect.logWarning(`${input.provider}.acp.request_failed`, {
                marker: input.marker,
                method: event.method,
                payload:
                  event.method === "session/prompt"
                    ? "[redacted session/prompt payload]"
                    : summarize(event.payload),
                cause: event.cause ? redactAcpLogSecrets(Cause.pretty(event.cause)) : undefined,
              });
            }
          })
      : undefined;
  const protocolLogging: AcpSessionRuntimeOptions["protocolLogging"] =
    input.base.protocolLogging || input.enabled
      ? {
          logIncoming: input.base.protocolLogging?.logIncoming ?? input.enabled,
          logOutgoing: input.base.protocolLogging?.logOutgoing ?? false,
          logger: (event) =>
            Effect.gen(function* () {
              if (input.base.protocolLogging?.logger) {
                yield* input.base.protocolLogging.logger(event);
              }
              const payload = summarize(event.payload);
              if (
                !input.enabled ||
                event.direction !== "incoming" ||
                event.stage !== "raw" ||
                !input.shouldMirrorIncomingRaw(payload)
              ) {
                return;
              }
              yield* Effect.logWarning(`${input.provider}.acp.protocol`, {
                marker: input.marker,
                direction: event.direction,
                stage: event.stage,
                payload,
              });
            }),
        }
      : undefined;

  return {
    ...(requestLogger ? { requestLogger } : {}),
    ...(protocolLogging ? { protocolLogging } : {}),
  };
}

export function makeAcpNativeLoggers(input: {
  readonly nativeEventLogger: EventNdjsonLogger | undefined;
  readonly provider: ProviderKind;
  readonly threadId: ThreadId;
}): Pick<AcpSessionRuntimeOptions, "requestLogger" | "protocolLogging"> {
  return {
    requestLogger: (event) =>
      writeNativeAcpLog({
        nativeEventLogger: input.nativeEventLogger,
        provider: input.provider,
        threadId: input.threadId,
        kind: "request",
        payload: formatRequestLogPayload(event),
      }),
    ...(input.nativeEventLogger
      ? {
          protocolLogging: {
            logIncoming: true,
            logOutgoing: true,
            logger: (event: AcpProtocolLogEvent) =>
              writeNativeAcpLog({
                nativeEventLogger: input.nativeEventLogger,
                provider: input.provider,
                threadId: input.threadId,
                kind: "protocol",
                payload: event,
              }),
          } satisfies NonNullable<AcpSessionRuntimeOptions["protocolLogging"]>,
        }
      : {}),
  };
}
