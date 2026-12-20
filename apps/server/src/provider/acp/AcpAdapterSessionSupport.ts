// FILE: AcpAdapterSessionSupport.ts
// Purpose: Shares ACP adapter bookkeeping that is independent of a provider's transport details.
// Layer: Provider ACP adapter support
// Exports: provider-independent ACP session bookkeeping and turn-local item scoping helpers.

import * as nodePath from "node:path";
import { isObject } from "effect/Predicate";

import type {
  ProviderApprovalDecision,
  ProviderKind,
  ThreadId,
  ProviderInteractionMode,
  ProviderSession,
  ProviderUserInputAnswers,
  RuntimeMode,
  TurnId,
} from "@qooqi/contracts";
import { Deferred, Effect, Scope } from "effect";
import type * as Acp from "@agentclientprotocol/sdk";

import { ProviderAdapterSessionNotFoundError } from "../Errors.ts";
import { makeKeyedLock } from "../keyedLock.ts";
import type { AcpSessionMode, AcpSessionModeState, AcpToolCallState } from "./AcpRuntimeModel.ts";
import { forkAcpTurnIdleWatchdog } from "./AcpTurnIdleWatchdog.ts";

export interface AcpSessionModeAliases {
  readonly plan: ReadonlyArray<string>;
  readonly implement: ReadonlyArray<string>;
  readonly approval: ReadonlyArray<string>;
}

function normalizeAcpModeSearchText(mode: AcpSessionMode): string {
  return [mode.id, mode.name, mode.description]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .join(" ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function findAcpModeByAliases(
  modes: ReadonlyArray<AcpSessionMode>,
  aliases: ReadonlyArray<string>,
): AcpSessionMode | undefined {
  const normalizedAliases = aliases.map((alias) => alias.toLowerCase());
  for (const alias of normalizedAliases) {
    const exact = modes.find((mode) => {
      const id = mode.id.toLowerCase();
      const name = mode.name.toLowerCase();
      return id === alias || name === alias;
    });
    if (exact) {
      return exact;
    }
  }
  for (const alias of normalizedAliases) {
    const partial = modes.find((mode) => normalizeAcpModeSearchText(mode).includes(alias));
    if (partial) {
      return partial;
    }
  }
  return undefined;
}

function isAcpPlanMode(mode: AcpSessionMode, planAliases: ReadonlyArray<string>): boolean {
  return findAcpModeByAliases([mode], planAliases) !== undefined;
}

/** Omitted turn modes are normal execution turns, never inherited Plan turns. */
export function resolveAcpTurnInteractionMode(
  interactionMode: ProviderInteractionMode | undefined,
): ProviderInteractionMode {
  return interactionMode ?? "default";
}

export function resolveRequestedAcpSessionModeId(input: {
  readonly interactionMode: ProviderInteractionMode | undefined;
  readonly runtimeMode: RuntimeMode;
  readonly modeState: AcpSessionModeState | undefined;
  readonly aliases: AcpSessionModeAliases;
}): string | undefined {
  const modeState = input.modeState;
  if (!modeState) {
    return undefined;
  }

  if (input.interactionMode === "plan") {
    return findAcpModeByAliases(modeState.availableModes, input.aliases.plan)?.id;
  }

  if (input.runtimeMode === "approval-required") {
    return (
      findAcpModeByAliases(modeState.availableModes, input.aliases.approval)?.id ??
      findAcpModeByAliases(modeState.availableModes, input.aliases.implement)?.id ??
      modeState.availableModes.find((mode) => !isAcpPlanMode(mode, input.aliases.plan))?.id ??
      modeState.currentModeId
    );
  }

  return (
    findAcpModeByAliases(modeState.availableModes, input.aliases.implement)?.id ??
    findAcpModeByAliases(modeState.availableModes, input.aliases.approval)?.id ??
    modeState.availableModes.find((mode) => !isAcpPlanMode(mode, input.aliases.plan))?.id ??
    modeState.currentModeId
  );
}

export function makeAcpSessionLookup<Session extends { readonly stopped: boolean }>(
  provider: ProviderKind,
  sessions: ReadonlyMap<ThreadId, Session>,
) {
  return (threadId: ThreadId): Effect.Effect<Session, ProviderAdapterSessionNotFoundError> => {
    const session = sessions.get(threadId);
    return session && !session.stopped
      ? Effect.succeed(session)
      : Effect.fail(new ProviderAdapterSessionNotFoundError({ provider, threadId }));
  };
}

export interface AcpThreadLock {
  <A, E, R>(threadId: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
}

export const ACP_MAX_TURN_TOOL_CALL_IDS = 2_048;
export const ACP_MAX_NESTED_TASK_LIFECYCLE_ENTRIES = 512;

export function setBoundedAcpMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxSize: number,
): void {
  if (!map.has(key) && map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
    }
  }
  map.set(key, value);
}

export function hasActiveAcpNestedTask(
  tasks: ReadonlyMap<string, "active" | "completed">,
): boolean {
  for (const state of tasks.values()) {
    if (state === "active") {
      return true;
    }
  }
  return false;
}

const JSON_PREVIEW_MAX_DEPTH = 32;

function serializeBoundedJsonStringPrefix(value: string, remainingChars: number): string {
  if (remainingChars <= 0) {
    return "";
  }
  if (value.length <= remainingChars) {
    return JSON.stringify(value);
  }
  let sliceEnd = remainingChars;
  // Never split a UTF-16 surrogate pair at the slice boundary.
  const lastCode = value.charCodeAt(sliceEnd - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff && sliceEnd < value.length) {
    sliceEnd += 1;
  }
  return JSON.stringify(value.slice(0, sliceEnd));
}

/**
 * Produces a JSON preview capped at `maxChars` without stringifying megabyte
 * payloads only to discard their tail.
 */
export function formatAcpJsonPreview(value: unknown, maxChars = 2_000): string {
  const limit = Math.max(0, maxChars);
  if (limit === 0) {
    return "";
  }
  const chunks: string[] = [];
  let length = 0;
  const active = new Set<object>();

  const push = (chunk: string): boolean => {
    if (length >= limit) {
      return false;
    }
    const remaining = limit - length;
    if (chunk.length >= remaining) {
      chunks.push(chunk.slice(0, remaining));
      length = limit;
      return false;
    }
    chunks.push(chunk);
    length += chunk.length;
    return true;
  };

  const writeValue = (current: unknown, depth: number): boolean => {
    if (length >= limit) {
      return false;
    }
    if (current === null) {
      return push("null");
    }
    const kind = typeof current;
    if (kind === "string") {
      return push(serializeBoundedJsonStringPrefix(current as string, limit - length));
    }
    if (kind === "number") {
      return push(Number.isFinite(current as number) ? String(current) : "null");
    }
    if (kind === "boolean") {
      return push(current ? "true" : "false");
    }
    if (kind !== "object") {
      return true;
    }
    const obj = current as object;
    if (depth >= JSON_PREVIEW_MAX_DEPTH) {
      return push('"[Truncated]"');
    }
    if (active.has(obj)) {
      return push('"[Circular]"');
    }
    const withToJson = current as { readonly toJSON?: unknown };
    if (typeof withToJson.toJSON === "function") {
      active.add(obj);
      try {
        return writeValue((withToJson.toJSON as () => unknown).call(current), depth + 1);
      } finally {
        active.delete(obj);
      }
    }
    active.add(obj);
    try {
      if (Array.isArray(current)) {
        if (!push("[")) {
          return false;
        }
        for (let index = 0; index < current.length; index += 1) {
          if (index > 0 && !push(",")) {
            return false;
          }
          const entry = current[index];
          if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") {
            if (!push("null")) {
              return false;
            }
          } else if (!writeValue(entry, depth + 1)) {
            return false;
          }
        }
        return push("]");
      }
      if (!push("{")) {
        return false;
      }
      const record = current as Record<string, unknown>;
      let wroteField = false;
      for (const key in record) {
        if (!Object.prototype.hasOwnProperty.call(record, key)) {
          continue;
        }
        const entry = record[key];
        if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") {
          continue;
        }
        if (wroteField && !push(",")) {
          return false;
        }
        wroteField = true;
        if (!push(serializeBoundedJsonStringPrefix(key, limit - length))) {
          return false;
        }
        if (!push(":")) {
          return false;
        }
        if (!writeValue(entry, depth + 1)) {
          return false;
        }
      }
      return push("}");
    } finally {
      active.delete(obj);
    }
  };

  if (value === undefined || typeof value === "function" || typeof value === "symbol") {
    return "";
  }
  writeValue(value, 0);
  return chunks.join("");
}

// Serializes lifecycle mutations per thread without retaining locks for closed threads.
export function makeAcpThreadLock(): Effect.Effect<AcpThreadLock> {
  return Effect.sync(() => {
    const lock = makeKeyedLock<string>();
    return (<A, E, R>(threadId: string, effect: Effect.Effect<A, E, R>) =>
      lock.withLock(threadId, effect)) satisfies AcpThreadLock;
  });
}

// Resolves outstanding permission requests before an ACP child is closed.
export function settleAcpPendingApprovalsAsCancelled(
  pendingApprovals: ReadonlyMap<
    unknown,
    { readonly decision: Deferred.Deferred<ProviderApprovalDecision> }
  >,
): Effect.Effect<void> {
  if (pendingApprovals.size === 0) {
    return Effect.void;
  }
  return Effect.forEach(
    Array.from(pendingApprovals.values()),
    (pending) => Deferred.succeed(pending.decision, "cancel").pipe(Effect.ignore),
    { discard: true },
  );
}

// Resolves outstanding elicitation requests so shutdown cannot strand their handlers.
export function settleAcpPendingUserInputsAsEmptyAnswers(
  pendingUserInputs: ReadonlyMap<
    unknown,
    { readonly answers: Deferred.Deferred<ProviderUserInputAnswers> }
  >,
): Effect.Effect<void> {
  if (pendingUserInputs.size === 0) {
    return Effect.void;
  }
  return Effect.forEach(
    Array.from(pendingUserInputs.values()),
    (pending) => Deferred.succeed(pending.answers, {}).pipe(Effect.ignore),
    { discard: true },
  );
}

// Accepts only finite, non-negative USD totals from ACP cost notifications.
export function readAcpUsdCost(cost: Acp.Cost | null | undefined): number | undefined {
  if (!cost || cost.currency.toUpperCase() !== "USD" || !Number.isFinite(cost.amount)) {
    return undefined;
  }
  return cost.amount >= 0 ? cost.amount : undefined;
}

export function recordAcpSessionCost(
  context: { latestSessionCostUsd: number | undefined },
  cost: Acp.Cost | null | undefined,
): void {
  const sessionCostUsd = readAcpUsdCost(cost);
  if (sessionCostUsd !== undefined) {
    context.latestSessionCostUsd = sessionCostUsd;
  }
}

export function finalizeAcpActiveTurnCost(context: { latestSessionCostUsd: number | undefined }): {
  readonly cumulativeCostUsd?: number;
} {
  return context.latestSessionCostUsd !== undefined
    ? { cumulativeCostUsd: context.latestSessionCostUsd }
    : {};
}

// Holds the active-turn window open until session/update events that were
// already enqueued when the prompt response resolved have been fully handled
// by the adapter's notification consumer, so they settle with their turn
// attribution (and recorded failed-tool detail) intact. Snapshotting the
// runtime's enqueued count and waiting for the adapter's processed count to
// catch up is immune to stream chunk buffering and in-flight handlers, unlike
// a queue-size probe. Returns immediately when the consumer kept up; bounded
// so a chatty stream cannot stall settlement past the cap.
export function waitForAcpQueuedTurnEventsDrained(input: {
  readonly sessionUpdatesEnqueuedCount: Effect.Effect<number>;
  readonly sessionUpdatesProcessed: () => number;
  readonly maxWaitMs: number;
  readonly pollMs: number;
}): Effect.Effect<void> {
  return Effect.gen(function* () {
    const target = yield* input.sessionUpdatesEnqueuedCount;
    const startedAt = Date.now();
    while (input.sessionUpdatesProcessed() < target && Date.now() - startedAt < input.maxWaitMs) {
      yield* Effect.sleep(input.pollMs);
    }
  });
}

export function forkAcpAdapterTurnIdleWatchdog(input: {
  readonly context: {
    readonly scope: Scope.Closeable;
    readonly pendingApprovals: { readonly size: number };
    readonly pendingUserInputs: { readonly size: number };
    activeTurnId: TurnId | undefined;
    lastTurnActivityAt: number | undefined;
    stopped: boolean;
  };
  readonly turnId: TurnId;
  readonly idleTimeoutMs: number;
  readonly currentIdleTimeoutMs?: () => number;
  readonly checkIntervalMs: number;
  readonly onIdleTimeout: (idleMs: number) => Effect.Effect<void>;
}) {
  const { context } = input;
  return forkAcpTurnIdleWatchdog({
    idleTimeoutMs: input.idleTimeoutMs,
    ...(input.currentIdleTimeoutMs ? { currentIdleTimeoutMs: input.currentIdleTimeoutMs } : {}),
    checkIntervalMs: input.checkIntervalMs,
    scope: context.scope,
    isTurnActive: () => context.activeTurnId === input.turnId && !context.stopped,
    isAwaitingHuman: () => context.pendingApprovals.size > 0 || context.pendingUserInputs.size > 0,
    lastActivityAt: () => context.lastTurnActivityAt ?? Date.now(),
    touchActivity: () => {
      context.lastTurnActivityAt = Date.now();
    },
    onIdleTimeout: input.onIdleTimeout,
  });
}

export function withAcpPlanModePrompt(input: {
  readonly text: string;
  readonly interactionMode?: ProviderInteractionMode;
  readonly promptPrefix: string;
}): string {
  if (input.interactionMode !== "plan") {
    return input.text;
  }

  const text = input.text.trim();
  return text.length > 0 ? `${input.promptPrefix}\n\nUser request:\n${text}` : input.promptPrefix;
}

export function resolveAcpSessionCwd(
  inputCwd: string | undefined,
  server: { readonly cwd: string; readonly homeDir: string },
  sessionCwd?: string,
): string | undefined {
  const cwd = inputCwd?.trim() || sessionCwd?.trim() || server.cwd.trim() || server.homeDir.trim();
  return cwd ? nodePath.resolve(cwd) : undefined;
}

export function readAcpResumeSessionId(cursor: unknown, version: number): string | undefined {
  if (!isObject(cursor) || cursor.schemaVersion !== version) return undefined;
  return typeof cursor.sessionId === "string" ? cursor.sessionId.trim() || undefined : undefined;
}

export function setAcpDiscoveryCacheEntry<T>(cache: Map<string, T>, key: string, value: T): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > 16) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

// A stale segment can close before any visible assistant text arrives.
export function isRenderableAcpAssistantDelta(input: {
  readonly streamKind?: string | undefined;
  readonly text: string;
}): boolean {
  return input.streamKind !== "reasoning_text" && input.text.trim().length > 0;
}

// Droid and OMP expose the parent Task but not its child session's progress.
export function isAcpNestedTaskToolCall(toolCall: AcpToolCallState): boolean {
  if (toolCall.title?.trim().toLowerCase() === "task") return true;
  const rawInput = toolCall.data.rawInput;
  return (
    typeof rawInput === "object" &&
    rawInput !== null &&
    "subagent_type" in rawInput &&
    typeof rawInput.subagent_type === "string"
  );
}

export function shouldIgnoreAcpInterrupt(
  requested: TurnId | undefined,
  active: TurnId | undefined,
): boolean {
  // A turn-specific stop is stale during startup, before a new id is known.
  return requested !== undefined && requested !== active;
}

export function clearAcpActiveTurn<PromptFiber, InteractionMode>(
  context: {
    activeTurnId: TurnId | undefined;
    activeTurnHadAssistantContent: boolean;
    activeAssistantItemsWithContent: { clear(): void };
    activeTurnFailedToolDetail: string | undefined;
    activePromptFiber: PromptFiber | undefined;
    activeInteractionMode: InteractionMode | undefined;
    session: ProviderSession;
  },
  turnId: TurnId,
): boolean {
  if (context.activeTurnId !== turnId) {
    return false;
  }

  context.activeTurnId = undefined;
  context.activeTurnHadAssistantContent = false;
  context.activeAssistantItemsWithContent.clear();
  context.activeTurnFailedToolDetail = undefined;
  context.activePromptFiber = undefined;
  context.activeInteractionMode = undefined;
  const { activeTurnId: _activeTurnId, ...session } = context.session;
  context.session = session;
  return true;
}

export function scopeAcpRuntimeItemIdForTurn(
  provider: string,
  turnId: TurnId,
  itemId: string,
): string {
  return `${provider}:${turnId}:${itemId}`;
}

// Preserves the provider-native tool id while making the public runtime id turn-local.
export function scopeAcpToolCallStateForTurn(
  provider: string,
  turnId: TurnId,
  toolCall: AcpToolCallState,
): AcpToolCallState {
  return {
    ...toolCall,
    toolCallId: scopeAcpRuntimeItemIdForTurn(provider, turnId, toolCall.toolCallId),
    data: {
      ...toolCall.data,
      providerToolCallId: toolCall.toolCallId,
    },
  };
}

export function acceptAcpPlanUpdate(
  context: { activeTurnId: TurnId | undefined; lastPlanFingerprint: string | undefined },
  payload: unknown,
): boolean {
  const fingerprint = `${context.activeTurnId ?? "no-turn"}:${JSON.stringify(payload)}`;
  if (context.lastPlanFingerprint === fingerprint) return false;
  context.lastPlanFingerprint = fingerprint;
  return true;
}
