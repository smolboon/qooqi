// FILE: userErrors.ts
// Purpose: Structured error classifier and secret-safe `Error[ref:...]` IPC/WS carrier.
// Layer: Shared utility (browser- and Node-safe, zero Node-only runtime imports)
// Exports: classifyUserError, encodeErrorRefCarrier, decodeErrorRefCarrier,
//          createErrorWithRefCarrier, generateErrorRefId, isValidErrorRefId

import { redactDiagnosticText } from "./diagnosticsRedaction.ts";
import { collectErrorMessages, sanitizeUserFacingErrorMessage } from "./errorMessages.ts";

export const USER_ERROR_CATEGORIES = [
  "auth",
  "quota",
  "network",
  "disk",
  "permission",
  "timeout",
  "validation",
  "cancelled",
  "internal",
] as const;

export type UserErrorCategory = (typeof USER_ERROR_CATEGORIES)[number];

export type UserErrorCode =
  | "AUTH_REQUIRED"
  | "AUTH_EXPIRED"
  | "AUTH_INVALID_CREDENTIALS"
  | "QUOTA_EXCEEDED"
  | "RATE_LIMITED"
  | "NETWORK_UNREACHABLE"
  | "NETWORK_CONNECTION_REFUSED"
  | "NETWORK_CONNECTION_RESET"
  | "NETWORK_DNS_FAILED"
  | "NETWORK_TLS_ERROR"
  | "NETWORK_UPSTREAM_UNAVAILABLE"
  | "DISK_FULL"
  | "DISK_NOT_FOUND"
  | "DISK_BUSY"
  | "DISK_IO_ERROR"
  | "PERMISSION_DENIED"
  | "SANDBOX_DENIED"
  | "TIMEOUT"
  | "VALIDATION_ERROR"
  | "CANCELLED"
  | "INTERNAL_SERVER_ERROR"
  | "INTERNAL_ERROR";

export interface ClassifiedUserError {
  readonly code: UserErrorCode;
  readonly category: UserErrorCategory;
  readonly retryable: boolean;
  readonly refId: string;
  readonly summaryKey: string;
  readonly httpStatus?: number;
}

export interface ClassifyUserErrorOptions {
  readonly refId?: string | undefined;
}

export interface EncodeErrorRefCarrierOptions {
  readonly homeDir?: string | undefined;
  readonly maxLength?: number | undefined;
}

export interface DecodedErrorRefCarrier {
  readonly refId: string;
  readonly message: string;
}

const ERROR_REF_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ERROR_REF_CARRIER_PATTERN =
  /Error\[ref:([A-Za-z0-9][A-Za-z0-9._-]{0,63})\](?::\s*([\s\S]*))?/;
const LEADING_CARRIER_PREFIX_PATTERN =
  /^(?:Error invoking remote method '[^']*':\s*)?(?:Error:\s*)*Error\[ref:[A-Za-z0-9][A-Za-z0-9._-]{0,63}\](?::\s*)?/;
const PEM_BEGIN_PREFIX = "-----BEGIN ";
const PEM_KEY_SUFFIX = "KEY-----";
const SYSTEM_FILESYSTEM_PATH_PATTERN =
  /(?<![A-Za-z0-9:_.-])(?:\/(?:etc|var|tmp|private|opt|root|srv|Volumes|mnt)\/[^\s'"(),;]+|(?:[A-Za-z]:\\|\\\\)[^\s'"(),;]+)/g;
const DEFAULT_CARRIER_MAX_LENGTH = 240;

/**
 * Linear-time equivalent of `/-----BEGIN [A-Z0-9 ]*KEY-----[\s\S]*\/g` replacement.
 * Avoids quadratic backtracking when untrusted text repeats `-----BEGIN ` without `KEY-----`.
 */
function redactTruncatedPemHeader(text: string): string {
  let searchFrom = 0;
  for (;;) {
    const beginPos = text.indexOf(PEM_BEGIN_PREFIX, searchFrom);
    if (beginPos === -1) return text;
    const labelStart = beginPos + PEM_BEGIN_PREFIX.length;
    let cursor = labelStart;
    while (cursor < text.length) {
      const code = text.charCodeAt(cursor);
      if ((code >= 0x41 && code <= 0x5a) || (code >= 0x30 && code <= 0x39) || code === 0x20) {
        cursor += 1;
      } else {
        break;
      }
    }
    if (cursor - 3 >= labelStart && text.startsWith(PEM_KEY_SUFFIX, cursor - 3)) {
      return `${text.slice(0, beginPos)}[redacted private key]`;
    }
    searchFrom = cursor > labelStart ? cursor : labelStart;
  }
}

export function isValidErrorRefId(value: string): boolean {
  return ERROR_REF_ID_PATTERN.test(value);
}

export function generateErrorRefId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
    const bytes = new Uint8Array(8);
    cryptoApi.getRandomValues(bytes);
    let hex = "";
    for (const byte of bytes) {
      hex += byte.toString(16).padStart(2, "0");
    }
    return `err_${hex}`;
  }
  const timePart = Date.now().toString(16).padStart(11, "0").slice(-11);
  const randPart = Math.floor(Math.random() * 0xfffff)
    .toString(16)
    .padStart(5, "0");
  return `err_${timePart}${randPart}`;
}

function sanitizeCarrierMessage(
  rawMessage: string | undefined,
  options?: EncodeErrorRefCarrierOptions,
): string {
  if (typeof rawMessage !== "string") return "";
  const stripped = rawMessage.trim().replace(LEADING_CARRIER_PREFIX_PATTERN, "").trim();
  if (stripped.length === 0) return "";
  const maxLength = Math.max(16, Math.min(options?.maxLength ?? DEFAULT_CARRIER_MAX_LENGTH, 512));
  const withoutPem = redactTruncatedPemHeader(stripped);
  const firstLine = sanitizeUserFacingErrorMessage(withoutPem, "");
  if (firstLine.length === 0) return "";
  const redacted = redactDiagnosticText(firstLine, {
    homeDir: options?.homeDir,
    maxLength,
  });
  return redacted.replace(SYSTEM_FILESYSTEM_PATH_PATTERN, "<path>");
}

/** Encodes a correlation refId and redacted non-secret message into `Error[ref:<id>]`. */
export function encodeErrorRefCarrier(
  refId: string,
  message?: string,
  options?: EncodeErrorRefCarrierOptions,
): string {
  const normalizedRefId = refId.trim();
  if (!isValidErrorRefId(normalizedRefId)) {
    throw new RangeError("Invalid error reference ID.");
  }
  const safeMessage = sanitizeCarrierMessage(message, options);
  return safeMessage.length > 0
    ? `Error[ref:${normalizedRefId}]: ${safeMessage}`
    : `Error[ref:${normalizedRefId}]`;
}

function decodeErrorRefCarrierFromMessages(
  messages: readonly string[],
): DecodedErrorRefCarrier | null {
  for (const candidate of messages) {
    const match = ERROR_REF_CARRIER_PATTERN.exec(candidate);
    if (!match) continue;
    const refId = match[1];
    if (!refId) continue;
    return {
      refId,
      message: sanitizeCarrierMessage(match[2]),
    };
  }
  return null;
}

/** Decodes `Error[ref:<id>]` from raw messages, Error instances, causes, or Electron IPC wrappers. */
export function decodeErrorRefCarrier(errorOrMessage: unknown): DecodedErrorRefCarrier | null {
  return decodeErrorRefCarrierFromMessages(collectErrorMessages(errorOrMessage));
}

/** Creates an Error carrying `Error[ref:<id>]` safe to throw across IPC/WebSocket boundaries. */
export function createErrorWithRefCarrier(
  refId: string,
  message: string,
  options?: EncodeErrorRefCarrierOptions & { readonly cause?: unknown },
): Error {
  const encoded = encodeErrorRefCarrier(refId, message, options);
  return options?.cause !== undefined
    ? new Error(encoded, { cause: options.cause })
    : new Error(encoded);
}

interface ErrorSignals {
  readonly codes: ReadonlySet<string>;
  readonly names: ReadonlySet<string>;
  readonly statuses: readonly number[];
  readonly combinedMessage: string;
}

function readValidHttpStatus(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
  return value >= 400 && value <= 599 ? value : undefined;
}

function collectErrorSignals(error: unknown, messages: readonly string[]): ErrorSignals {
  const codes = new Set<string>();
  const names = new Set<string>();
  const statuses: number[] = [];
  const seen = new Set<unknown>();

  const walk = (value: unknown): void => {
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    const record = value as Record<string, unknown>;
    if (typeof record.code === "string" && record.code.trim().length > 0) {
      codes.add(record.code.trim().toUpperCase());
    }
    if (typeof record.name === "string" && record.name.trim().length > 0) {
      names.add(record.name.trim());
    }
    if (typeof record._tag === "string" && record._tag.trim().length > 0) {
      names.add(record._tag.trim());
    }
    const directStatus =
      readValidHttpStatus(record.status) ?? readValidHttpStatus(record.statusCode);
    if (directStatus !== undefined) statuses.push(directStatus);
    if (record.response && typeof record.response === "object") {
      const responseStatus = readValidHttpStatus(
        (record.response as Record<string, unknown>).status,
      );
      if (responseStatus !== undefined) statuses.push(responseStatus);
    }
    if (record.cause !== undefined) walk(record.cause);
  };

  walk(error);
  const combinedMessage = messages.join("\n");
  return { codes, names, statuses, combinedMessage };
}

type ClassificationSpec = Omit<ClassifiedUserError, "refId" | "httpStatus">;

const spec = (
  code: UserErrorCode,
  category: UserErrorCategory,
  retryable: boolean,
  summaryKey: string,
): ClassificationSpec => ({ code, category, retryable, summaryKey });

const USER_ERROR_SPECS: Readonly<Record<UserErrorCode, ClassificationSpec>> = {
  AUTH_REQUIRED: spec("AUTH_REQUIRED", "auth", false, "error.auth.required"),
  AUTH_EXPIRED: spec("AUTH_EXPIRED", "auth", false, "error.auth.expired"),
  AUTH_INVALID_CREDENTIALS: spec(
    "AUTH_INVALID_CREDENTIALS",
    "auth",
    false,
    "error.auth.invalidCredentials",
  ),
  QUOTA_EXCEEDED: spec("QUOTA_EXCEEDED", "quota", false, "error.quota.exceeded"),
  RATE_LIMITED: spec("RATE_LIMITED", "quota", true, "error.quota.rateLimited"),
  NETWORK_UNREACHABLE: spec("NETWORK_UNREACHABLE", "network", true, "error.network.unreachable"),
  NETWORK_CONNECTION_REFUSED: spec(
    "NETWORK_CONNECTION_REFUSED",
    "network",
    true,
    "error.network.connectionRefused",
  ),
  NETWORK_CONNECTION_RESET: spec(
    "NETWORK_CONNECTION_RESET",
    "network",
    true,
    "error.network.connectionReset",
  ),
  NETWORK_DNS_FAILED: spec("NETWORK_DNS_FAILED", "network", true, "error.network.dnsFailed"),
  NETWORK_TLS_ERROR: spec("NETWORK_TLS_ERROR", "network", false, "error.network.tls"),
  NETWORK_UPSTREAM_UNAVAILABLE: spec(
    "NETWORK_UPSTREAM_UNAVAILABLE",
    "network",
    true,
    "error.network.upstreamUnavailable",
  ),
  DISK_FULL: spec("DISK_FULL", "disk", false, "error.disk.full"),
  DISK_NOT_FOUND: spec("DISK_NOT_FOUND", "disk", false, "error.disk.notFound"),
  DISK_BUSY: spec("DISK_BUSY", "disk", true, "error.disk.busy"),
  DISK_IO_ERROR: spec("DISK_IO_ERROR", "disk", false, "error.disk.io"),
  PERMISSION_DENIED: spec("PERMISSION_DENIED", "permission", false, "error.permission.denied"),
  SANDBOX_DENIED: spec("SANDBOX_DENIED", "permission", false, "error.permission.sandboxDenied"),
  TIMEOUT: spec("TIMEOUT", "timeout", true, "error.timeout"),
  VALIDATION_ERROR: spec("VALIDATION_ERROR", "validation", false, "error.validation.invalid"),
  CANCELLED: spec("CANCELLED", "cancelled", false, "error.cancelled"),
  INTERNAL_SERVER_ERROR: spec("INTERNAL_SERVER_ERROR", "internal", true, "error.internal.server"),
  INTERNAL_ERROR: spec("INTERNAL_ERROR", "internal", false, "error.internal"),
};

const CODE_TO_USER_CODE: Readonly<Record<string, UserErrorCode>> = {
  ABORT_ERR: "CANCELLED",
  ERR_CANCELED: "CANCELLED",
  ECANCELED: "CANCELLED",
  ETIMEDOUT: "TIMEOUT",
  ETIME: "TIMEOUT",
  UND_ERR_CONNECT_TIMEOUT: "TIMEOUT",
  UND_ERR_HEADERS_TIMEOUT: "TIMEOUT",
  UND_ERR_BODY_TIMEOUT: "TIMEOUT",
  AUTH_REQUIRED: "AUTH_REQUIRED",
  UNAUTHENTICATED: "AUTH_REQUIRED",
  TOKEN_EXPIRED: "AUTH_EXPIRED",
  INVALID_TOKEN: "AUTH_INVALID_CREDENTIALS",
  RATE_LIMITED: "RATE_LIMITED",
  QUOTA_EXCEEDED: "QUOTA_EXCEEDED",
  INSUFFICIENT_QUOTA: "QUOTA_EXCEEDED",
  SANDBOX_DENIED: "SANDBOX_DENIED",
  EACCES: "PERMISSION_DENIED",
  EPERM: "PERMISSION_DENIED",
  ENOSPC: "DISK_FULL",
  EDQUOT: "DISK_FULL",
  SQLITE_FULL: "DISK_FULL",
  ENOENT: "DISK_NOT_FOUND",
  ENOTDIR: "DISK_NOT_FOUND",
  EISDIR: "DISK_IO_ERROR",
  EBUSY: "DISK_BUSY",
  EMFILE: "DISK_BUSY",
  ENFILE: "DISK_BUSY",
  SQLITE_BUSY: "DISK_BUSY",
  SQLITE_LOCKED: "DISK_BUSY",
  EIO: "DISK_IO_ERROR",
  EROFS: "DISK_IO_ERROR",
  SQLITE_IOERR: "DISK_IO_ERROR",
  SQLITE_CORRUPT: "DISK_IO_ERROR",
  SQLITE_READONLY: "DISK_IO_ERROR",
  SQLITE_CANTOPEN: "DISK_IO_ERROR",
  ECONNREFUSED: "NETWORK_CONNECTION_REFUSED",
  ECONNRESET: "NETWORK_CONNECTION_RESET",
  ECONNABORTED: "NETWORK_CONNECTION_RESET",
  EPIPE: "NETWORK_CONNECTION_RESET",
  ENOTFOUND: "NETWORK_DNS_FAILED",
  EAI_AGAIN: "NETWORK_DNS_FAILED",
  ENETUNREACH: "NETWORK_UNREACHABLE",
  EHOSTUNREACH: "NETWORK_UNREACHABLE",
  UND_ERR_SOCKET: "NETWORK_CONNECTION_RESET",
  UND_ERR_CONNECT_FAILED: "NETWORK_UNREACHABLE",
  CERT_HAS_EXPIRED: "NETWORK_TLS_ERROR",
  DEPTH_ZERO_SELF_SIGNED_CERT: "NETWORK_TLS_ERROR",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "NETWORK_TLS_ERROR",
  ERR_TLS_CERT_ALTNAME_INVALID: "NETWORK_TLS_ERROR",
  ERR_INVALID_ARG_TYPE: "VALIDATION_ERROR",
  ERR_INVALID_ARG_VALUE: "VALIDATION_ERROR",
  VALIDATION_ERROR: "VALIDATION_ERROR",
  INVALID_INPUT: "VALIDATION_ERROR",
};

const AUTH_EXPIRED_DIRECT_PATTERN = /\b(?:token|session) expired\b/i;
const AUTH_EXPIRED_WORD_PATTERN = /expired\b/i;
const AUTH_OAUTH_PREFIX_PATTERN = /\boauth/i;
const LINE_BREAK_PATTERN = /[\n\r\u2028\u2029]/;

/**
 * Strict linear-time equivalent of `/\b(?:token expired|session expired|oauth.*expired)\b/i`.
 * Prevents O(N^2) regex backtracking when large messages repeat `oauth` without `expired`.
 */
function matchesAuthExpiredMessage(text: string): boolean {
  if (!AUTH_EXPIRED_WORD_PATTERN.test(text)) return false;
  if (AUTH_EXPIRED_DIRECT_PATTERN.test(text)) return true;
  if (!AUTH_OAUTH_PREFIX_PATTERN.test(text)) return false;
  for (const line of text.split(LINE_BREAK_PATTERN)) {
    const oauthMatch = AUTH_OAUTH_PREFIX_PATTERN.exec(line);
    if (oauthMatch && AUTH_EXPIRED_WORD_PATTERN.test(line.slice(oauthMatch.index + 5))) {
      return true;
    }
  }
  return false;
}

const MESSAGE_RULES: ReadonlyArray<readonly [RegExp | ((text: string) => boolean), UserErrorCode]> =
  [
    [/\b(?:aborted|cancelled|canceled|interrupted by user)\b|net::ERR_ABORTED/i, "CANCELLED"],
    [
      /\b(?:timed?\s*out|timeout|deadline exceeded)\b|net::ERR_(?:CONNECTION_)?TIMED_OUT/i,
      "TIMEOUT",
    ],
    [matchesAuthExpiredMessage, "AUTH_EXPIRED"],
    [
      /\b(?:invalid api key|incorrect api key|invalid token|invalid credentials|authentication failed)\b/i,
      "AUTH_INVALID_CREDENTIALS",
    ],
    [
      /\b(?:unauthenticated|unauthorized|authentication required|not signed in|login required)\b/i,
      "AUTH_REQUIRED",
    ],
    [/\b(?:rate[\s_-]?limit|too many requests|overloaded|retry[- ]after)\b/i, "RATE_LIMITED"],
    [
      /\b(?:quota exceeded|insufficient[_ ]quota|usage limit|credit balance|billing limit)\b/i,
      "QUOTA_EXCEEDED",
    ],
    [
      /\b(?:sandbox(?:ed)?\s+(?:denied|blocked|violation|policy)|not allowed by sandbox|read-only sandbox)\b/i,
      "SANDBOX_DENIED",
    ],
    [
      /\b(?:permission denied|access denied|forbidden|operation not permitted)\b/i,
      "PERMISSION_DENIED",
    ],
    [/\b(?:no space left on device|disk full|sqlite_full)\b/i, "DISK_FULL"],
    [/\b(?:sqlite_busy|sqlite_locked|database is locked)\b/i, "DISK_BUSY"],
    [/\b(?:sqlite_corrupt|sqlite_ioerr|sqlite_readonly|read-only file system)\b/i, "DISK_IO_ERROR"],
    [/\b(?:certificate|self-signed|tls handshake)\b|net::ERR_CERT_/i, "NETWORK_TLS_ERROR"],
    [
      /\b(?:econnrefused|connection refused)\b|net::ERR_CONNECTION_REFUSED/i,
      "NETWORK_CONNECTION_REFUSED",
    ],
    [
      /\b(?:econnreset|connection reset|socket hang up)\b|net::ERR_CONNECTION_(?:RESET|CLOSED)/i,
      "NETWORK_CONNECTION_RESET",
    ],
    [
      /\b(?:enotfound|eai_again|dns lookup failed)\b|net::ERR_NAME_NOT_RESOLVED/i,
      "NETWORK_DNS_FAILED",
    ],
    [
      /\b(?:fetch failed|failed to fetch|network error|offline|unreachable)\b|net::ERR_(?:INTERNET_DISCONNECTED|NETWORK_CHANGED|ADDRESS_UNREACHABLE)/i,
      "NETWORK_UNREACHABLE",
    ],
    [
      /\b(?:invalid (?:input|argument|parameter|config|schema|payload|json|path)|validation failed|bad request|malformed|sqlite_constraint)\b/i,
      "VALIDATION_ERROR",
    ],
  ];

function classifyByHttpStatus(status: number, message: string): UserErrorCode | null {
  if (status === 401) return /\bexpired\b/i.test(message) ? "AUTH_EXPIRED" : "AUTH_REQUIRED";
  if (status === 402) return "QUOTA_EXCEEDED";
  if (status === 403) {
    return /\b(?:token|auth|session|credential)\b/i.test(message)
      ? "AUTH_INVALID_CREDENTIALS"
      : "PERMISSION_DENIED";
  }
  if (status === 408 || status === 504) return "TIMEOUT";
  if (status === 429) return "RATE_LIMITED";
  if (status === 400 || status === 413 || status === 422) return "VALIDATION_ERROR";
  if (status === 502 || status === 503) return "NETWORK_UPSTREAM_UNAVAILABLE";
  if (status >= 500) return "INTERNAL_SERVER_ERROR";
  return null;
}

function classifySignals(signals: ErrorSignals): ClassificationSpec {
  for (const code of signals.codes) {
    const mapped = Object.hasOwn(CODE_TO_USER_CODE, code) ? CODE_TO_USER_CODE[code] : undefined;
    if (mapped) return USER_ERROR_SPECS[mapped];
    if (code.startsWith("SQLITE_CONSTRAINT")) return USER_ERROR_SPECS.VALIDATION_ERROR;
    if (code.startsWith("SQLITE_")) return USER_ERROR_SPECS.DISK_IO_ERROR;
  }
  if (signals.names.has("AbortError")) return USER_ERROR_SPECS.CANCELLED;
  if (signals.names.has("TimeoutError")) return USER_ERROR_SPECS.TIMEOUT;
  if (signals.statuses.length > 0) {
    const fromStatus = classifyByHttpStatus(signals.statuses[0]!, signals.combinedMessage);
    if (fromStatus) return USER_ERROR_SPECS[fromStatus];
  }
  for (const [matcher, code] of MESSAGE_RULES) {
    const matched =
      typeof matcher === "function"
        ? matcher(signals.combinedMessage)
        : matcher.test(signals.combinedMessage);
    if (matched) return USER_ERROR_SPECS[code];
  }
  if (
    signals.names.has("ParseError") ||
    signals.names.has("ZodError") ||
    signals.names.has("SyntaxError") ||
    signals.names.has("RangeError")
  ) {
    return USER_ERROR_SPECS.VALIDATION_ERROR;
  }
  return USER_ERROR_SPECS.INTERNAL_ERROR;
}

/** Classifies raw JS/Node/SQLite/HTTP/auth/sandbox/timeout/quota errors into a safe structure. */
export function classifyUserError(
  error: unknown,
  options?: ClassifyUserErrorOptions,
): ClassifiedUserError {
  const messages = collectErrorMessages(error);
  const explicitRefId = options?.refId?.trim();
  const refId =
    explicitRefId && isValidErrorRefId(explicitRefId)
      ? explicitRefId
      : (decodeErrorRefCarrierFromMessages(messages)?.refId ?? generateErrorRefId());
  const signals = collectErrorSignals(error, messages);
  const spec = classifySignals(signals);
  const httpStatus = signals.statuses[0];
  return {
    ...spec,
    refId,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
  };
}
