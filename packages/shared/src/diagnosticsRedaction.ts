// FILE: diagnosticsRedaction.ts
// Purpose: Technical-only diagnostics payloads and local free-text redaction.
// Telemetry uses the fixed-category helpers; text redaction alone is not a content boundary.
// Layer: Shared text processing — used by the Remote desktop diagnostics client
// and re-run by the ingest worker as defense in depth.

import {
  DesktopDiagnosticIssue,
  DesktopUpdateFailureReason,
  DESKTOP_RENDERER_ERROR_STACK_MAX_LENGTH,
} from "@qooqi/contracts";
import { Schema } from "effect";

const DESKTOP_UPDATE_FAILURE_REASONS = new Set<string>(DesktopUpdateFailureReason.literals);
const isDesktopDiagnosticIssue = Schema.is(DesktopDiagnosticIssue);
const HANDLED_ISSUE_PREFIX = "Handled issue: ";
const HANDLED_ISSUE_PATTERN = /^Handled issue: ([a-z0-9.-]+) \(([A-Za-z0-9._-]+)\)$/;
const DURATION_MS_PATTERN = /^durationMs=(\d{1,9})(?:\n|$)/;

/** Accepts only fixed updater failure categories at queue and ingest boundaries. */
export function sanitizeDesktopUpdateFailureReason(
  reason: unknown,
): DesktopUpdateFailureReason | undefined {
  return typeof reason === "string" && DESKTOP_UPDATE_FAILURE_REASONS.has(reason)
    ? (reason as DesktopUpdateFailureReason)
    : undefined;
}

/** Recognizes bounded updater-generated messages locally; never returns any input text. */
export function classifyDesktopUpdateFailure(message: unknown): DesktopUpdateFailureReason {
  if (typeof message !== "string") return "unknown";
  const text = message.slice(0, 1024);
  // Recognize only the downloader's fixed transport reasons and bounded counters.
  const stalledReason =
    /^Update download stalled and could not resume \((idle-timeout|http-[45]\d{2}|request-error: net::ERR_[A-Z_]{1,64}|response-error|response-aborted|premature-end|request-abort); \d{1,20}\/(?:\d{1,20}|\?) bytes after \d{1,9} attempts\)\.$/.exec(
      text,
    )?.[1];
  const requestError = stalledReason?.startsWith("request-error: ")
    ? stalledReason.slice("request-error: ".length)
    : text;
  if (
    text === "Timed out while checking for updates. Try again." ||
    text === "Request timed out" ||
    text === "The update couldn’t be installed automatically." ||
    /^Request timed out after \d{1,9}ms of inactivity\.$/.test(text) ||
    /^Download stalled after \d{1,9} seconds without progress\. Try again\.$/.test(text) ||
    /^net::ERR_(?:TIMED_OUT|CONNECTION_TIMED_OUT)$/.test(requestError) ||
    stalledReason === "idle-timeout"
  )
    return "timeout";
  if (text === "cancelled" || requestError === "net::ERR_ABORTED") return "cancelled";
  if (
    /^net::ERR_(?:INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|NETWORK_CHANGED|CONNECTION_(?:CLOSED|RESET|REFUSED|ABORTED)|ADDRESS_UNREACHABLE|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|CERT_(?:AUTHORITY_INVALID|DATE_INVALID|COMMON_NAME_INVALID))$/.test(
      requestError,
    ) ||
    /^(?:response-error|response-aborted|premature-end|request-abort)$/.test(stalledReason ?? "")
  )
    return "network";
  // builder-util-runtime HttpError adds a status line followed by JSON detail or Headers.
  if (
    /^4\d{2} [^\r\n]+\n(?:"|\{|Headers:)/.test(text) ||
    /^Cannot download update: HTTP 4\d{2}\.$/.test(text) ||
    /^http-4\d{2}$/.test(stalledReason ?? "")
  )
    return "http-client";
  if (
    /^5\d{2} [^\r\n]+\n(?:"|\{|Headers:)/.test(text) ||
    /^Cannot download update: HTTP 5\d{2}\.$/.test(text) ||
    /^http-5\d{2}$/.test(stalledReason ?? "")
  )
    return "http-server";
  if (
    /^Cannot (?:find|parse update info from) (?:remote|beta|qooqi|latest)(?:-mac|-linux(?:-arm64)?)?\.yml in the latest release artifacts \(/.test(
      text,
    )
  )
    return "manifest";
  if (
    text === "No published versions on GitHub" ||
    text.startsWith("Cannot parse releases feed: ") ||
    text.startsWith("Unable to find latest version on GitHub (")
  )
    return "release-feed";
  if (
    /^(?:sha256 |sha512 )?checksum mismatch(?:[ ,:(]|$)/.test(text) ||
    text.startsWith("The downloaded update could not be verified: ") ||
    /^Update download size mismatch \(\d{1,20} != \d{1,20} bytes\)\.$/.test(text) ||
    text === "The downloaded update could not be reverified. Download it again." ||
    text === "The downloaded update changed during install preparation. Download it again." ||
    /^New version \d{1,8}\.\d{1,8}\.\d{1,8}(?:-[0-9A-Za-z.-]{1,64})? is not signed by the application owner: /.test(
      text,
    ) ||
    text === "The update download did not produce a verified update. Try again."
  )
    return "verification";
  return "unknown";
}

const DIAGNOSTIC_ERROR_TYPE =
  /^(?:Error|TypeError|RangeError|ReferenceError|SyntaxError|URIError|EvalError|AggregateError)\b/;

const STACK_FRAME_LOCATION = /^\s*at\s+.*?:(\d{1,8}):(\d{1,8})\)?\s*$/;

/** Every diagnostics flavor keeps fixed issue categories, built-in types and numeric locations only. */
export function sanitizeDiagnosticError(input: {
  readonly source: "main" | "renderer";
  readonly message: string;
  readonly stack?: string | undefined;
}): { message: string; stack?: string } {
  const issue = input.message.startsWith(HANDLED_ISSUE_PREFIX)
    ? HANDLED_ISSUE_PATTERN.exec(input.message)
    : null;
  if (issue && isDesktopDiagnosticIssue({ code: issue[1], reason: issue[2] })) {
    const duration = DURATION_MS_PATTERN.exec(input.stack ?? "");
    return {
      message: `Handled issue: ${issue[1]} (${issue[2]})`,
      ...(duration && Number(duration[1]) <= 604_800_000
        ? { stack: `durationMs=${Number(duration[1])}` }
        : {}),
    };
  }
  // Error messages can inject apparent frames; function/file names remain free text.
  const rawStack = input.stack ?? "";
  const limit = Math.min(rawStack.length, DESKTOP_RENDERER_ERROR_STACK_MAX_LENGTH);
  const frames: string[] = [];
  let lineStart = 0;
  while (lineStart <= limit && frames.length < 30) {
    const nl = rawStack.indexOf("\n", lineStart);
    const lineEnd = nl < 0 || nl > limit ? limit : nl;
    const line = rawStack.slice(lineStart, lineEnd);
    const location = STACK_FRAME_LOCATION.exec(line);
    if (location) {
      frames.push(`at ${input.source}:${location[1]}:${location[2]}`);
    }
    if (nl < 0 || nl >= limit) break;
    lineStart = nl + 1;
  }
  const type =
    DIAGNOSTIC_ERROR_TYPE.exec(input.message)?.[0] ??
    DIAGNOSTIC_ERROR_TYPE.exec(rawStack)?.[0] ??
    "Error";
  return {
    message: frames[0] ? `${type} ${frames[0]}` : type,
    ...(frames.length > 0 ? { stack: frames.join("\n") } : {}),
  };
}

// Process labels and exit reasons are categories, never arbitrary diagnostic text.
export const DIAGNOSTIC_PROCESSES: ReadonlySet<string> = new Set([
  "main",
  "renderer",
  "backend",
  "server",
  "Browser",
  "GPU",
  "Utility",
  "Zygote",
  "Sandbox helper",
  "Pepper Plugin",
  "Pepper Plugin Broker",
  "unknown",
]);
export const DIAGNOSTIC_CRASH_REASONS: ReadonlySet<string> = new Set([
  "clean-exit",
  "abnormal-exit",
  "killed",
  "crashed",
  "oom",
  "launch-failed",
  "integrity-failure",
  "memory-eviction",
  "unknown",
]);
export const DIAGNOSTIC_SIGNALS: ReadonlySet<string> = new Set([
  "SIGABRT",
  "SIGALRM",
  "SIGBUS",
  "SIGCHLD",
  "SIGCONT",
  "SIGFPE",
  "SIGHUP",
  "SIGILL",
  "SIGINT",
  "SIGIO",
  "SIGIOT",
  "SIGKILL",
  "SIGPIPE",
  "SIGPOLL",
  "SIGPROF",
  "SIGPWR",
  "SIGQUIT",
  "SIGSEGV",
  "SIGSTKFLT",
  "SIGSTOP",
  "SIGSYS",
  "SIGTERM",
  "SIGTRAP",
  "SIGTSTP",
  "SIGTTIN",
  "SIGTTOU",
  "SIGURG",
  "SIGUSR1",
  "SIGUSR2",
  "SIGVTALRM",
  "SIGWINCH",
  "SIGXCPU",
  "SIGXFSZ",
]);

/** Used before queueing, at ingestion and on historical reads; log tails never survive. */
export function sanitizeDiagnosticCrash(input: {
  readonly processType?: unknown;
  readonly reason?: unknown;
}): { processType: string; reason: string } {
  const processType =
    typeof input.processType === "string" && DIAGNOSTIC_PROCESSES.has(input.processType)
      ? input.processType
      : "unknown";
  if (typeof input.reason === "string" && DIAGNOSTIC_CRASH_REASONS.has(input.reason))
    return { processType, reason: input.reason };
  const exit =
    typeof input.reason === "string"
      ? /^code=(-?\d{1,10}|null)(?: signal=(SIG[A-Z0-9]{1,12}|null))?$/.exec(input.reason)
      : null;
  if (
    exit &&
    (processType === "backend" || processType === "server") &&
    (exit[2] === undefined || exit[2] === "null" || DIAGNOSTIC_SIGNALS.has(exit[2]))
  ) {
    const code = exit[1] === "null" ? "null" : String(Number(exit[1]));
    return {
      processType,
      reason: `code=${code}${exit[2] === undefined ? "" : ` signal=${exit[2]}`}`,
    };
  }
  return { processType, reason: "unknown" };
}

/** Stable grouping hash of technical metadata only; this is not a security identifier. */
export function diagnosticErrorFingerprint(input: {
  readonly source: "main" | "renderer";
  readonly message: string;
  readonly stack?: string | undefined;
}): string {
  const safe = sanitizeDiagnosticError(input);
  const key = safe.message.startsWith("Handled issue: ")
    ? safe.message
    : `${input.source}\n${safe.message}\n${safe.stack ?? ""}`;
  let hash = 0xcbf29ce484222325n;
  for (const code of key)
    hash = BigInt.asUintN(64, (hash ^ BigInt(code.charCodeAt(0))) * 0x100000001b3n);
  return hash.toString(16).padStart(16, "0");
}

const UPDATE_DIAGNOSTIC_EVENTS = new Set([
  "update.check",
  "update.available",
  "update.downloaded",
  "update.installed",
  "update.error",
]);

/** Event ownership fixes payload kinds, including for old or handcrafted envelopes. */
export function diagnosticPayloadKind(event: string): string | undefined {
  if (event === "app.start" || event === "app.exit") return "lifecycle";
  if (event === "app.error") return "error";
  if (event === "app.renderer-crash" || event === "app.child-process-crash") return "crash";
  if (UPDATE_DIAGNOSTIC_EVENTS.has(event)) return "update";
  if (event === "usage.daily") return "usage";
  if (event === "beta.installed" || event === "beta.left") return "beta";
  return undefined;
}

export interface DiagnosticsRedactionOptions {
  /** Absolute home directory to collapse to `~` (callers pass os.homedir()). */
  readonly homeDir?: string | undefined;
  /** Hard cap on the returned string length, applied after redaction. */
  readonly maxLength: number;
}

const REDACTED = "[redacted]";
/**
 * Sensitive key detection runs inside a replacer over whole key tokens, not as
 * wildcards around the alternation — greedy `*` on both sides of a group is
 * quadratic on adversarial input.
 */
const SENSITIVE_KEY =
  /token|secret|password|api[_-]?key|auth|cookie|session|credential|key|sess|sid/i;

/** URL schemes that address this machine or the app bundle, never a remote org. */
const LOCAL_URL_SCHEME =
  /^(?:file|qooqi(?:-[a-z]+)?|node|electron|devtools|chrome|chrome-extension)$/i;

// Ordered redaction patterns. Order matters: PEM blocks and git remotes run
// before the generic email/URL rules so their `@`s and blocks are not picked
// apart first; the caller's home directory is collapsed before the generic
// user-directory patterns; key/value rules run last-ish so query strings and
// headers are already gone.
const PEM_BEGIN_PREFIX = "-----BEGIN ";
const PEM_END_PREFIX = "-----END ";
const PEM_KEY_TAIL = "PRIVATE KEY-----";
const PEM_KEY_WORD_LEN = 11; // "PRIVATE KEY".length
const PEM_REDACTED = "[redacted private key]";

/**
 * Matches `-----{BEGIN|END} [A-Z ]*PRIVATE KEY-----` starting at `start` in linear time.
 * Returns `{ matched: true, end }` on match, or `{ matched: false, nextSearch }` pointing past
 * the `[A-Z ]*` run (which cannot contain `'-'`, so no marker prefix can start inside it).
 */
function scanPemMarker(
  text: string,
  start: number,
  prefix: string,
):
  | { readonly matched: true; readonly end: number }
  | { readonly matched: false; readonly nextSearch: number } {
  const bodyStart = start + prefix.length;
  const len = text.length;
  let pos = bodyStart;
  while (pos < len) {
    const code = text.charCodeAt(pos);
    if (code === 32 || (code >= 65 && code <= 90)) {
      pos += 1;
    } else {
      break;
    }
  }
  if (
    pos - bodyStart >= PEM_KEY_WORD_LEN &&
    text.startsWith(PEM_KEY_TAIL, pos - PEM_KEY_WORD_LEN)
  ) {
    return { matched: true, end: pos + 5 };
  }
  return { matched: false, nextSearch: pos };
}

/**
 * Linear-time replacement equivalent to
 * `/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g`.
 * Avoids O(N^2) regex scanning when input contains many unclosed `-----BEGIN` headers.
 */
function redactPemPrivateKeyBlocks(text: string): string {
  if (!text.includes(PEM_BEGIN_PREFIX) || !text.includes(PEM_END_PREFIX)) {
    return text;
  }
  let out = "";
  let cursor = 0;
  let searchFrom = 0;

  while (true) {
    const beginPos = text.indexOf(PEM_BEGIN_PREFIX, searchFrom);
    if (beginPos === -1) {
      break;
    }
    const beginScan = scanPemMarker(text, beginPos, PEM_BEGIN_PREFIX);
    if (!beginScan.matched) {
      searchFrom = beginScan.nextSearch;
      continue;
    }

    let endSearch = beginScan.end;
    let matchedEnd = -1;
    while (true) {
      const endPos = text.indexOf(PEM_END_PREFIX, endSearch);
      if (endPos === -1) {
        // No further `-----END ` exists anywhere in `text`, so no later BEGIN can close either.
        return cursor === 0 ? text : out + text.slice(cursor);
      }
      const endScan = scanPemMarker(text, endPos, PEM_END_PREFIX);
      if (endScan.matched) {
        matchedEnd = endScan.end;
        break;
      }
      endSearch = endScan.nextSearch;
    }

    out += text.slice(cursor, beginPos);
    out += PEM_REDACTED;
    cursor = matchedEnd;
    searchFrom = matchedEnd;
  }

  return cursor === 0 ? text : out + text.slice(cursor);
}
const SSH_GIT_REMOTE = /\bssh:\/\/git@[^\s'"]+/g;
const SCP_GIT_REMOTE = /\bgit@[A-Za-z0-9.-]+:[^\s'"]+/g;
const USER_HOME_PATH = /\/Users\/[^/\s:'"]+|\/home\/[^/\s:'"]+|[A-Za-z]:\\Users\\[^\\:'"]+/g;
const ANY_URL =
  /\b([a-z][a-z0-9+.-]{0,31}):\/\/([^\s/?#@]*@)?([^\s/?#]+)(\/[^\s?#]*)?(?:\?[^\s#]*)?(?:#[^\s]*)?/gi;
const HTTP_OR_WS_SCHEME = /^(?:https?|wss?)$/i;
const LOOPBACK_HOST = /^(?:127\.0\.0\.1|\[::1\])(?=:\d{1,5}$|$)/;
const EMAIL_ADDRESS = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,63}/g;
const HOME_RELATIVE_PATH = /(~|<user>)[\\/](?:[^\r\n'"()\\/]+[\\/])*([^\s'"()\\/]+)/g;
const BEARER_TOKEN = /\bBearer\s+\S+/gi;
const AUTHORIZATION_HEADER = /\bAuthorization\s*[:=]\s*\S+(\s+\S+)?/gi;
const COOKIE_HEADER = /\b(Set-Cookie|Cookie)\s*:\s*[^\r\n]*/gi;
const TOKEN_SK_ANT = /\bsk-ant-[A-Za-z0-9_-]+/g;
const TOKEN_SK = /\bsk-[A-Za-z0-9_-]{16,}/g;
const TOKEN_GH = /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}/g;
const TOKEN_GH_PAT = /\bgithub_pat_[A-Za-z0-9_]{20,}/g;
const TOKEN_XOX = /\bxox[abprs]-[A-Za-z0-9-]+/g;
const TOKEN_AWS_KEY = /\bAKIA[0-9A-Z]{16}\b/g;
const TOKEN_GOOGLE_KEY = /\bAIza[0-9A-Za-z_-]{35}\b/g;
const TOKEN_JWT = /\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const SENSITIVE_KV =
  /\b(["']?)([A-Za-z0-9_-]{1,64})(["']?)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/g;
const IPV4_ADDRESS = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const IPV6_ADDRESS =
  /(?<![\w:])(?:(?:[0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{0,4}|[0-9a-fA-F:]*::[0-9a-fA-F:]*)(?![\w:])/g;
const CLOCK_TIMESTAMP = /^(?:[01]?\d|2[0-3]):[0-5]\d:[0-5]\d$/;
const LONG_TOKEN_RUN = /\b[A-Za-z0-9_-]{32,}\b/g;
const BASE64_SECRET_RUN = /[A-Za-z0-9+/]{40,}={0,2}/g;

function replaceUrl(
  _match: string,
  scheme: string,
  userinfo: string | undefined,
  host: string,
  path: string | undefined,
): string {
  const keepPath = typeof scheme === "string" && LOCAL_URL_SCHEME.test(scheme);
  const tail = typeof path === "string" && path !== "/" ? (keepPath ? path : "/…") : "";
  const safeHost =
    typeof scheme === "string" && HTTP_OR_WS_SCHEME.test(scheme) && typeof host === "string"
      ? host.replace(LOOPBACK_HOST, "localhost")
      : host;
  return `${scheme}://${typeof userinfo === "string" ? "<redacted>@" : ""}${safeHost}${tail}`;
}

function replaceHomePath(_match: string, _prefix: string, basename: string): string {
  return `~/…/${basename}`;
}

function replaceCookieHeader(_match: string, header: string): string {
  return `${header}: ${REDACTED}`;
}

function replaceSensitiveKv(
  match: string,
  openQ: string,
  key: string,
  closeQ: string,
  separator: string,
  value: string,
): string {
  if (typeof key !== "string" || !SENSITIVE_KEY.test(key)) return match;
  const v = String(value);
  const redacted = v.startsWith('"')
    ? `"${REDACTED}"`
    : v.startsWith("'")
      ? `'${REDACTED}'`
      : REDACTED;
  return `${openQ}${key}${closeQ}${separator}${redacted}`;
}

function replaceIpv6(match: string): string {
  return CLOCK_TIMESTAMP.test(match) ? match : "<ip>";
}

function replaceBase64Secret(match: string): string {
  return /[+/]/.test(match) && /[0-9]/.test(match) && /[a-z]/.test(match) && /[A-Z]/.test(match)
    ? REDACTED
    : match;
}

/**
 * Redacts credentials, paths, addresses and tokens from diagnostic free text.
 * Local text utility only; telemetry must use the technical allowlist helpers above.
 */
export function redactDiagnosticText(text: string, opts: DiagnosticsRedactionOptions): string {
  let out = String(text);
  out = redactPemPrivateKeyBlocks(out);
  // Bound the work first: rules only ever shrink or lightly rewrite, so
  // redacting more than the output cap would be wasted effort — and an
  // uncapped caller (renderer console text) would stall the main thread.
  const inputTruncated = out.length > opts.maxLength;
  if (inputTruncated) {
    out = out.slice(0, opts.maxLength);
  }
  const homeDir = opts.homeDir?.trim();
  if (homeDir && homeDir !== "/" && out.includes(homeDir)) {
    out = out.replaceAll(homeDir, "~");
  }
  // Git remotes
  if (out.includes("git@")) {
    if (out.includes("ssh://git@")) {
      SSH_GIT_REMOTE.lastIndex = 0;
      out = out.replace(SSH_GIT_REMOTE, "<git-url>");
    }
    if (out.includes("git@")) {
      SCP_GIT_REMOTE.lastIndex = 0;
      out = out.replace(SCP_GIT_REMOTE, "<git-url>");
    }
  }
  // User directory paths
  if (out.includes("/Users/") || out.includes("/home/") || out.includes("\\Users\\")) {
    USER_HOME_PATH.lastIndex = 0;
    out = out.replace(USER_HOME_PATH, "<user>");
  }
  // URLs of any scheme
  if (out.includes("://")) {
    ANY_URL.lastIndex = 0;
    out = out.replace(ANY_URL, replaceUrl);
  }
  // Email addresses
  if (out.includes("@")) {
    EMAIL_ADDRESS.lastIndex = 0;
    out = out.replace(EMAIL_ADDRESS, "<email>");
  }
  // Paths under ~ or <user>
  if (out.includes("~") || out.includes("<user>")) {
    HOME_RELATIVE_PATH.lastIndex = 0;
    out = out.replace(HOME_RELATIVE_PATH, replaceHomePath);
  }
  // Bearer tokens
  if (
    out.length >= 8 &&
    (out.includes("er") || out.includes("ER") || out.includes("Er") || out.includes("eR"))
  ) {
    BEARER_TOKEN.lastIndex = 0;
    out = out.replace(BEARER_TOKEN, "Bearer [redacted]");
  }
  // Authorization & Cookie headers
  const hasColon = out.includes(":");
  if (hasColon || out.includes("=")) {
    AUTHORIZATION_HEADER.lastIndex = 0;
    out = out.replace(AUTHORIZATION_HEADER, `Authorization: ${REDACTED}`);
  }
  if (hasColon) {
    COOKIE_HEADER.lastIndex = 0;
    out = out.replace(COOKIE_HEADER, replaceCookieHeader);
  }
  // Known token shapes
  if (out.includes("sk-")) {
    if (out.includes("sk-ant-")) {
      TOKEN_SK_ANT.lastIndex = 0;
      out = out.replace(TOKEN_SK_ANT, REDACTED);
    }
    if (out.length >= 19 && out.includes("sk-")) {
      TOKEN_SK.lastIndex = 0;
      out = out.replace(TOKEN_SK, REDACTED);
    }
  }
  if (out.length >= 24 && out.includes("_")) {
    if (out.includes("gh")) {
      TOKEN_GH.lastIndex = 0;
      out = out.replace(TOKEN_GH, REDACTED);
    }
    if (out.length >= 31 && out.includes("github_pat_")) {
      TOKEN_GH_PAT.lastIndex = 0;
      out = out.replace(TOKEN_GH_PAT, REDACTED);
    }
  }
  if (out.includes("xox")) {
    TOKEN_XOX.lastIndex = 0;
    out = out.replace(TOKEN_XOX, REDACTED);
  }
  if (out.length >= 20 && out.includes("AKIA")) {
    TOKEN_AWS_KEY.lastIndex = 0;
    out = out.replace(TOKEN_AWS_KEY, REDACTED);
  }
  if (out.length >= 39 && out.includes("AIza")) {
    TOKEN_GOOGLE_KEY.lastIndex = 0;
    out = out.replace(TOKEN_GOOGLE_KEY, REDACTED);
  }
  if (out.includes("eyJ")) {
    TOKEN_JWT.lastIndex = 0;
    out = out.replace(TOKEN_JWT, REDACTED);
  }
  // Sensitive key=value / key: value
  if (out.includes(":") || out.includes("=")) {
    SENSITIVE_KV.lastIndex = 0;
    out = out.replace(SENSITIVE_KV, replaceSensitiveKv);
  }
  // IPv4 addresses
  if (out.length >= 7 && out.includes(".")) {
    IPV4_ADDRESS.lastIndex = 0;
    out = out.replace(IPV4_ADDRESS, "<ip>");
  }
  // IPv6 addresses
  if (out.includes(":")) {
    IPV6_ADDRESS.lastIndex = 0;
    out = out.replace(IPV6_ADDRESS, replaceIpv6);
  }
  // Catch-all long token runs
  if (out.length >= 32) {
    LONG_TOKEN_RUN.lastIndex = 0;
    out = out.replace(LONG_TOKEN_RUN, REDACTED);
  }
  // Standard base64 secrets
  if (out.length >= 40 && (out.includes("+") || out.includes("/"))) {
    BASE64_SECRET_RUN.lastIndex = 0;
    out = out.replace(BASE64_SECRET_RUN, replaceBase64Secret);
  }
  if (inputTruncated || out.length > opts.maxLength) {
    out = `${out.slice(0, Math.max(0, opts.maxLength - 1))}…`;
  }
  return out;
}
