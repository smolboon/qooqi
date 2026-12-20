// FILE: transcriptUsageParsers.ts
// Purpose: Pure line parsers for the usage Claude Code and Codex write to their own
// session files, so Usage → Analytics can count sessions run anywhere on this Mac
// (the "This Mac" scope), not only Qooqi's chats. Antigravity's records come from its
// conversation databases instead (antigravityConversationUsage.ts).
// Layer: server usage parsing (pure, no filesystem).

/** Token counts for one model response. The five parts are disjoint. */
export interface TranscriptTokenCounts {
  /** Input that was neither read from nor written to the prompt cache. */
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  /** Cache writes kept for 5 minutes (Codex reports all of its writes here). */
  readonly cacheWrite5mTokens: number;
  /** Cache writes kept for 1 hour, billed at a higher rate than 5-minute ones. */
  readonly cacheWrite1hTokens: number;
  /** Output, reasoning included. */
  readonly outputTokens: number;
}

export type TranscriptProvider = "claudeAgent" | "codex" | "antigravity";

/** One model response with usage, or one turn the user started. */
export type TranscriptRecord =
  | {
      readonly kind: "usage";
      readonly provider: TranscriptProvider;
      readonly codexTurnId?: string;
      readonly timestampMs: number;
      readonly model: string;
      /** The model whose API price applies, when it differs from `model`. */
      readonly priceModel?: string;
      /** Working directory of the session, for project attribution. */
      readonly cwd: string;
      readonly tokens: TranscriptTokenCounts;
      /** A cost written in the session file itself; null when there is none. */
      readonly reportedCostUsd: number | null;
      /** Claude fast mode, billed at a model-specific multiple. */
      readonly fast: boolean;
      /** True for a request that ended in an API error instead of a response. */
      readonly failed: boolean;
      /**
       * Claude repeats one response's usage on every content block, and resumed
       * sessions copy earlier responses into new files: records with the same key
       * are one response. Null when the record is unique.
       */
      readonly dedupeKey: string | null;
    }
  | {
      readonly kind: "turn";
      readonly provider: TranscriptProvider;
      readonly timestampMs: number;
      readonly model: string;
      readonly cwd: string;
      /** Resumed and forked sessions copy earlier turns; one key is one turn. */
      readonly dedupeKey: string;
    };

export type TranscriptUsageRecord = Extract<TranscriptRecord, { kind: "usage" }>;

export function transcriptTokenTotal(tokens: TranscriptTokenCounts): number {
  return (
    tokens.inputTokens +
    tokens.cacheReadTokens +
    tokens.cacheWrite5mTokens +
    tokens.cacheWrite1hTokens +
    tokens.outputTokens
  );
}

/** All input the model read for the request, cached or not. Picks the price tier. */
export function transcriptPromptTokens(tokens: TranscriptTokenCounts): number {
  return transcriptTokenTotal(tokens) - tokens.outputTokens;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146_097 + doe - 719_468;
}

function isValidCivilDay(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  if (day <= 28) return true;
  if (month === 2) {
    return day <= ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28);
  }
  return day <= (month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31);
}

export function parseIsoTimestampMs(value: string): number {
  const len = value.length;
  if (
    (len === 24 || len === 20) &&
    value.charCodeAt(len - 1) === 90 &&
    value.charCodeAt(4) === 45 &&
    value.charCodeAt(7) === 45 &&
    value.charCodeAt(10) === 84 &&
    value.charCodeAt(13) === 58 &&
    value.charCodeAt(16) === 58
  ) {
    const y0 = value.charCodeAt(0) - 48;
    const y1 = value.charCodeAt(1) - 48;
    const y2 = value.charCodeAt(2) - 48;
    const y3 = value.charCodeAt(3) - 48;
    const m0 = value.charCodeAt(5) - 48;
    const m1 = value.charCodeAt(6) - 48;
    const d0 = value.charCodeAt(8) - 48;
    const d1 = value.charCodeAt(9) - 48;
    const h0 = value.charCodeAt(11) - 48;
    const h1 = value.charCodeAt(12) - 48;
    const min0 = value.charCodeAt(14) - 48;
    const min1 = value.charCodeAt(15) - 48;
    const s0 = value.charCodeAt(17) - 48;
    const s1 = value.charCodeAt(18) - 48;
    if (
      (y0 | y1 | y2 | y3 | m0 | m1 | d0 | d1 | h0 | h1 | min0 | min1 | s0 | s1) >= 0 &&
      y0 <= 9 &&
      y1 <= 9 &&
      y2 <= 9 &&
      y3 <= 9 &&
      m0 <= 9 &&
      m1 <= 9 &&
      d0 <= 9 &&
      d1 <= 9 &&
      h0 <= 9 &&
      h1 <= 9 &&
      min0 <= 9 &&
      min1 <= 9 &&
      s0 <= 9 &&
      s1 <= 9
    ) {
      let ms = 0;
      let validMs = true;
      if (len === 24) {
        if (value.charCodeAt(19) !== 46) {
          validMs = false;
        } else {
          const ms0 = value.charCodeAt(20) - 48;
          const ms1 = value.charCodeAt(21) - 48;
          const ms2 = value.charCodeAt(22) - 48;
          if ((ms0 | ms1 | ms2) < 0 || ms0 > 9 || ms1 > 9 || ms2 > 9) {
            validMs = false;
          } else {
            ms = ms0 * 100 + ms1 * 10 + ms2;
          }
        }
      }
      if (validMs) {
        const year = y0 * 1000 + y1 * 100 + y2 * 10 + y3;
        const month = m0 * 10 + m1;
        const day = d0 * 10 + d1;
        const hour = h0 * 10 + h1;
        const minute = min0 * 10 + min1;
        const second = s0 * 10 + s1;
        if (isValidCivilDay(year, month, day) && hour <= 23 && minute <= 59 && second <= 59) {
          return (
            daysFromCivil(year, month, day) * 86_400_000 +
            ((hour * 60 + minute) * 60 + second) * 1000 +
            ms
          );
        }
      }
    }
  }
  return Date.parse(value);
}

function timestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = parseIsoTimestampMs(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function parseJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

// ── Claude Code ──────────────────────────────────────────────────────────

// Gate needles are encoded once: a string needle is re-encoded to UTF-8 on
// every Buffer.includes call, and the gates run on every session-file line.
const CLAUDE_USAGE_NEEDLE = Buffer.from('"usage"');
const CLAUDE_ASSISTANT_NEEDLE = Buffer.from('"assistant"');
const CLAUDE_USER_TYPE_NEEDLE = Buffer.from('"type":"user"');
const CLAUDE_TOOL_USE_ID_NEEDLE = Buffer.from('"tool_use_id"');

/**
 * Byte-level gate run before decoding a line. Session files are mostly tool
 * output: only assistant lines carry usage, and only user lines without a tool
 * result can be a prompt.
 */
export function claudeLineMightMatter(line: Buffer): boolean {
  if (line.includes(CLAUDE_USAGE_NEEDLE) && line.includes(CLAUDE_ASSISTANT_NEEDLE)) return true;
  return line.includes(CLAUDE_USER_TYPE_NEEDLE) && !line.includes(CLAUDE_TOOL_USE_ID_NEEDLE);
}

/** A prompt the user typed: text content, not a tool result, meta line or subagent. */
function isClaudePrompt(parsed: Record<string, unknown>): boolean {
  if (parsed.isMeta === true || parsed.isSidechain === true || parsed.isCompactSummary === true) {
    return false;
  }
  const content = record(parsed.message)?.content;
  if (typeof content === "string") return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  // One pass: some text part and no tool_result part.
  let hasText = false;
  for (const part of content) {
    const type = record(part)?.type;
    if (type === "tool_result") return false;
    if (type === "text") hasText = true;
  }
  return hasText;
}

/** One Claude Code session line, or null when it carries no usage or prompt. */
export function parseClaudeTranscriptLine(line: string): TranscriptRecord | null {
  const parsed = record(parseJson(line));
  if (!parsed) return null;

  if (parsed.type === "user") {
    const uuid = text(parsed.uuid);
    if (!uuid || !isClaudePrompt(parsed)) return null;
    const timestampMs = timestamp(parsed.timestamp);
    if (timestampMs === null) return null;
    return {
      kind: "turn",
      provider: "claudeAgent",
      timestampMs,
      model: "",
      cwd: text(parsed.cwd),
      dedupeKey: `prompt:${uuid}`,
    };
  }

  if (parsed.type !== "assistant") return null;
  const message = record(parsed.message);
  const usage = record(message?.usage);
  if (!message || !usage) return null;
  const model = text(message.model);
  const failed = parsed.isApiErrorMessage === true;
  if (!model && !failed) return null;
  const timestampMs = timestamp(parsed.timestamp);
  if (timestampMs === null) return null;

  const messageId = text(message.id);
  const requestId = text(parsed.requestId);
  const uuid = text(parsed.uuid);
  const dedupeKey =
    messageId || requestId ? `${messageId}:${requestId}` : failed && uuid ? `error:${uuid}` : null;

  // `cache_creation_input_tokens` covers both lifetimes. When the split is
  // present, the 1-hour part is billed at its own rate.
  const cacheWrite = count(usage.cache_creation_input_tokens);
  const cacheWrite1h = Math.min(
    cacheWrite,
    count(record(usage.cache_creation)?.ephemeral_1h_input_tokens),
  );
  const cost = parsed.costUSD;
  return {
    kind: "usage",
    provider: "claudeAgent",
    timestampMs,
    model,
    cwd: text(parsed.cwd),
    tokens: {
      inputTokens: count(usage.input_tokens),
      cacheReadTokens: count(usage.cache_read_input_tokens),
      cacheWrite5mTokens: cacheWrite - cacheWrite1h,
      cacheWrite1hTokens: cacheWrite1h,
      outputTokens: count(usage.output_tokens),
    },
    reportedCostUsd: typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null,
    fast: usage.speed === "fast",
    failed,
    dedupeKey,
  };
}

// ── Codex ────────────────────────────────────────────────────────────────

/**
 * Running state for one Codex session file. Legacy snapshots inherit the
 * model and directory from turn_context. Newer requests can name their model.
 */
export interface CodexTranscriptState {
  model: string;
  cwd: string;
  lastUsageSignature: string | null;
  sessionId: string;
  // Identified requests supersede token_count snapshots for the same turn.
  ledgerTurn: boolean;
  turnId: string;
  sawSessionMeta: boolean;
  /** While true, leading usage events are copies of the parent's history. */
  suppressingForkCopies: boolean;
  forkCopyAnchorMs: number;
}

export function initialCodexTranscriptState(): CodexTranscriptState {
  return {
    model: "",
    cwd: "",
    lastUsageSignature: null,
    sessionId: "",
    ledgerTurn: false,
    turnId: "",
    sawSessionMeta: false,
    suppressingForkCopies: false,
    forkCopyAnchorMs: 0,
  };
}

/**
 * A forked or subagent session starts with its parent's history copied in one
 * burst, every line stamped with the fork instant. Its own first usage comes
 * after a real model turn, seconds later; one second splits the two.
 */
const FORK_COPY_MAX_GAP_MS = 1000;

const CODEX_TOKEN_USAGE_RECORD_NEEDLE = Buffer.from('"token_usage_record"');
const CODEX_TOKEN_COUNT_NEEDLE = Buffer.from('"token_count"');
const CODEX_TURN_CONTEXT_NEEDLE = Buffer.from('"turn_context"');
const CODEX_SESSION_META_NEEDLE = Buffer.from('"session_meta"');

export function codexLineMightMatter(line: Buffer): boolean {
  return (
    line.includes(CODEX_TOKEN_USAGE_RECORD_NEEDLE) ||
    line.includes(CODEX_TOKEN_COUNT_NEEDLE) ||
    line.includes(CODEX_TURN_CONTEXT_NEEDLE) ||
    line.includes(CODEX_SESSION_META_NEEDLE)
  );
}

function isForkedSessionMeta(payload: Record<string, unknown>): boolean {
  if (typeof payload.forked_from_id === "string") return true;
  if (typeof payload.parent_thread_id === "string") return true;
  const spawn = record(record(record(payload.source)?.subagent)?.thread_spawn);
  return typeof spawn?.parent_thread_id === "string";
}

/**
 * Read identified requests when available, falling back to legacy token_count
 * snapshots. Both formats can occur in the same file after a resume.
 */
export function parseCodexTranscriptLine(
  line: string,
  state: CodexTranscriptState,
): TranscriptRecord | null {
  const parsed = record(parseJson(line));
  const payload = record(parsed?.payload);
  if (!parsed || !payload) return null;

  if (parsed.type === "session_meta") {
    // A fork repeats its ancestors' metas after its own; only the first one
    // describes this file.
    if (state.sawSessionMeta) return null;
    state.sawSessionMeta = true;
    state.sessionId = text(payload.id) || text(payload.session_id);
    if (!state.cwd) state.cwd = text(payload.cwd);
    if (isForkedSessionMeta(payload)) {
      const timestampMs = timestamp(parsed.timestamp);
      if (timestampMs !== null) {
        state.suppressingForkCopies = true;
        state.forkCopyAnchorMs = timestampMs;
      }
    }
    return null;
  }

  const isContext = parsed.type === "turn_context";
  const isRequest = parsed.type === "token_usage_record";
  if (!isContext && !isRequest && payload.type !== "token_count") return null;
  const timestampMs = timestamp(parsed.timestamp);
  if (timestampMs === null) return null;
  if (isContext) {
    if (typeof payload.model === "string") state.model = payload.model;
    if (typeof payload.cwd === "string" && payload.cwd) state.cwd = payload.cwd;
  }
  const isForkCopy =
    state.suppressingForkCopies && timestampMs - state.forkCopyAnchorMs < FORK_COPY_MAX_GAP_MS;
  state.suppressingForkCopies = isForkCopy;
  if (isForkCopy) {
    state.forkCopyAnchorMs = timestampMs;
    // Copied snapshots still establish the baseline for later re-emissions.
    if (isContext || isRequest) return null;
  }

  if (isContext) {
    const turnId = text(payload.turn_id);
    if (!turnId || state.turnId !== turnId) state.ledgerTurn = false;
    state.turnId = turnId;
    if (!turnId) return null;
    return {
      kind: "turn",
      provider: "codex",
      timestampMs,
      model: state.model,
      cwd: state.cwd,
      dedupeKey: `turn:${turnId}`,
    };
  }

  const info = record(payload.info);
  const last = record(isRequest ? payload.usage : info?.last_token_usage);
  const responseId = text(payload.response_id);
  const model = (isRequest && text(payload.model)) || state.model;
  if (!last || (!model && !isForkCopy) || (isRequest && !responseId)) return null;
  const input = count(last.input_tokens);
  const cacheRead = count(last.cached_input_tokens);
  const cacheWrite = count(last.cache_write_input_tokens);
  const output = count(last.output_tokens);
  if (
    input + output === 0 ||
    cacheRead + cacheWrite > input ||
    (last.total_tokens !== undefined && last.total_tokens !== input + output)
  )
    return null;

  // Equal-sized requests can be distinct. A repeated cumulative snapshot,
  // however, has no new usage even when a different model is now selected.
  const cumulative = record(info?.total_token_usage);
  // `count` yields non-negative integers, so the template matches
  // JSON.stringify([input, cacheRead, cacheWrite, output]) without the array.
  const signature =
    cumulative && typeof cumulative.total_tokens === "number"
      ? String(cumulative.total_tokens)
      : `[${input},${cacheRead},${cacheWrite},${output}]`;
  if (!isRequest) {
    const replay = state.lastUsageSignature === signature;
    state.lastUsageSignature = signature;
    if (isForkCopy || state.ledgerTurn || replay) return null;
  } else {
    state.ledgerTurn = true;
  }
  const tokens: TranscriptTokenCounts = {
    // Codex's input count includes the cached part.
    inputTokens: input - cacheRead - cacheWrite,
    cacheReadTokens: cacheRead,
    cacheWrite5mTokens: cacheWrite,
    cacheWrite1hTokens: 0,
    outputTokens: output,
  };

  const turnId = text(payload.turn_id) || state.turnId;
  return {
    kind: "usage",
    provider: "codex",
    ...(turnId ? { codexTurnId: turnId } : {}),
    timestampMs,
    model,
    cwd: state.cwd,
    tokens,
    reportedCostUsd: null,
    fast: false,
    failed: false,
    dedupeKey: isRequest
      ? JSON.stringify(["codex", text(payload.session_id) || state.sessionId, responseId])
      : null,
  };
}
