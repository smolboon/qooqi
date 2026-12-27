export interface TranscriptTokenCounts {
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWrite5mTokens: number;
  readonly cacheWrite1hTokens: number;
  readonly outputTokens: number;
}

export type TranscriptProvider = "claudeAgent" | "codex" | "antigravity";

export type TranscriptRecord =
  | {
      readonly kind: "usage";
      readonly provider: TranscriptProvider;
      readonly codexTurnId?: string;
      readonly timestampMs: number;
      readonly model: string;
      readonly priceModel?: string;
      readonly cwd: string;
      readonly tokens: TranscriptTokenCounts;
      readonly reportedCostUsd: number | null;
      readonly fast: boolean;
      readonly failed: boolean;
      /** Claude repeats a response's usage on every content block and resumed sessions copy earlier responses; one key is one response. */
      readonly dedupeKey: string | null;
    }
  | {
      readonly kind: "turn";
      readonly provider: TranscriptProvider;
      readonly timestampMs: number;
      readonly model: string;
      readonly cwd: string;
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

function timestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function parseJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

// Pre-encoded once: string needles re-encode to UTF-8 on every Buffer.includes call.
const CLAUDE_USAGE_NEEDLE = Buffer.from('"usage"');
const CLAUDE_ASSISTANT_NEEDLE = Buffer.from('"assistant"');
const CLAUDE_USER_TYPE_NEEDLE = Buffer.from('"type":"user"');
const CLAUDE_TOOL_USE_ID_NEEDLE = Buffer.from('"tool_use_id"');
export function claudeLineMightMatter(line: Buffer): boolean {
  if (line.includes(CLAUDE_USAGE_NEEDLE) && line.includes(CLAUDE_ASSISTANT_NEEDLE)) return true;
  return line.includes(CLAUDE_USER_TYPE_NEEDLE) && !line.includes(CLAUDE_TOOL_USE_ID_NEEDLE);
}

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

export interface CodexTranscriptState {
  model: string;
  cwd: string;
  lastUsageSignature: string | null;
  sessionId: string;
  ledgerTurn: boolean;
  turnId: string;
  sawSessionMeta: boolean;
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

/** A fork copies its parent's history in one burst stamped with the fork instant; its own first usage comes seconds later. */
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

export function parseCodexTranscriptLine(
  line: string,
  state: CodexTranscriptState,
): TranscriptRecord | null {
  const parsed = record(parseJson(line));
  const payload = record(parsed?.payload);
  if (!parsed || !payload) return null;

  if (parsed.type === "session_meta") {
    // A fork repeats its ancestors' session metas after its own; only the first describes this file.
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
