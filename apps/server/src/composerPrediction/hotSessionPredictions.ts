/**
 * hotSessionPredictions - Zero-spawn warm cache, secret masking, and warm-session
 * RPC sampler hooks for composer predictions.
 *
 * Active provider sessions that emit turn-end prompt suggestions natively (such
 * as Claude Agent SDK's `promptSuggestions: true` -> `prompt_suggestion` stream
 * message) publish their latest turn suggestion here. `composerPrediction.ts` and
 * `ComposerPredictionService` consult this cache first before spawning a cold CLI
 * process.
 *
 * Also defines the warm-session RPC sampler interface and Codex `thread/sample`
 * hook for providers that support in-session low-effort sampling without a cold
 * subprocess, with automatic secret masking and negative capability caching so
 * unsupported backends fall back cleanly to the cold text-generation path.
 *
 * @module hotSessionPredictions
 */
import type { ModelSelection, ProviderKind, ThreadId, TurnId } from "@qooqi/contracts";
import { Cause, Effect } from "effect";

import { isSensitiveKey } from "../sensitiveKeys.ts";

export const HOT_SESSION_PREDICTION_CACHE_LIMIT = 128;
export const HOT_SESSION_PREDICTION_TTL_MS = 5 * 60 * 1_000;
export const CLAUDE_PROMPT_SUGGESTION_MESSAGE_TYPE = "prompt_suggestion" as const;
export const CODEX_WARM_SESSION_SAMPLE_METHOD = "thread/sample" as const;
export const DEFAULT_CODEX_WARM_SAMPLE_MAX_OUTPUT_TOKENS = 96;

export const COMPOSER_PREDICTION_REDACTED_VALUE = "[REDACTED]";

const PEM_PRIVATE_KEY_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const URL_USERINFO_CREDENTIAL_PATTERN = /\b([a-z][a-z0-9+.-]{0,31}:\/\/)[^/\s:@]+:[^/\s@]+@/giu;
const QUERY_SECRET_PARAM_PATTERN =
  /([?&](?:access[-_]?token|api[-_]?key|api[-_]?token|auth|auth[-_]?token|authorization|client[-_]?secret|cookie|credential|credentials|id[-_]?token|passphrase|passwd|password|private[-_]?key|refresh[-_]?token|secret|secret[-_]?key|session[-_]?token|token)=)[^&#\s]*/giu;
const AUTH_SCHEME_TOKEN_PATTERN = /\b(Bearer|Basic|Digest)\s+[A-Za-z0-9._~+/=-]{8,}/giu;
const AUTH_HEADER_PATTERN = /\b(Authorization|Proxy-Authorization)\s*:\s*[^\r\n]+/giu;
const COOKIE_HEADER_PATTERN = /\b(Set-Cookie|Cookie)\s*:\s*[^\r\n]+/giu;
const KNOWN_SECRET_TOKEN_PATTERN =
  /\b(?:sk-ant-[A-Za-z0-9_-]{10,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}|(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}\b|AIza[0-9A-Za-z_-]{35}\b|(?:pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|(?:npm|hf)_[A-Za-z0-9]{20,}|(?:pypi|glpat)-[A-Za-z0-9_-]{20,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g;
const KEY_VALUE_SECRET_PATTERN =
  /(["']?)([A-Za-z][A-Za-z0-9_.-]{1,63})\1(\s*[:=]\s*)("[^"\r\n]*"|'[^'\r\n]*'|`[^`\r\n]*`|[^\s,;&})\]]+)/g;
const UNICODE_WHITESPACE_CHAR = /\s/;

function isAsciiAlphaCode(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isKeyValueKeyCode(code: number): boolean {
  return (
    isAsciiAlphaCode(code) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x5f ||
    code === 0x2e ||
    code === 0x2d
  );
}

function isWhitespaceAt(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code <= 0x20) {
    return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  }
  return code >= 0x80 && UNICODE_WHITESPACE_CHAR.test(text[index]!);
}

/**
 * Fast-path pre-scan anchored on `:`/`=` separators. Avoids running the
 * unanchored `KEY_VALUE_SECRET_PATTERN` across every word in ordinary prose
 * while still checking every candidate key against `isSensitiveKey` (including
 * dynamically registered provider credential keys).
 */
function hasSensitiveKeyValueCandidate(text: string): boolean {
  let nextColon = text.indexOf(":");
  let nextEq = text.indexOf("=");
  while (nextColon !== -1 || nextEq !== -1) {
    let sep: number;
    if (nextColon !== -1 && (nextEq === -1 || nextColon < nextEq)) {
      sep = nextColon;
      nextColon = text.indexOf(":", sep + 1);
    } else {
      sep = nextEq;
      nextEq = text.indexOf("=", sep + 1);
    }
    let end = sep - 1;
    while (end >= 0 && isWhitespaceAt(text, end)) {
      end -= 1;
    }
    if (end < 1) continue;
    const endCode = text.charCodeAt(end);
    const quoteCode = endCode === 0x22 || endCode === 0x27 ? endCode : 0;
    const keyEnd = quoteCode !== 0 ? end : end + 1;
    const minStart = Math.max(0, keyEnd - 64);
    let keyStart = keyEnd;
    while (keyStart > minStart && isKeyValueKeyCode(text.charCodeAt(keyStart - 1))) {
      keyStart -= 1;
    }
    if (quoteCode !== 0) {
      if (keyStart === 0 || text.charCodeAt(keyStart - 1) !== quoteCode) continue;
    } else {
      while (keyStart < keyEnd && !isAsciiAlphaCode(text.charCodeAt(keyStart))) {
        keyStart += 1;
      }
    }
    const keyLength = keyEnd - keyStart;
    if (keyLength < 2 || keyLength > 64 || !isAsciiAlphaCode(text.charCodeAt(keyStart))) {
      continue;
    }
    if (isSensitiveKey(text.slice(keyStart, keyEnd))) {
      return true;
    }
  }
  return false;
}

/**
 * Masks private keys, known provider/cloud tokens, auth headers, URL
 * credentials, and sensitive key/value assignments in transcript text or
 * generated suggestions before they enter or leave any composer prediction path,
 * while leaving ordinary code and identifiers intact.
 */
export function redactComposerPredictionSecrets(text: string): string {
  if (text.length === 0) {
    return text;
  }
  let out = text;
  if (out.includes("PRIVATE KEY-----")) {
    out = out.replace(PEM_PRIVATE_KEY_PATTERN, COMPOSER_PREDICTION_REDACTED_VALUE);
  }
  if (out.includes("://")) {
    out = out.replace(URL_USERINFO_CREDENTIAL_PATTERN, `$1${COMPOSER_PREDICTION_REDACTED_VALUE}@`);
  }
  if (out.includes("?") || out.includes("&")) {
    out = out.replace(QUERY_SECRET_PARAM_PATTERN, `$1${COMPOSER_PREDICTION_REDACTED_VALUE}`);
  }
  if (out.includes(":")) {
    out = out
      .replace(AUTH_HEADER_PATTERN, `$1: ${COMPOSER_PREDICTION_REDACTED_VALUE}`)
      .replace(COOKIE_HEADER_PATTERN, `$1: ${COMPOSER_PREDICTION_REDACTED_VALUE}`);
  }
  out = out
    .replace(AUTH_SCHEME_TOKEN_PATTERN, `$1 ${COMPOSER_PREDICTION_REDACTED_VALUE}`)
    .replace(KNOWN_SECRET_TOKEN_PATTERN, COMPOSER_PREDICTION_REDACTED_VALUE);

  if (hasSensitiveKeyValueCandidate(out)) {
    out = out.replace(
      KEY_VALUE_SECRET_PATTERN,
      (match, quote: string, key: string, separator: string, value: string) => {
        if (!isSensitiveKey(key) || value.includes(COMPOSER_PREDICTION_REDACTED_VALUE)) {
          return match;
        }
        const wrapped =
          value.startsWith('"') && value.endsWith('"')
            ? `"${COMPOSER_PREDICTION_REDACTED_VALUE}"`
            : value.startsWith("'") && value.endsWith("'")
              ? `'${COMPOSER_PREDICTION_REDACTED_VALUE}'`
              : value.startsWith("`") && value.endsWith("`")
                ? `\`${COMPOSER_PREDICTION_REDACTED_VALUE}\``
                : COMPOSER_PREDICTION_REDACTED_VALUE;
        return `${quote}${key}${quote}${separator}${wrapped}`;
      },
    );
  }

  return out;
}

export interface HotSessionPredictionEntry {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly provider: ProviderKind;
  readonly suggestion: string;
  readonly capturedAtMs: number;
}

export interface HotSessionPredictionCache {
  readonly record: (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly provider: ProviderKind;
    readonly suggestion: string;
    readonly capturedAtMs?: number;
  }) => boolean;
  readonly get: (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly provider?: ProviderKind;
    readonly nowMs?: number;
  }) => string | undefined;
  readonly invalidate: (threadId: ThreadId) => void;
  readonly clear: () => void;
  readonly size: () => number;
}

export function createHotSessionPredictionCache(
  options: {
    readonly limit?: number;
    readonly ttlMs?: number;
    readonly nowMs?: () => number;
  } = {},
): HotSessionPredictionCache {
  const limit = Math.max(1, options.limit ?? HOT_SESSION_PREDICTION_CACHE_LIMIT);
  const ttlMs = Math.max(1, options.ttlMs ?? HOT_SESSION_PREDICTION_TTL_MS);
  const nowMs = options.nowMs ?? Date.now;
  // Keyed by threadId (oldest first) so each thread retains at most its latest
  // turn-end suggestion and evicts LRU entries cleanly.
  const entries = new Map<ThreadId, HotSessionPredictionEntry>();

  return {
    record(input): boolean {
      const suggestion = redactComposerPredictionSecrets(input.suggestion).trim();
      if (suggestion.length === 0) {
        entries.delete(input.threadId);
        return false;
      }
      entries.delete(input.threadId);
      entries.set(input.threadId, {
        threadId: input.threadId,
        turnId: input.turnId,
        provider: input.provider,
        suggestion,
        capturedAtMs: input.capturedAtMs ?? nowMs(),
      });
      for (const oldest of entries.keys()) {
        if (entries.size <= limit) break;
        entries.delete(oldest);
      }
      return true;
    },
    get(input): string | undefined {
      const entry = entries.get(input.threadId);
      if (!entry) {
        return undefined;
      }
      const now = input.nowMs ?? nowMs();
      if (now - entry.capturedAtMs > ttlMs) {
        entries.delete(input.threadId);
        return undefined;
      }
      if (entry.turnId !== input.turnId) {
        return undefined;
      }
      if (input.provider !== undefined && entry.provider !== input.provider) {
        return undefined;
      }
      // Refresh LRU position on hit.
      entries.delete(input.threadId);
      entries.set(input.threadId, entry);
      return entry.suggestion;
    },
    invalidate(threadId): void {
      entries.delete(threadId);
    },
    clear(): void {
      entries.clear();
    },
    size(): number {
      return entries.size;
    },
  };
}

export interface HotSessionPredictionSampleInput {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly conversation: string;
  readonly modelSelection: ModelSelection;
}

export interface HotSessionPredictionSampler {
  readonly provider: ProviderKind;
  /**
   * Attempts to sample a composer prediction from a warm provider session.
   * Returns `{ suggestion }` when answered, or `null` to fall back cleanly to
   * the cold text-generation path.
   */
  readonly sample: (
    input: HotSessionPredictionSampleInput,
  ) => Effect.Effect<{ readonly suggestion: string | null } | null, unknown>;
}

export interface ClaudePromptSuggestionFrame {
  readonly type: typeof CLAUDE_PROMPT_SUGGESTION_MESSAGE_TYPE;
  readonly suggestion?: unknown;
}

export function isClaudePromptSuggestionFrame(
  value: unknown,
): value is ClaudePromptSuggestionFrame {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    (value as { readonly type?: unknown }).type === CLAUDE_PROMPT_SUGGESTION_MESSAGE_TYPE
  );
}

export interface CodexWarmSessionSampleParams {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly prompt: string;
  readonly model: string;
  readonly reasoningEffort: string;
  readonly maxOutputTokens: number;
}

export interface CodexWarmSessionSampleResponse {
  readonly suggestion?: string | null | undefined;
  readonly text?: string | null | undefined;
  readonly outputText?: string | null | undefined;
}

export interface CodexWarmSessionSamplerOptions {
  readonly request: (
    method: typeof CODEX_WARM_SESSION_SAMPLE_METHOD,
    params: CodexWarmSessionSampleParams,
  ) =>
    | Promise<CodexWarmSessionSampleResponse | null | undefined>
    | Effect.Effect<CodexWarmSessionSampleResponse | null | undefined, unknown>;
  /** Optional check so idle/cold threads skip RPC and fall straight through to cold generation. */
  readonly hasActiveSession?: ((threadId: ThreadId) => boolean) | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly isUnsupportedError?: ((cause: unknown) => boolean) | undefined;
}

export interface CodexWarmSessionPredictionSampler extends HotSessionPredictionSampler {
  readonly provider: "codex";
  readonly isSupported: () => boolean;
  readonly resetSupportCache: () => void;
}

const UNSUPPORTED_RPC_MESSAGE_PATTERN =
  /\b(?:method not found|unknown method|unsupported(?: method)?|not supported|not implemented)\b/i;

export function isCodexWarmSampleUnsupportedError(cause: unknown): boolean {
  if (typeof cause === "object" && cause !== null) {
    const code = "code" in cause ? (cause as { readonly code?: unknown }).code : undefined;
    if (code === -32601 || code === "method_not_found" || code === "unsupported_method") {
      return true;
    }
    const message =
      "message" in cause && typeof (cause as { readonly message?: unknown }).message === "string"
        ? (cause as { readonly message: string }).message
        : undefined;
    if (message !== undefined && UNSUPPORTED_RPC_MESSAGE_PATTERN.test(message)) {
      return true;
    }
  }
  return typeof cause === "string" && UNSUPPORTED_RPC_MESSAGE_PATTERN.test(cause);
}

function extractCodexReasoningEffort(selection: ModelSelection): string {
  const options: unknown = selection.options;
  if (Array.isArray(options)) {
    const found = options.find(
      (entry): entry is { readonly id: string; readonly value: string } =>
        typeof entry === "object" &&
        entry !== null &&
        (entry as { readonly id?: unknown }).id === "reasoningEffort" &&
        typeof (entry as { readonly value?: unknown }).value === "string",
    );
    if (found && found.value.trim().length > 0) {
      return found.value.trim();
    }
    return "low";
  }
  if (typeof options === "object" && options !== null && "reasoningEffort" in options) {
    const effort = (options as { readonly reasoningEffort?: unknown }).reasoningEffort;
    if (typeof effort === "string" && effort.trim().length > 0) {
      return effort.trim();
    }
  }
  return "low";
}

function parseCodexWarmSampleResponse(
  response: CodexWarmSessionSampleResponse | null | undefined,
): { readonly suggestion: string | null } | null {
  if (response === null || response === undefined) {
    return null;
  }
  const hasSuggestionField = "suggestion" in response && response.suggestion !== undefined;
  const hasTextField = "text" in response && response.text !== undefined;
  const hasOutputTextField = "outputText" in response && response.outputText !== undefined;
  if (!hasSuggestionField && !hasTextField && !hasOutputTextField) {
    return null;
  }
  const raw = hasSuggestionField
    ? response.suggestion
    : hasTextField
      ? response.text
      : response.outputText;
  if (raw === null) {
    return { suggestion: null };
  }
  if (typeof raw !== "string") {
    return null;
  }
  const masked = redactComposerPredictionSecrets(raw).trim();
  return { suggestion: masked.length > 0 ? masked : null };
}

/**
 * Builds a warm-session `HotSessionPredictionSampler` backed by Codex's
 * `thread/sample` JSON-RPC hook. Applies secret masking on both outbound
 * conversation prompts and inbound suggestions, skips cold threads with zero
 * RPC calls, caches unsupported-method responses (`-32601`) to avoid repeated
 * RPC failures on older Codex builds, and returns `null` on miss/error for
 * seamless fallback to cold text generation.
 */
export function createCodexWarmSessionPredictionSampler(
  options: CodexWarmSessionSamplerOptions,
): CodexWarmSessionPredictionSampler {
  const maxOutputTokens = Math.max(
    1,
    Math.floor(options.maxOutputTokens ?? DEFAULT_CODEX_WARM_SAMPLE_MAX_OUTPUT_TOKENS),
  );
  const checkUnsupported = options.isUnsupportedError ?? isCodexWarmSampleUnsupportedError;
  let supported = true;

  return {
    provider: "codex",
    isSupported: () => supported,
    resetSupportCache: () => {
      supported = true;
    },
    sample(input) {
      return Effect.suspend(() => {
        if (!supported) {
          return Effect.succeed(null);
        }
        if (options.hasActiveSession !== undefined && !options.hasActiveSession(input.threadId)) {
          return Effect.succeed(null);
        }
        const params: CodexWarmSessionSampleParams = {
          threadId: input.threadId,
          turnId: input.turnId,
          prompt: redactComposerPredictionSecrets(input.conversation),
          model: input.modelSelection.model,
          reasoningEffort: extractCodexReasoningEffort(input.modelSelection),
          maxOutputTokens,
        };
        const rawCall = options.request(CODEX_WARM_SESSION_SAMPLE_METHOD, params);
        const rpcEffect = Effect.isEffect(rawCall)
          ? rawCall
          : Effect.tryPromise({
              try: () => rawCall,
              catch: (cause) => cause,
            });
        return rpcEffect.pipe(
          Effect.map(parseCodexWarmSampleResponse),
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) {
              return Effect.failCause(cause);
            }
            if (checkUnsupported(Cause.squash(cause))) {
              supported = false;
            }
            return Effect.succeed(null);
          }),
        );
      });
    },
  };
}

export const defaultHotSessionPredictionCache: HotSessionPredictionCache =
  createHotSessionPredictionCache();

const defaultHotSessionSamplers = new Map<ProviderKind, HotSessionPredictionSampler>();

export function recordHotSessionPrediction(input: {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly provider: ProviderKind;
  readonly suggestion: string;
  readonly capturedAtMs?: number;
}): boolean {
  return defaultHotSessionPredictionCache.record(input);
}

/**
 * Captures a native Claude Agent SDK `prompt_suggestion` turn-end payload into
 * the hot-session cache with mandatory secret masking.
 */
export function recordClaudePromptSuggestion(input: {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly suggestion: string;
  readonly capturedAtMs?: number;
  readonly cache?: HotSessionPredictionCache;
}): boolean {
  const targetCache = input.cache ?? defaultHotSessionPredictionCache;
  return targetCache.record({
    threadId: input.threadId,
    turnId: input.turnId,
    provider: "claudeAgent",
    suggestion: input.suggestion,
    ...(input.capturedAtMs !== undefined ? { capturedAtMs: input.capturedAtMs } : {}),
  });
}

export function getHotSessionPrediction(input: {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly provider?: ProviderKind;
  readonly nowMs?: number;
}): string | undefined {
  return defaultHotSessionPredictionCache.get(input);
}

export function invalidateHotSessionPrediction(threadId: ThreadId): void {
  defaultHotSessionPredictionCache.invalidate(threadId);
}

export function clearHotSessionPredictions(): void {
  defaultHotSessionPredictionCache.clear();
}

export function registerHotSessionPredictionSampler(sampler: HotSessionPredictionSampler): void {
  defaultHotSessionSamplers.set(sampler.provider, sampler);
}

export function unregisterHotSessionPredictionSampler(
  provider: ProviderKind,
  sampler?: HotSessionPredictionSampler,
): void {
  if (sampler === undefined || defaultHotSessionSamplers.get(provider) === sampler) {
    defaultHotSessionSamplers.delete(provider);
  }
}

export function getHotSessionPredictionSampler(
  provider: ProviderKind,
): HotSessionPredictionSampler | undefined {
  return defaultHotSessionSamplers.get(provider);
}

export function clearHotSessionPredictionSamplers(): void {
  defaultHotSessionSamplers.clear();
}
