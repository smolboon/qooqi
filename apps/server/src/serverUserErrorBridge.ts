// FILE: serverUserErrorBridge.ts
// Purpose: Server-side error sanitization bridge combining @qooqi/shared/userErrors
//          (classifyUserError, encodeErrorRefCarrier, decodeErrorRefCarrier) with
//          runtime secret redaction so HTTP/RPC boundaries emit safe structured
//          errors carrying Error[ref:<id>] with zero leaked secrets, paths, or stacks.
// Layer: Server transport security utility

import os from "node:os";

import { collectErrorMessages } from "@qooqi/shared/errorMessages";
import {
  classifyUserError,
  decodeErrorRefCarrier,
  encodeErrorRefCarrier,
  generateErrorRefId,
  isValidErrorRefId,
  type DecodedErrorRefCarrier,
  type UserErrorCategory,
  type UserErrorCode,
} from "@qooqi/shared/userErrors";
import { HttpServerResponse } from "effect/unstable/http";

import {
  RuntimeSecretRegistry,
  redactRegisteredSecrets,
} from "./secrets/runtimeSecretRedaction.ts";

const REDACTED_VALUE = "[redacted]";
const REDACTED_PATH = "<path>";
const DEFAULT_MAX_MESSAGE_LENGTH = 240;

export interface ServerUserErrorPayload {
  readonly code: UserErrorCode;
  readonly category: UserErrorCategory;
  readonly retryable: boolean;
  readonly refId: string;
  readonly message: string;
}

export interface BridgedServerUserError extends ServerUserErrorPayload {
  readonly summaryKey: string;
  readonly httpStatus: number;
  /** Redacted single-line error text without the `Error[ref:<id>]: ` carrier prefix. */
  readonly detail: string;
}

export interface BridgeServerUserErrorOptions {
  readonly refId?: string | undefined;
  readonly homeDir?: string | undefined;
  readonly maxLength?: number | undefined;
  readonly extraSecrets?: readonly string[] | undefined;
  readonly fallbackMessage?: string | undefined;
  readonly httpStatus?: number | undefined;
  /** When true, ignore raw error text and emit only the safe category or fallback message. */
  readonly preferGenericMessage?: boolean | undefined;
}

export interface ScrubServerErrorMessageOptions {
  readonly homeDir?: string | undefined;
  readonly maxLength?: number | undefined;
  readonly extraSecrets?: readonly string[] | undefined;
}

export const DEFAULT_USER_ERROR_MESSAGES: Readonly<Record<UserErrorCode, string>> = {
  AUTH_REQUIRED: "Authentication is required.",
  AUTH_EXPIRED: "Your authentication session has expired. Sign in again.",
  AUTH_INVALID_CREDENTIALS: "Authentication credentials are invalid.",
  QUOTA_EXCEEDED: "Usage quota has been exceeded.",
  RATE_LIMITED: "Too many requests. Try again shortly.",
  NETWORK_UNREACHABLE: "The upstream service is unreachable.",
  NETWORK_CONNECTION_REFUSED: "Could not connect to the upstream service.",
  NETWORK_CONNECTION_RESET: "The connection to the upstream service was interrupted.",
  NETWORK_DNS_FAILED: "Could not resolve the upstream service address.",
  NETWORK_TLS_ERROR: "A secure TLS connection could not be established.",
  NETWORK_UPSTREAM_UNAVAILABLE: "The upstream service is temporarily unavailable.",
  DISK_FULL: "There is not enough available disk space.",
  DISK_NOT_FOUND: "The requested resource was not found.",
  DISK_BUSY: "Storage is temporarily busy. Try again shortly.",
  DISK_IO_ERROR: "A storage I/O error occurred.",
  PERMISSION_DENIED: "Permission denied.",
  SANDBOX_DENIED: "The operation was blocked by sandbox policy.",
  TIMEOUT: "The request timed out.",
  VALIDATION_ERROR: "The request payload or parameters are invalid.",
  CANCELLED: "The operation was cancelled.",
  INTERNAL_SERVER_ERROR: "An internal server error occurred.",
  INTERNAL_ERROR: "An internal error occurred.",
};

// Provider/cloud credential shapes. Prefixes are assembled at runtime so no token-shaped literal
// exists in source (secret scanners and `bun run brand:check` stay quiet).
const PROVIDER_CREDENTIAL_PATTERNS: ReadonlyArray<RegExp> = [
  new RegExp(`\\b${["s", "k-"].join("")}[A-Za-z0-9_-]{16,}`, "g"),
  new RegExp(`\\b${["gh", "[pousr]_"].join("")}[A-Za-z0-9]{20,}`, "g"),
  new RegExp(`\\b${["github", "_pat_"].join("")}[A-Za-z0-9_]{20,}`, "g"),
  new RegExp(`\\b${["xox", "[abprs]-"].join("")}[A-Za-z0-9-]{10,}`, "g"),
  new RegExp(`\\b${["xa", "pp-"].join("")}[A-Za-z0-9-]{10,}`, "g"),
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
];

// Linear-time static token scrubbers supplementing diagnosticsRedaction.ts.
const EXTRA_STATIC_SECRET_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly replacement: string;
}> = [
  {
    pattern: /-----BEGIN [A-Z0-9 ]*KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*KEY-----|$)/g,
    replacement: "[redacted private key]",
  },
  {
    pattern: /\bwhsec_[A-Za-z0-9+/=_-]{8,}\b/g,
    replacement: REDACTED_VALUE,
  },
  {
    pattern: /\bgsk_[A-Za-z0-9_-]{8,}\b/g,
    replacement: REDACTED_VALUE,
  },
  {
    pattern: /\bhf_[A-Za-z0-9]{12,}\b/g,
    replacement: REDACTED_VALUE,
  },
  {
    pattern: /\b(?:xi|el)_[A-Za-z0-9_-]{8,}\b/g,
    replacement: REDACTED_VALUE,
  },
  {
    pattern: /\bqooqi_(?:pair|mcp|tok|sk)_[A-Za-z0-9_-]{8,}\b/g,
    replacement: REDACTED_VALUE,
  },
  {
    pattern: /(\b(?:xi-api-key|x-api-key)\s*[:=]\s*["']?)[^\s"',;}\]]+/gi,
    replacement: `$1${REDACTED_VALUE}`,
  },
  {
    pattern: /(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{6,}/gi,
    replacement: `$1${REDACTED_VALUE}`,
  },
  {
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)[^/?#\s:@]+:[^/?#\s@]+@/giu,
    replacement: `$1${REDACTED_VALUE}@`,
  },
  {
    pattern:
      /(\b[A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|authorization)\s*[:=]\s*["']?)(?!\[redacted\])[^\s"'`,;}\]]{12,}/gi,
    replacement: `$1${REDACTED_VALUE}`,
  },
  ...PROVIDER_CREDENTIAL_PATTERNS.map((pattern) => ({ pattern, replacement: REDACTED_VALUE })),
];

// Matches stack trace starts and standalone/inline V8/Node stack frames.
const STACK_TRACE_NEWLINE_PATTERN = /\r?\n\s*at\s+[\s\S]*$/;
const INLINE_STACK_FRAME_PATTERN =
  /\s+at\s+(?:async\s+)?(?:new\s+)?[^\r\n(]*\([^\r\n)]*:\d+(?::\d+)?\)|\s+at\s+(?:file:\/\/|node:|\/|[A-Za-z]:[\\/])[^\r\n]*/g;
const STANDALONE_STACK_LINE_PATTERN = /^\s*at\s+(?:async\s+)?\S+\s*\([^)]+\)\s*$/;

// Filesystem path patterns scrubbed strictly from client-facing error text.
const FILE_URI_PATTERN = /\bfile:\/\/[^\s'"(),;]+/gi;
const TILDE_REDACTED_PATH_PATTERN = /~\/…\/[^\s'"(),;]+|~[\\/][^\s'"(),;]+/g;
// The drive letter must not be the tail of a word, so URL schemes ("http://") are never mistaken for paths.
const WINDOWS_PATH_PATTERN = /(?:(?<![A-Za-z0-9])[A-Za-z]:[\\/]|\\\\)[^\s'"(),;]+/g;
const UNIX_ABSOLUTE_PATH_PATTERN =
  /(?<![A-Za-z0-9:_./-])\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._~+-]*/g;
const UNIX_ROOT_SENSITIVE_PATH_PATTERN =
  /(?<![A-Za-z0-9:_./-])\/(?:etc|var|tmp|private|opt|root|srv|Volumes|mnt|Users|home|usr|app|proc|sys|dev|Library|Applications|System|run|bin|sbin|lib)\/[^\s'"(),;]+/g;
const COLLAPSED_PATH_TAIL_PATTERN = /<path>(?:[\\/][^\s'"(),;]+)+/g;
const SOURCE_LOCATION_PATH_PATTERN =
  /\b(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[cm]?[jt]sx?(?::\d+(?::\d+)?)?\b/g;

export function defaultHttpStatusForUserErrorCode(code: UserErrorCode): number {
  switch (code) {
    case "AUTH_REQUIRED":
    case "AUTH_EXPIRED":
    case "AUTH_INVALID_CREDENTIALS":
      return 401;
    case "QUOTA_EXCEEDED":
      return 402;
    case "PERMISSION_DENIED":
    case "SANDBOX_DENIED":
      return 403;
    case "DISK_NOT_FOUND":
      return 404;
    case "CANCELLED":
      return 408;
    case "VALIDATION_ERROR":
      return 400;
    case "RATE_LIMITED":
      return 429;
    case "NETWORK_TLS_ERROR":
      return 502;
    case "NETWORK_UNREACHABLE":
    case "NETWORK_CONNECTION_REFUSED":
    case "NETWORK_CONNECTION_RESET":
    case "NETWORK_DNS_FAILED":
    case "NETWORK_UPSTREAM_UNAVAILABLE":
    case "DISK_BUSY":
      return 503;
    case "TIMEOUT":
      return 504;
    case "DISK_FULL":
      return 507;
    case "DISK_IO_ERROR":
    case "INTERNAL_SERVER_ERROR":
    case "INTERNAL_ERROR":
      return 500;
  }
}

function readValidHttpStatus(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
  return value >= 400 && value <= 599 ? value : undefined;
}

function resolveDefaultHomeDir(explicitHomeDir?: string): string | undefined {
  if (explicitHomeDir !== undefined) {
    const trimmed = explicitHomeDir.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  try {
    const detected = os.homedir().trim();
    return detected.length > 0 ? detected : undefined;
  } catch {
    return undefined;
  }
}

function redactExtraSecrets(text: string, extraSecrets?: readonly string[]): string {
  if (!extraSecrets || extraSecrets.length === 0 || text.length === 0) return text;
  let result = text;
  const registry = new RuntimeSecretRegistry(Math.max(16, extraSecrets.length));
  let registered = false;
  for (const secret of extraSecrets) {
    const trimmed = secret.trim();
    if (!trimmed) continue;
    if (registry.register(trimmed)) {
      registered = true;
    } else if (trimmed.length >= 4) {
      result = result.split(trimmed).join(REDACTED_VALUE);
    }
  }
  return registered ? registry.redact(result, REDACTED_VALUE) : result;
}

function applySecretRedaction(text: string, extraSecrets?: readonly string[]): string {
  if (text.length === 0) return text;
  let scrubbed = redactExtraSecrets(text, extraSecrets);
  scrubbed = redactRegisteredSecrets(scrubbed, REDACTED_VALUE);
  for (const { pattern, replacement } of EXTRA_STATIC_SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    scrubbed = scrubbed.replace(pattern, replacement);
  }
  scrubbed = redactExtraSecrets(scrubbed, extraSecrets);
  return redactRegisteredSecrets(scrubbed, REDACTED_VALUE);
}

function stripStackTraces(text: string): string {
  const withoutTrailingStack = text.replace(STACK_TRACE_NEWLINE_PATTERN, "");
  const firstNonEmptyLine =
    withoutTrailingStack
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !STANDALONE_STACK_LINE_PATTERN.test(line)) ?? "";
  return firstNonEmptyLine.replace(INLINE_STACK_FRAME_PATTERN, "").trim();
}

function stripFilesystemPaths(text: string, homeDir?: string): string {
  let out = text;
  if (homeDir && homeDir !== "/") {
    out = out.split(homeDir).join(REDACTED_PATH);
  }
  out = out.replace(COLLAPSED_PATH_TAIL_PATTERN, REDACTED_PATH);
  out = out.replace(FILE_URI_PATTERN, REDACTED_PATH);
  out = out.replace(TILDE_REDACTED_PATH_PATTERN, REDACTED_PATH);
  out = out.replace(WINDOWS_PATH_PATTERN, REDACTED_PATH);
  out = out.replace(UNIX_ROOT_SENSITIVE_PATH_PATTERN, REDACTED_PATH);
  out = out.replace(UNIX_ABSOLUTE_PATH_PATTERN, REDACTED_PATH);
  out = out.replace(SOURCE_LOCATION_PATH_PATTERN, REDACTED_PATH);
  out = out.replace(COLLAPSED_PATH_TAIL_PATTERN, REDACTED_PATH);
  return out;
}

function stripControlChars(text: string): string {
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    out += code <= 0x1f || code === 0x7f ? " " : text[index]!;
  }
  return out.replace(/\s+/gu, " ").trim();
}

function extractRawPrimaryMessage(error: unknown): string {
  const decodedCarrier = decodeErrorRefCarrier(error);
  if (decodedCarrier && decodedCarrier.message.trim().length > 0) {
    return decodedCarrier.message;
  }
  const messages = collectErrorMessages(error);
  return messages[0] ?? "";
}

function resolveSafeRefId(candidate: string, extraSecrets?: readonly string[]): string {
  const trimmed = candidate.trim();
  if (!isValidErrorRefId(trimmed)) {
    return generateErrorRefId();
  }
  // Never echo a registered or explicitly sensitive secret value as a correlation ID.
  if (applySecretRedaction(trimmed, extraSecrets) !== trimmed) {
    return generateErrorRefId();
  }
  return trimmed;
}

/**
 * Scrubs runtime secrets, static secret patterns, stack traces, and filesystem paths
 * from a server error message so it is safe to embed inside an `Error[ref:<id>]` carrier.
 */
export function scrubServerErrorMessage(
  rawMessage: string,
  options: ScrubServerErrorMessageOptions = {},
): string {
  if (typeof rawMessage !== "string" || rawMessage.trim().length === 0) {
    return "";
  }
  const homeDir = resolveDefaultHomeDir(options.homeDir);
  const maxLength = Math.max(16, Math.min(options.maxLength ?? DEFAULT_MAX_MESSAGE_LENGTH, 512));

  // Pass 1: redact secrets BEFORE truncation or stack stripping so long messages never leak.
  const secretsScrubbed = applySecretRedaction(rawMessage, options.extraSecrets);
  const withoutStack = stripStackTraces(secretsScrubbed);
  if (withoutStack.length === 0) {
    return "";
  }
  const withoutPaths = stripFilesystemPaths(withoutStack, homeDir);

  // Pass 2: run @qooqi/shared/userErrors carrier encoder for URL/email/token/IP redaction.
  const probeCarrier = encodeErrorRefCarrier("err_scrub00000000", withoutPaths, {
    ...(homeDir !== undefined ? { homeDir } : {}),
    maxLength,
  });
  const decoded = decodeErrorRefCarrier(probeCarrier)?.message ?? "";

  // Pass 3: scrub any residual ~/…/<basename> or path shapes and re-run dynamic secret redaction.
  const finalScrubbed = stripControlChars(
    applySecretRedaction(stripFilesystemPaths(decoded, homeDir), options.extraSecrets),
  );
  if (finalScrubbed.length <= maxLength) {
    return finalScrubbed;
  }
  return `${finalScrubbed.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

const STACK_FRAME_LINE_PATTERN =
  /^[ \t]*at[ \t]+(?:async[ \t]+)?(?:new[ \t]+)?(?:[^\r\n(]*\([^\r\n]*(?::\d+|<anonymous>|native)[^\r\n]*\)|(?:file:\/\/|node:|\/|[A-Za-z]:[\\/])[^\r\n]*)[ \t]*$/;

function stripStackFrameLines(text: string): string {
  if (!/\bat[ \t]/u.test(text) || !/[\r\n]/u.test(text)) return text;
  return text
    .split(/\r?\n/u)
    .filter((line) => !STACK_FRAME_LINE_PATTERN.test(line))
    .join("\n")
    .trimEnd();
}

/**
 * Secret-only redaction for structured error fields. Never touches paths or length, so
 * fields that legitimately carry a path or identifier stay usable by the client.
 */
export function redactServerErrorSecrets(
  text: string,
  options: Pick<ScrubServerErrorMessageOptions, "extraSecrets"> = {},
): string {
  if (typeof text !== "string" || text.length === 0) return text;
  return applySecretRedaction(text, options.extraSecrets);
}

/**
 * Non-destructive redaction for client-facing error text: runtime/static secrets, stack-frame
 * lines, and filesystem paths are removed while the rest of the message (line structure and
 * length) is preserved so existing `{ error: message }` / `WsRpcError.message` shapes stay stable.
 */
export function redactServerErrorText(
  text: string,
  options: ScrubServerErrorMessageOptions = {},
): string {
  if (typeof text !== "string" || text.length === 0) return text;
  const secretsRedacted = applySecretRedaction(text, options.extraSecrets);
  const withoutFrames = stripStackFrameLines(secretsRedacted);
  return stripFilesystemPaths(withoutFrames, resolveDefaultHomeDir(options.homeDir));
}

const OUTGOING_SCRUB_MAX_DEPTH = 6;

function scrubOutgoingErrorValue(value: unknown, depth: number): unknown {
  if (typeof value === "string") return redactServerErrorText(value);
  if (value === null || typeof value !== "object" || depth > OUTGOING_SCRUB_MAX_DEPTH) {
    return value;
  }
  if (Array.isArray(value)) return value.map((entry) => scrubOutgoingErrorValue(entry, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "stack") continue;
    if (key === "message" || key === "cause" || key === "defect" || key === "error") {
      out[key] = scrubOutgoingErrorValue(entry, depth + 1);
    } else if (typeof entry === "string") {
      out[key] = redactServerErrorSecrets(entry);
    } else {
      out[key] = entry;
    }
  }
  return out;
}

function scrubOutgoingCauseEntry(entry: unknown): unknown {
  if (!entry || typeof entry !== "object") return entry;
  const tag = (entry as { readonly _tag?: unknown })._tag;
  if (tag === "Fail") {
    return { ...entry, error: scrubOutgoingErrorValue((entry as { error?: unknown }).error, 0) };
  }
  if (tag === "Die") {
    return { ...entry, defect: scrubOutgoingErrorValue((entry as { defect?: unknown }).defect, 0) };
  }
  return entry;
}

/**
 * Scrubs an already schema-encoded outgoing RPC response. Only failure exits and protocol
 * defects are rewritten; success chunks and every other message pass through by identity.
 * Error codes, `_tag`s, retry hints and structured fields are preserved.
 */
export function scrubOutgoingRpcErrorMessage<T>(message: T): T {
  if (!message || typeof message !== "object") return message;
  if (Array.isArray(message)) {
    let changed = false;
    const mapped = message.map((entry) => {
      const next = scrubOutgoingRpcErrorMessage(entry);
      if (next !== entry) changed = true;
      return next;
    });
    return (changed ? mapped : message) as T;
  }
  const record = message as unknown as {
    readonly _tag?: unknown;
    readonly exit?: { readonly _tag?: unknown; readonly cause?: unknown };
    readonly defect?: unknown;
  };
  if (record._tag === "Defect") {
    return { ...record, defect: scrubOutgoingErrorValue(record.defect, 0) } as T;
  }
  if (
    record._tag === "Exit" &&
    record.exit?._tag === "Failure" &&
    Array.isArray(record.exit.cause)
  ) {
    return {
      ...record,
      exit: { ...record.exit, cause: record.exit.cause.map(scrubOutgoingCauseEntry) },
    } as T;
  }
  return message;
}

/**
 * Classifies and sanitizes a raw server failure into a structured user-safe error
 * carrying an `Error[ref:<id>]` correlation identifier and zero leaked secrets,
 * stack traces, or filesystem paths.
 */
export function bridgeServerUserError(
  error: unknown,
  options: BridgeServerUserErrorOptions = {},
): BridgedServerUserError {
  const classified = classifyUserError(
    error,
    options.refId !== undefined ? { refId: options.refId } : undefined,
  );
  const refId = resolveSafeRefId(classified.refId, options.extraSecrets);
  const homeDir = resolveDefaultHomeDir(options.homeDir);

  const errorHttpStatus =
    error && typeof error === "object"
      ? readValidHttpStatus((error as { readonly httpStatus?: unknown }).httpStatus)
      : undefined;
  const httpStatus =
    readValidHttpStatus(options.httpStatus) ??
    classified.httpStatus ??
    errorHttpStatus ??
    defaultHttpStatusForUserErrorCode(classified.code);

  const fallbackDetail =
    scrubServerErrorMessage(options.fallbackMessage ?? "", {
      homeDir,
      maxLength: options.maxLength,
      extraSecrets: options.extraSecrets,
    }) || DEFAULT_USER_ERROR_MESSAGES[classified.code];

  const scrubbedRawDetail = options.preferGenericMessage
    ? ""
    : scrubServerErrorMessage(extractRawPrimaryMessage(error), {
        homeDir,
        maxLength: options.maxLength,
        extraSecrets: options.extraSecrets,
      });

  const detail = scrubbedRawDetail.length > 0 ? scrubbedRawDetail : fallbackDetail;
  const message = encodeErrorRefCarrier(refId, detail, {
    ...(homeDir !== undefined ? { homeDir } : {}),
    ...(options.maxLength !== undefined ? { maxLength: options.maxLength } : {}),
  });

  return {
    code: classified.code,
    category: classified.category,
    retryable: classified.retryable,
    refId,
    summaryKey: classified.summaryKey,
    httpStatus,
    detail,
    message,
  };
}

/**
 * Converts a raw server error into the minimal safe `{ code, category, retryable, refId, message }`
 * boundary payload suitable for HTTP JSON bodies and RPC error envelopes.
 */
export function toServerUserErrorPayload(
  error: unknown,
  options: BridgeServerUserErrorOptions = {},
): ServerUserErrorPayload {
  const bridged = bridgeServerUserError(error, options);
  return {
    code: bridged.code,
    category: bridged.category,
    retryable: bridged.retryable,
    refId: bridged.refId,
    message: bridged.message,
  };
}

/**
 * Converts a raw internal failure into a throwable Error carrying `Error[ref:<id>]`
 * and structured metadata without attaching the raw unsanitized cause.
 */
export function toServerRpcUserError(
  error: unknown,
  options: BridgeServerUserErrorOptions = {},
): Error & ServerUserErrorPayload {
  const payload = toServerUserErrorPayload(error, options);
  const safeError = new Error(payload.message) as Error & {
    code: UserErrorCode;
    category: UserErrorCategory;
    retryable: boolean;
    refId: string;
  };
  safeError.code = payload.code;
  safeError.category = payload.category;
  safeError.retryable = payload.retryable;
  safeError.refId = payload.refId;
  return safeError;
}

/**
 * Converts a raw server error into an Effect `HttpServerResponse` with the safe
 * `{ code, category, retryable, refId, message }` JSON payload and `no-store` caching.
 */
export function toServerHttpErrorResponse(
  error: unknown,
  options: BridgeServerUserErrorOptions & {
    readonly headers?: Readonly<Record<string, string>> | undefined;
  } = {},
): HttpServerResponse.HttpServerResponse {
  const bridged = bridgeServerUserError(error, options);
  const payload: ServerUserErrorPayload = {
    code: bridged.code,
    category: bridged.category,
    retryable: bridged.retryable,
    refId: bridged.refId,
    message: bridged.message,
  };
  return HttpServerResponse.jsonUnsafe(payload, {
    status: bridged.httpStatus,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Qooqi-Error-Ref": bridged.refId,
      ...options.headers,
    },
  });
}

/**
 * Decodes an `Error[ref:<id>]` carrier and scrubs any registered runtime secrets,
 * stack traces, or filesystem paths from the extracted message.
 */
export function decodeServerUserErrorCarrier(
  errorOrMessage: unknown,
  options: ScrubServerErrorMessageOptions = {},
): DecodedErrorRefCarrier | null {
  const decoded = decodeErrorRefCarrier(errorOrMessage);
  if (!decoded) return null;
  return {
    refId: decoded.refId,
    message: scrubServerErrorMessage(decoded.message, options),
  };
}
