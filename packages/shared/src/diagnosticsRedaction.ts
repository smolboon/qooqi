import {
  FeedbackLogEntry,
  DesktopDiagnosticIssue,
  DesktopUpdateFailureReason,
  DESKTOP_RENDERER_ERROR_STACK_MAX_LENGTH,
} from "@qooqi/contracts";
import { Schema } from "effect";

// Decode structured entries: token heuristics over serialized JSON mask long operation names and change the log format.
export const sanitizeFeedbackLogEntry = Schema.decodeUnknownSync(FeedbackLogEntry);

export function sanitizeDesktopUpdateFailureReason(
  reason: unknown,
): DesktopUpdateFailureReason | undefined {
  return Schema.is(DesktopUpdateFailureReason)(reason) ? reason : undefined;
}

export function classifyDesktopUpdateFailure(message: unknown): DesktopUpdateFailureReason {
  if (typeof message !== "string") return "unknown";
  const text = message.slice(0, 1024);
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

export function sanitizeDiagnosticError(input: {
  readonly source: "main" | "renderer";
  readonly message: string;
  readonly stack?: string | undefined;
}): { message: string; stack?: string } {
  const issue = /^Handled issue: ([a-z0-9.-]+) \(([A-Za-z0-9._-]+)\)$/.exec(input.message);
  if (issue && Schema.is(DesktopDiagnosticIssue)({ code: issue[1], reason: issue[2] })) {
    const duration = /^durationMs=(\d{1,9})(?:\n|$)/.exec(input.stack ?? "");
    return {
      message: `Handled issue: ${issue[1]} (${issue[2]})`,
      ...(duration && Number(duration[1]) <= 604_800_000
        ? { stack: `durationMs=${Number(duration[1])}` }
        : {}),
    };
  }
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
  readonly homeDir?: string | undefined;
  readonly maxLength: number;
}

const REDACTED = "[redacted]";
const LOCAL_URL_SCHEME =
  /^(?:file|qooqi(?:-[a-z]+)?|node|electron|devtools|chrome|chrome-extension)$/i;

/** Order matters: PEM blocks and git remotes run before the email/URL rules, and the home directory collapses before user-dir patterns. */
// PEM blocks are replaced before input truncation so a key split across the
// maxLength boundary never leaks material.
export const PEM_BLOCK =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gi;
const SSH_GIT_REMOTE = /\bssh:\/\/git@[^\s'"]+/g;
const SCP_GIT_REMOTE = /\bgit@[A-Za-z0-9.-]+:[^\s'"]+/g;
const USER_HOME_PATH = /\/Users\/[^/\s:'"]+|\/home\/[^/\s:'"]+|[A-Za-z]:\\Users\\[^\\:'"]+/g;
const ANY_URL =
  /\b([a-z][a-z0-9+.-]{0,31}):\/\/([^\s/?#@]*@)?([^\s/?#]+)(\/[^\s?#]*)?(?:\?[^\s#]*)?(?:#[^\s]*)?/gi;
const HTTP_OR_WS_SCHEME = /^(?:https?|wss?)$/i;
const LOOPBACK_HOST = /^(?:127\.0\.0\.1|\[::1\])(?=:\d{1,5}$|$)/;
// Bounds keep this linear: an unbounded `+` before a required `@` rescans to end of input at every position.
const EMAIL_ADDRESS = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,63}/g;
const HOME_RELATIVE_PATH = /(~|<user>)[\\/](?:[^\r\n'"()\\/]+[\\/])*([^\s'"()\\/]+)/g;
const AUTHORIZATION_DIGEST =
  /\bAuthorization[\t\p{Zs}]*[:=][\t\p{Zs}]*Digest\b[^\r\n]*(?:\r?\n[\t\p{Zs}]+[^\r\n]*)*/giu;
const COOKIE_HEADER = /\b(Set-Cookie|Cookie)\s*:\s*[^\r\n]*/gi;
// Match the key before its value so "config: token=..." still masks the token; keep key scans bounded on long inputs.
const SENSITIVE_ASSIGNMENT =
  /\b(?!(?:authorization|keyboard|sidebar)[\t\p{Zs}]*[:=])(?=[\w-]{0,63}(?:token|secret|pwd|pass(?:word|wd|phrase)|api[_-]?key|auth|cookie|session|credential|key|sess|sid))[\w-]{1,64}["']?[\t\p{Zs}]*[:=]\s*/u;
const SENSITIVE_FLAG =
  /--(?:api[_-]?key|password|passphrase|(?:access-|refresh-|auth-)?token|(?:client-)?secret)[\t\p{Zs}]+/u;
const QUOTED_VALUE =
  /"(?:\\[^\r\n]|[^"\\\r\n])*(?:"|(?=[\r\n]|$))|'(?:\\[^\r\n]|[^'\\\r\n])*(?:'|(?=[\r\n]|$))/u;
// Punctuation can be part of a password. Mask through the next space for unquoted values.
const SENSITIVE_VALUE = new RegExp(
  String.raw`(?:(?:basic|bearer|token)[\t\p{Zs}]+)?(?:${QUOTED_VALUE.source}|(?:[^\s,;&]|[,;&](?!["']?[\w-]{1,64}["']?[\t\p{Zs}]*[:=]))+)`,
  "u",
);
const SENSITIVE_ASSIGNMENT_OR_FLAG = new RegExp(
  `(${SENSITIVE_FLAG.source}|${SENSITIVE_ASSIGNMENT.source})(${SENSITIVE_VALUE.source})`,
  "giu",
);
const AUTHORIZATION_QUOTED = new RegExp(
  String.raw`\bAuthorization[\t\p{Zs}]*[:=][\t\p{Zs}]*[\w-]+[\t\p{Zs}]+(?:${QUOTED_VALUE.source})`,
  "giu",
);
const AUTHORIZATION_FOLDED_COLON =
  /\bAuthorization[\t\p{Zs}]*[:=][\t\p{Zs}]*\r?\n[\t\p{Zs}]+(?:Basic|Bearer|Digest|Negotiate)\b[^\r\n]*(?:\r?\n[\t\p{Zs}]+[^\r\n]*)*/giu;
const AUTHORIZATION_FOLDED_SCHEME = new RegExp(
  String.raw`\bAuthorization[\t\p{Zs}]*[:=][\t\p{Zs}]*(?:Basic|Bearer|Negotiate)[\t\p{Zs}]*\r?\n[\t\p{Zs}]+(?:${QUOTED_VALUE.source}|\S+)`,
  "giu",
);
// A repeated pass must leave report text after an already masked header intact.
const AUTHORIZATION_GENERIC =
  /\bAuthorization[\t\p{Zs}]*[:=][\t\p{Zs}]*(?:\[redacted\](?=$|[\s\p{P}])|["'][^\r\n]*|\S+(?:[\t\p{Zs}]+\S+)?)/giu;
const BEARER_TOKEN = new RegExp(
  String.raw`\bBearer(?:[\t\p{Zs}]+|[\t\p{Zs}]*\r?\n[\t\p{Zs}]+)(?:${QUOTED_VALUE.source}|\S+)`,
  "giu",
);
const TOKEN_SK_ANT = /\bsk-ant-[A-Za-z0-9_-]+/g;
const TOKEN_SK = /\bsk-[A-Za-z0-9_-]{16,}/g;
const TOKEN_GH = /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}/g;
const TOKEN_GH_PAT = /\bgithub_pat_[A-Za-z0-9_]{20,}/g;
const TOKEN_XOX = /\bxox[abprs]-[A-Za-z0-9-]+/g;
const TOKEN_AWS_KEY = /\bAKIA[0-9A-Z]{16}\b/g;
const TOKEN_GOOGLE_KEY = /\bAIza[0-9A-Za-z_-]{35}\b/g;
const TOKEN_JWT = /\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;

export const KNOWN_TOKEN_PATTERNS: ReadonlyArray<RegExp> = [
  TOKEN_SK_ANT,
  TOKEN_SK,
  TOKEN_GH,
  TOKEN_GH_PAT,
  TOKEN_XOX,
  TOKEN_AWS_KEY,
  TOKEN_GOOGLE_KEY,
  TOKEN_JWT,
];

const IPV4_ADDRESS = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
// Word boundaries stop matches inside net::ERR_* codes and stack locations like writable:570:12; HH:MM:SS timestamps are kept.
const IPV6_ADDRESS =
  /(?<![\w:])(?:(?:[0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{0,4}|[0-9a-fA-F:]*::[0-9a-fA-F:]*)(?![\w:])/g;
const CLOCK_TIMESTAMP = /^(?:[01]?\d|2[0-3]):[0-5]\d:[0-5]\d$/;
const LONG_TOKEN_RUN = /\b[A-Za-z0-9_-]{32,}\b/g;
// Standard base64 secrets (AWS keys) use plus and slash, which the run above stops at; mixed case plus a digit avoids ordinary paths.
const BASE64_SECRET_RUN = /[A-Za-z0-9+/]{40,}={0,2}/g;

// Network URLs keep only scheme+host since paths carry org, repo and ticket names; local schemes keep paths for readable stack frames.
function replaceUrl(
  _match: string,
  scheme: string,
  userinfo: string | undefined,
  host: string,
  path: string | undefined,
): string {
  const keepPath = typeof scheme === "string" && LOCAL_URL_SCHEME.test(scheme);
  const tail = typeof path === "string" && path !== "/" ? (keepPath ? path : "/…") : "";
  // Keep loopback origins recognizable across redaction passes so fingerprinting can still normalize their changing ports.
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

function replaceSensitiveAssignmentOrFlag(_match: string, prefix: string, value: string): string {
  const quote = String(value)[0];
  const redacted = quote === '"' || quote === "'" ? quote + REDACTED + quote : REDACTED;
  return String(prefix) + redacted;
}

function replaceIpv6(match: string): string {
  return CLOCK_TIMESTAMP.test(match) ? match : "<ip>";
}

function replaceBase64Secret(match: string): string {
  return /[+/]/.test(match) && /[0-9]/.test(match) && /[a-z]/.test(match) && /[A-Z]/.test(match)
    ? REDACTED
    : match;
}

export function redactDiagnosticText(text: string, opts: DiagnosticsRedactionOptions): string {
  let out = String(text);
  if (out.includes("-----")) {
    PEM_BLOCK.lastIndex = 0;
    out = out.replace(PEM_BLOCK, "[redacted private key]");
  }
  // Bound the work first: an uncapped caller (renderer console text) would stall the main thread.
  const inputTruncated = out.length > opts.maxLength;
  if (inputTruncated) {
    out = out.slice(0, opts.maxLength);
  }
  const homeDir = opts.homeDir?.trim();
  if (homeDir && homeDir !== "/" && out.includes(homeDir)) {
    out = out.replaceAll(homeDir, "~");
  }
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
  if (out.includes("/Users/") || out.includes("/home/") || out.includes("\\Users\\")) {
    USER_HOME_PATH.lastIndex = 0;
    out = out.replace(USER_HOME_PATH, "<user>");
  }
  if (out.includes("://")) {
    ANY_URL.lastIndex = 0;
    out = out.replace(ANY_URL, replaceUrl);
  }
  if (out.includes("@")) {
    EMAIL_ADDRESS.lastIndex = 0;
    out = out.replace(EMAIL_ADDRESS, "<email>");
  }
  if (out.includes("~") || out.includes("<user>")) {
    HOME_RELATIVE_PATH.lastIndex = 0;
    out = out.replace(HOME_RELATIVE_PATH, replaceHomePath);
  }
  const hasColon = out.includes(":");
  const hasKeyValueSep = hasColon || out.includes("=");
  if (hasKeyValueSep) {
    AUTHORIZATION_DIGEST.lastIndex = 0;
    out = out.replace(AUTHORIZATION_DIGEST, "Authorization: [redacted]");
  }
  if (hasColon) {
    COOKIE_HEADER.lastIndex = 0;
    out = out.replace(COOKIE_HEADER, replaceCookieHeader);
  }
  // Match only sensitive assignments and flags, before Bearer replacement, to keep quotes and neighbouring fields intact in pasted JSON.
  if (hasKeyValueSep || out.includes("--")) {
    SENSITIVE_ASSIGNMENT_OR_FLAG.lastIndex = 0;
    out = out.replace(SENSITIVE_ASSIGNMENT_OR_FLAG, replaceSensitiveAssignmentOrFlag);
  }
  if (hasKeyValueSep) {
    AUTHORIZATION_QUOTED.lastIndex = 0;
    out = out.replace(AUTHORIZATION_QUOTED, "Authorization: [redacted]");
    if (out.includes("\n")) {
      AUTHORIZATION_FOLDED_COLON.lastIndex = 0;
      out = out.replace(AUTHORIZATION_FOLDED_COLON, "Authorization: [redacted]");
      AUTHORIZATION_FOLDED_SCHEME.lastIndex = 0;
      out = out.replace(AUTHORIZATION_FOLDED_SCHEME, "Authorization: [redacted]");
    }
    AUTHORIZATION_GENERIC.lastIndex = 0;
    out = out.replace(AUTHORIZATION_GENERIC, "Authorization: [redacted]");
  }
  if (
    out.length >= 8 &&
    (out.includes("er") || out.includes("ER") || out.includes("Er") || out.includes("eR"))
  ) {
    BEARER_TOKEN.lastIndex = 0;
    out = out.replace(BEARER_TOKEN, "Bearer [redacted]");
  }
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
  if (out.length >= 7 && out.includes(".")) {
    IPV4_ADDRESS.lastIndex = 0;
    out = out.replace(IPV4_ADDRESS, "<ip>");
  }
  if (out.includes(":")) {
    IPV6_ADDRESS.lastIndex = 0;
    out = out.replace(IPV6_ADDRESS, replaceIpv6);
  }
  if (out.length >= 32) {
    LONG_TOKEN_RUN.lastIndex = 0;
    out = out.replace(LONG_TOKEN_RUN, REDACTED);
  }
  if (out.length >= 40 && (out.includes("+") || out.includes("/"))) {
    BASE64_SECRET_RUN.lastIndex = 0;
    out = out.replace(BASE64_SECRET_RUN, replaceBase64Secret);
  }
  if (inputTruncated || out.length > opts.maxLength) {
    out = `${out.slice(0, Math.max(0, opts.maxLength - 1))}…`;
  }
  return out;
}
