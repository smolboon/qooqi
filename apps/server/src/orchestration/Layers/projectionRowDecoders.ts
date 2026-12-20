// FILE: projectionRowDecoders.ts
// Purpose: Zero-allocation fast-path SQLite row decoders for hot projection snapshot queries.
// Layer: Server orchestration persistence query optimization
// Exports: tryDecodeProjectionThreadShellRowFast, tryDecodeProjectionThreadRowFast,
//          tryDecodeThreadLatestReplyRowFast, tryDecodeProjectionThreadActivityRowFast,
//          tryDecodeProjectionThreadMessageRowFast, tryDecodeProjectionThreadSessionRowFast,
//          tryDecodeProjectionLatestTurnRowFast, tryDecodeProjectionCheckpointRowFast,
//          decodeRowsWithSchemaFallback, decodeOptionRowWithSchemaFallback
// Depends on: @qooqi/contracts, effect, projectionThreadRow

import {
  THREAD_GOAL_MAX_CHARS,
  THREAD_NOTES_MAX_CHARS,
  type CheckpointRef,
  type EventId,
  type MessageDispatchOrigin,
  type MessageId,
  type OrchestrationCheckpointFile,
  type OrchestrationCheckpointStatus,
  type OrchestrationMessageRole,
  type OrchestrationMessageSource,
  type OrchestrationProposedPlanId,
  type OrchestrationSessionStatus,
  type OrchestrationThreadActivityTone,
  type ProjectId,
  type ProviderInstanceId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadCreationSource,
  type ThreadEnvironmentMode,
  type ThreadId,
  type TurnDispatchMode,
  type TurnId,
} from "@qooqi/contracts";
import { Effect, Exit, Option, Schema } from "effect";
import { projectionThreadJsonFields } from "../../persistence/projectionThreadRow.ts";

const RUNTIME_MODES = new Set<string>(["approval-required", "auto", "full-access"]);
const INTERACTION_MODES = new Set<string>(["default", "plan", "debug"]);
const ENV_MODES = new Set<string>(["local", "worktree"]);
const CREATION_SOURCES = new Set<string>([
  "qooqi_mcp",
  "external_mcp",
  "provider_native",
  "automation_run",
]);
const ACTIVITY_TONES = new Set<string>(["info", "tool", "approval", "error"]);
const MESSAGE_ROLES = new Set<string>(["user", "assistant", "system"]);
const MESSAGE_SOURCES = new Set<string>([
  "native",
  "async-user-input",
  "handoff-import",
  "fork-import",
]);
const DISPATCH_MODES = new Set<string>(["queue", "steer"]);
const DISPATCH_ORIGINS = new Set<string>(["user", "automation", "agent"]);
const SESSION_STATUSES = new Set<string>([
  "idle",
  "starting",
  "running",
  "ready",
  "interrupted",
  "stopped",
  "error",
]);
const CHECKPOINT_STATUSES = new Set<string>(["ready", "missing", "error"]);

const decodeUsageLimitRecoveryJson = Schema.decodeUnknownOption(
  projectionThreadJsonFields.usageLimitRecovery,
);
const decodeUsageLimitRecoverySourceJson = Schema.decodeUnknownOption(
  projectionThreadJsonFields.usageLimitRecoverySource,
);
const decodeThreadHandoffJson = Schema.decodeUnknownOption(projectionThreadJsonFields.handoff);
const decodePendingClaudeCacheReviewJson = Schema.decodeUnknownOption(
  projectionThreadJsonFields.claudeCacheReview,
);
const decodeLastKnownPrJson = Schema.decodeUnknownOption(projectionThreadJsonFields.lastKnownPr);
const decodePullRequestsJson = Schema.decodeUnknownOption(projectionThreadJsonFields.pullRequests);
const decodeSidechatContextJson = Schema.decodeUnknownOption(
  projectionThreadJsonFields.sidechatContext,
);
const decodePinnedMessagesJson = Schema.decodeUnknownOption(
  projectionThreadJsonFields.pinnedMessages,
);
const decodeGoalAchievementsJson = Schema.decodeUnknownOption(
  projectionThreadJsonFields.goalAchievements,
);

// Sentinel distinct from `null` so nullable fields can return `null` without ambiguity.
export const FAST_DECODE_FALLBACK = Symbol("FAST_DECODE_FALLBACK");
type FastResult<T> = T | typeof FAST_DECODE_FALLBACK;

function asTrimmedNonEmpty(value: unknown): FastResult<string> {
  if (typeof value !== "string") return FAST_DECODE_FALLBACK;
  const len = value.length;
  if (len === 0) return FAST_DECODE_FALLBACK;
  const first = value.charCodeAt(0);
  const last = value.charCodeAt(len - 1);
  if (first > 32 && first < 127 && last > 32 && last < 127) {
    return value;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : FAST_DECODE_FALLBACK;
}

function asNullableTrimmedNonEmpty(value: unknown): FastResult<string | null> {
  if (value === null || value === undefined) return null;
  return asTrimmedNonEmpty(value);
}

function asNullableIsoDateTime(value: unknown): FastResult<string | null> {
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? value : FAST_DECODE_FALLBACK;
}

function asNonNegativeInt(value: unknown): FastResult<number> {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : FAST_DECODE_FALLBACK;
}

function asNullableNonNegativeInt(value: unknown): FastResult<number | null> {
  if (value === null || value === undefined) return null;
  return asNonNegativeInt(value);
}

function asFiniteNumber(value: unknown): FastResult<number> {
  return typeof value === "number" && !Number.isNaN(value) ? value : FAST_DECODE_FALLBACK;
}

function asNullableJson<T>(
  value: unknown,
  decode: (input: unknown) => Option.Option<T>,
): FastResult<T | null> {
  if (value === null || value === undefined) return null;
  const decoded = decode(value);
  return Option.isSome(decoded) ? decoded.value : FAST_DECODE_FALLBACK;
}

// ─── Thread row fast decoders ─────────────────────────────────

// Decodes the shared shell columns of a projection_threads row without invoking
// Effect Schema's AST interpreter on the ~40 mostly-null scalar columns. Returns
// FAST_DECODE_FALLBACK on any anomaly so the caller delegates to the full Schema.
export function tryDecodeProjectionThreadShellRowFast(
  raw: unknown,
): FastResult<Record<string, unknown>> {
  if (raw === null || typeof raw !== "object") return FAST_DECODE_FALLBACK;
  const row = raw as Record<string, unknown>;

  const threadId = asTrimmedNonEmpty(row.threadId);
  const projectId = asTrimmedNonEmpty(row.projectId);
  const title = asTrimmedNonEmpty(row.title);
  if (
    threadId === FAST_DECODE_FALLBACK ||
    projectId === FAST_DECODE_FALLBACK ||
    title === FAST_DECODE_FALLBACK
  ) {
    return FAST_DECODE_FALLBACK;
  }

  const modelSelection = row.modelSelection;
  if (typeof modelSelection !== "string") return FAST_DECODE_FALLBACK;

  const runtimeMode = row.runtimeMode;
  const interactionMode = row.interactionMode;
  const envMode = row.envMode;
  if (
    typeof runtimeMode !== "string" ||
    !RUNTIME_MODES.has(runtimeMode) ||
    typeof interactionMode !== "string" ||
    !INTERACTION_MODES.has(interactionMode) ||
    typeof envMode !== "string" ||
    !ENV_MODES.has(envMode)
  ) {
    return FAST_DECODE_FALLBACK;
  }

  const branch = asNullableTrimmedNonEmpty(row.branch);
  const worktreePath = asNullableTrimmedNonEmpty(row.worktreePath);
  const workingDirectory = asNullableTrimmedNonEmpty(row.workingDirectory);
  const associatedWorktreePath = asNullableTrimmedNonEmpty(row.associatedWorktreePath);
  const associatedWorktreeBranch = asNullableTrimmedNonEmpty(row.associatedWorktreeBranch);
  const associatedWorktreeRef = asNullableTrimmedNonEmpty(row.associatedWorktreeRef);
  const createBranchFlowCompleted = asFiniteNumber(row.createBranchFlowCompleted);
  const isPinned = asFiniteNumber(row.isPinned);
  const isProjectImport = asFiniteNumber(row.isProjectImport);
  if (
    branch === FAST_DECODE_FALLBACK ||
    worktreePath === FAST_DECODE_FALLBACK ||
    workingDirectory === FAST_DECODE_FALLBACK ||
    associatedWorktreePath === FAST_DECODE_FALLBACK ||
    associatedWorktreeBranch === FAST_DECODE_FALLBACK ||
    associatedWorktreeRef === FAST_DECODE_FALLBACK ||
    createBranchFlowCompleted === FAST_DECODE_FALLBACK ||
    isPinned === FAST_DECODE_FALLBACK ||
    isProjectImport === FAST_DECODE_FALLBACK
  ) {
    return FAST_DECODE_FALLBACK;
  }

  const parentThreadId = asNullableTrimmedNonEmpty(row.parentThreadId);
  const rawCreationSource = row.creationSource;
  const creationSource =
    rawCreationSource === null || rawCreationSource === undefined
      ? null
      : typeof rawCreationSource === "string" && CREATION_SOURCES.has(rawCreationSource)
        ? (rawCreationSource as ThreadCreationSource)
        : FAST_DECODE_FALLBACK;
  const sourceThreadId = asNullableTrimmedNonEmpty(row.sourceThreadId);
  const sourceTurnId = asNullableTrimmedNonEmpty(row.sourceTurnId);
  const gatewayOperationId = asNullableTrimmedNonEmpty(row.gatewayOperationId);
  const gatewayOperationIndex = asNullableNonNegativeInt(row.gatewayOperationIndex);
  const subagentAgentId = asNullableTrimmedNonEmpty(row.subagentAgentId);
  const subagentNickname = asNullableTrimmedNonEmpty(row.subagentNickname);
  const subagentRole = asNullableTrimmedNonEmpty(row.subagentRole);
  const forkSourceThreadId = asNullableTrimmedNonEmpty(row.forkSourceThreadId);
  const forkSourceMessageId = asNullableTrimmedNonEmpty(row.forkSourceMessageId);
  const sidechatSourceThreadId = asNullableTrimmedNonEmpty(row.sidechatSourceThreadId);
  if (
    parentThreadId === FAST_DECODE_FALLBACK ||
    creationSource === FAST_DECODE_FALLBACK ||
    sourceThreadId === FAST_DECODE_FALLBACK ||
    sourceTurnId === FAST_DECODE_FALLBACK ||
    gatewayOperationId === FAST_DECODE_FALLBACK ||
    gatewayOperationIndex === FAST_DECODE_FALLBACK ||
    subagentAgentId === FAST_DECODE_FALLBACK ||
    subagentNickname === FAST_DECODE_FALLBACK ||
    subagentRole === FAST_DECODE_FALLBACK ||
    forkSourceThreadId === FAST_DECODE_FALLBACK ||
    forkSourceMessageId === FAST_DECODE_FALLBACK ||
    sidechatSourceThreadId === FAST_DECODE_FALLBACK
  ) {
    return FAST_DECODE_FALLBACK;
  }

  const latestTurnId = asNullableTrimmedNonEmpty(row.latestTurnId);
  const rawGoal = row.goal;
  const goal =
    rawGoal === null
      ? null
      : typeof rawGoal === "string" && rawGoal.length <= THREAD_GOAL_MAX_CHARS
        ? rawGoal
        : FAST_DECODE_FALLBACK;
  const goalStartedAt = asNullableIsoDateTime(row.goalStartedAt);
  const goalPausedAt = asNullableIsoDateTime(row.goalPausedAt);
  const sidechatLastActivityAt = asNullableIsoDateTime(row.sidechatLastActivityAt);
  const sidechatExpiredAt = asNullableIsoDateTime(row.sidechatExpiredAt);
  const latestUserMessageAt = asNullableIsoDateTime(row.latestUserMessageAt);
  const latestHumanMessageAt = asNullableIsoDateTime(row.latestHumanMessageAt);
  const pendingApprovalCount = asNonNegativeInt(row.pendingApprovalCount);
  const pendingUserInputCount = asNonNegativeInt(row.pendingUserInputCount);
  const hasActionableProposedPlan = asNonNegativeInt(row.hasActionableProposedPlan);
  const createdAt = row.createdAt;
  const updatedAt = row.updatedAt;
  const archivedAt = asNullableIsoDateTime(row.archivedAt);
  const settledAt = asNullableIsoDateTime(row.settledAt);
  const usageLimitRecoveryCancelledAt = asNullableIsoDateTime(row.usageLimitRecoveryCancelledAt);
  const usageLimitRecoveryCancelledTurnId = asNullableTrimmedNonEmpty(
    row.usageLimitRecoveryCancelledTurnId,
  );
  const usageLimitRecoveryLastResetAt = asNullableIsoDateTime(row.usageLimitRecoveryLastResetAt);
  const snoozedUntil = asNullableIsoDateTime(row.snoozedUntil);
  const snoozeReminderAt = asNullableIsoDateTime(row.snoozeReminderAt);
  const deletedAt = asNullableIsoDateTime(row.deletedAt);
  if (
    latestTurnId === FAST_DECODE_FALLBACK ||
    goal === FAST_DECODE_FALLBACK ||
    goalStartedAt === FAST_DECODE_FALLBACK ||
    goalPausedAt === FAST_DECODE_FALLBACK ||
    sidechatLastActivityAt === FAST_DECODE_FALLBACK ||
    sidechatExpiredAt === FAST_DECODE_FALLBACK ||
    latestUserMessageAt === FAST_DECODE_FALLBACK ||
    latestHumanMessageAt === FAST_DECODE_FALLBACK ||
    pendingApprovalCount === FAST_DECODE_FALLBACK ||
    pendingUserInputCount === FAST_DECODE_FALLBACK ||
    hasActionableProposedPlan === FAST_DECODE_FALLBACK ||
    typeof createdAt !== "string" ||
    typeof updatedAt !== "string" ||
    archivedAt === FAST_DECODE_FALLBACK ||
    settledAt === FAST_DECODE_FALLBACK ||
    usageLimitRecoveryCancelledAt === FAST_DECODE_FALLBACK ||
    usageLimitRecoveryCancelledTurnId === FAST_DECODE_FALLBACK ||
    usageLimitRecoveryLastResetAt === FAST_DECODE_FALLBACK ||
    snoozedUntil === FAST_DECODE_FALLBACK ||
    snoozeReminderAt === FAST_DECODE_FALLBACK ||
    deletedAt === FAST_DECODE_FALLBACK
  ) {
    return FAST_DECODE_FALLBACK;
  }

  const sidechatContext = asNullableJson(row.sidechatContext, decodeSidechatContextJson);
  const lastKnownPr = asNullableJson(row.lastKnownPr, decodeLastKnownPrJson);
  const pullRequests =
    row.pullRequests === undefined
      ? undefined
      : row.pullRequests === "[]"
        ? []
        : asNullableJson(row.pullRequests, decodePullRequestsJson);
  const handoff = asNullableJson(row.handoff, decodeThreadHandoffJson);
  const claudeCacheReview = asNullableJson(
    row.claudeCacheReview,
    decodePendingClaudeCacheReviewJson,
  );
  const usageLimitRecovery = asNullableJson(row.usageLimitRecovery, decodeUsageLimitRecoveryJson);
  const usageLimitRecoverySource = asNullableJson(
    row.usageLimitRecoverySource,
    decodeUsageLimitRecoverySourceJson,
  );
  if (
    sidechatContext === FAST_DECODE_FALLBACK ||
    lastKnownPr === FAST_DECODE_FALLBACK ||
    pullRequests === FAST_DECODE_FALLBACK ||
    handoff === FAST_DECODE_FALLBACK ||
    claudeCacheReview === FAST_DECODE_FALLBACK ||
    usageLimitRecovery === FAST_DECODE_FALLBACK ||
    usageLimitRecoverySource === FAST_DECODE_FALLBACK
  ) {
    return FAST_DECODE_FALLBACK;
  }

  const decoded: Record<string, unknown> = {
    threadId: threadId as ThreadId,
    projectId: projectId as ProjectId,
    title,
    modelSelection,
    runtimeMode: runtimeMode as RuntimeMode,
    interactionMode: interactionMode as ProviderInteractionMode,
    envMode: envMode as ThreadEnvironmentMode,
    branch,
    worktreePath,
    workingDirectory,
    associatedWorktreePath,
    associatedWorktreeBranch,
    associatedWorktreeRef,
    createBranchFlowCompleted,
    isPinned,
    isProjectImport,
    parentThreadId: parentThreadId as ThreadId | null,
    creationSource,
    sourceThreadId: sourceThreadId as ThreadId | null,
    sourceTurnId: sourceTurnId as TurnId | null,
    gatewayOperationId,
    gatewayOperationIndex,
    subagentAgentId,
    subagentNickname,
    subagentRole,
    forkSourceThreadId: forkSourceThreadId as ThreadId | null,
    forkSourceMessageId: forkSourceMessageId as MessageId | null,
    sidechatSourceThreadId: sidechatSourceThreadId as ThreadId | null,
    sidechatContext,
    sidechatLastActivityAt,
    sidechatExpiredAt,
    lastKnownPr,
    latestTurnId: latestTurnId as TurnId | null,
    handoff,
    claudeCacheReview,
    goal,
    goalStartedAt,
    goalPausedAt,
    latestUserMessageAt,
    latestHumanMessageAt,
    pendingApprovalCount,
    pendingUserInputCount,
    hasActionableProposedPlan,
    createdAt,
    updatedAt,
    archivedAt,
    settledAt,
    usageLimitRecoverySource,
    usageLimitRecovery,
    usageLimitRecoveryCancelledAt,
    usageLimitRecoveryCancelledTurnId: usageLimitRecoveryCancelledTurnId as TurnId | null,
    usageLimitRecoveryLastResetAt,
    snoozedUntil,
    snoozeReminderAt,
    deletedAt,
  };
  if (pullRequests !== undefined) {
    decoded.pullRequests = pullRequests;
  }
  return decoded;
}

// Full thread row fast decoder: extends shell decoding with notes, pinnedMessages, and goalAchievements.
export function tryDecodeProjectionThreadRowFast(
  raw: unknown,
): FastResult<Record<string, unknown>> {
  const base = tryDecodeProjectionThreadShellRowFast(raw);
  if (base === FAST_DECODE_FALLBACK) return FAST_DECODE_FALLBACK;
  const row = raw as Record<string, unknown>;

  const rawNotes = row.notes;
  const notes =
    rawNotes === null
      ? null
      : typeof rawNotes === "string" && rawNotes.length <= THREAD_NOTES_MAX_CHARS
        ? rawNotes
        : FAST_DECODE_FALLBACK;
  const pinnedMessages = asNullableJson(row.pinnedMessages, decodePinnedMessagesJson);
  const goalAchievements = asNullableJson(row.goalAchievements, decodeGoalAchievementsJson);
  if (
    notes === FAST_DECODE_FALLBACK ||
    pinnedMessages === FAST_DECODE_FALLBACK ||
    goalAchievements === FAST_DECODE_FALLBACK
  ) {
    return FAST_DECODE_FALLBACK;
  }

  base.notes = notes;
  base.pinnedMessages = pinnedMessages;
  base.goalAchievements = goalAchievements;
  return base;
}

export function tryDecodeThreadLatestReplyRowFast(raw: unknown): FastResult<{
  readonly threadId: ThreadId;
  readonly text: string;
  readonly textTruncated: number;
  readonly encodedText: string | null;
  readonly encodedTextTruncated: number;
}> {
  if (raw === null || typeof raw !== "object") return FAST_DECODE_FALLBACK;
  const row = raw as Record<string, unknown>;
  const threadId = asTrimmedNonEmpty(row.threadId);
  const textTruncated = asFiniteNumber(row.textTruncated);
  const encodedTextTruncated = asFiniteNumber(row.encodedTextTruncated);
  if (
    threadId === FAST_DECODE_FALLBACK ||
    typeof row.text !== "string" ||
    textTruncated === FAST_DECODE_FALLBACK ||
    (row.encodedText !== null && typeof row.encodedText !== "string") ||
    encodedTextTruncated === FAST_DECODE_FALLBACK
  ) {
    return FAST_DECODE_FALLBACK;
  }
  return {
    threadId: threadId as ThreadId,
    text: row.text,
    textTruncated,
    encodedText: row.encodedText,
    encodedTextTruncated,
  };
}

function asStrictNullableTrimmedNonEmpty(value: unknown): FastResult<string | null> {
  if (value === null) return null;
  return asTrimmedNonEmpty(value);
}

function asStrictNullableIsoDateTime(value: unknown): FastResult<string | null> {
  if (value === null) return null;
  return typeof value === "string" ? value : FAST_DECODE_FALLBACK;
}

function asStrictNullableNonNegativeInt(value: unknown): FastResult<number | null> {
  if (value === null) return null;
  return asNonNegativeInt(value);
}

// ─── Activity row fast decoder ────────────────────────────────

export function tryDecodeProjectionThreadActivityRowFast(
  raw: unknown,
): FastResult<Record<string, unknown>> {
  if (raw === null || typeof raw !== "object") return FAST_DECODE_FALLBACK;
  const row = raw as Record<string, unknown>;

  const activityId = asTrimmedNonEmpty(row.activityId);
  const threadId = asTrimmedNonEmpty(row.threadId);
  const turnId = asStrictNullableTrimmedNonEmpty(row.turnId);
  const tone = row.tone;
  const kind = asTrimmedNonEmpty(row.kind);
  const summary = asTrimmedNonEmpty(row.summary);
  const rawPayload = row.payload;
  const sequence = asStrictNullableNonNegativeInt(row.sequence);
  const rawSequenceSource = row.sequenceSource;
  const createdAt = row.createdAt;

  if (
    activityId === FAST_DECODE_FALLBACK ||
    threadId === FAST_DECODE_FALLBACK ||
    turnId === FAST_DECODE_FALLBACK ||
    typeof tone !== "string" ||
    !ACTIVITY_TONES.has(tone) ||
    kind === FAST_DECODE_FALLBACK ||
    summary === FAST_DECODE_FALLBACK ||
    typeof rawPayload !== "string" ||
    sequence === FAST_DECODE_FALLBACK ||
    (rawSequenceSource !== undefined &&
      rawSequenceSource !== null &&
      rawSequenceSource !== "orchestration") ||
    typeof createdAt !== "string"
  ) {
    return FAST_DECODE_FALLBACK;
  }

  let payload: unknown;
  if (rawPayload === "{}") {
    payload = {};
  } else {
    try {
      payload = JSON.parse(rawPayload);
    } catch {
      return FAST_DECODE_FALLBACK;
    }
  }

  if (rawSequenceSource !== undefined) {
    return {
      activityId: activityId as EventId,
      threadId: threadId as ThreadId,
      turnId: turnId as TurnId | null,
      tone: tone as OrchestrationThreadActivityTone,
      kind,
      summary,
      payload,
      sequence,
      sequenceSource: rawSequenceSource,
      createdAt,
    };
  }
  return {
    activityId: activityId as EventId,
    threadId: threadId as ThreadId,
    turnId: turnId as TurnId | null,
    tone: tone as OrchestrationThreadActivityTone,
    kind,
    summary,
    payload,
    sequence,
    createdAt,
  };
}

// ─── Message row fast decoder ─────────────────────────────────

export function tryDecodeProjectionThreadMessageRowFast(
  raw: unknown,
): FastResult<Record<string, unknown>> {
  if (raw === null || typeof raw !== "object") return FAST_DECODE_FALLBACK;
  const row = raw as Record<string, unknown>;

  const messageId = asTrimmedNonEmpty(row.messageId);
  const threadId = asTrimmedNonEmpty(row.threadId);
  const turnId = asStrictNullableTrimmedNonEmpty(row.turnId);
  const role = row.role;
  const text = row.text;
  const isStreaming = asFiniteNumber(row.isStreaming);
  const source = row.source;
  const sequence = asStrictNullableNonNegativeInt(row.sequence);
  const createdAt = row.createdAt;
  const updatedAt = row.updatedAt;

  if (
    messageId === FAST_DECODE_FALLBACK ||
    threadId === FAST_DECODE_FALLBACK ||
    turnId === FAST_DECODE_FALLBACK ||
    typeof role !== "string" ||
    !MESSAGE_ROLES.has(role) ||
    typeof text !== "string" ||
    row.textSegments !== undefined ||
    isStreaming === FAST_DECODE_FALLBACK ||
    typeof source !== "string" ||
    !MESSAGE_SOURCES.has(source) ||
    sequence === FAST_DECODE_FALLBACK ||
    typeof createdAt !== "string" ||
    typeof updatedAt !== "string"
  ) {
    return FAST_DECODE_FALLBACK;
  }

  // Optional/nullable rich JSON columns: fast-path the dominant null/"[]" shapes and
  // delegate non-empty structured attachments/skills/mentions/asyncUserInput to Schema.
  const rawAttachments = row.attachments;
  let attachments: unknown[] | null;
  if (rawAttachments === null) {
    attachments = null;
  } else if (rawAttachments === "[]") {
    attachments = [];
  } else {
    return FAST_DECODE_FALLBACK;
  }

  const rawSkills = row.skills;
  let skills: unknown[] | null;
  if (rawSkills === null) {
    skills = null;
  } else if (rawSkills === "[]") {
    skills = [];
  } else {
    return FAST_DECODE_FALLBACK;
  }

  const rawMentions = row.mentions;
  let mentions: unknown[] | null;
  if (rawMentions === null) {
    mentions = null;
  } else if (rawMentions === "[]") {
    mentions = [];
  } else {
    return FAST_DECODE_FALLBACK;
  }

  const rawAsyncUserInput = row.asyncUserInput;
  if (rawAsyncUserInput !== undefined && rawAsyncUserInput !== null) {
    return FAST_DECODE_FALLBACK;
  }

  const rawDispatchMode = row.dispatchMode;
  if (
    rawDispatchMode !== null &&
    (typeof rawDispatchMode !== "string" || !DISPATCH_MODES.has(rawDispatchMode))
  ) {
    return FAST_DECODE_FALLBACK;
  }

  const rawDispatchOrigin = row.dispatchOrigin;
  if (
    rawDispatchOrigin !== null &&
    (typeof rawDispatchOrigin !== "string" || !DISPATCH_ORIGINS.has(rawDispatchOrigin))
  ) {
    return FAST_DECODE_FALLBACK;
  }

  const rawStartsNewTurn = row.startsNewTurn;
  const startsNewTurn = rawStartsNewTurn === null ? null : asFiniteNumber(rawStartsNewTurn);
  if (startsNewTurn === FAST_DECODE_FALLBACK) {
    return FAST_DECODE_FALLBACK;
  }

  const rawEncodedText = row.encodedText;
  let encodedText: string | null | undefined;
  if (rawEncodedText === undefined) {
    encodedText = undefined;
  } else if (rawEncodedText === null) {
    encodedText = null;
  } else if (typeof rawEncodedText === "string") {
    try {
      const parsed: unknown = JSON.parse(rawEncodedText);
      if (typeof parsed !== "string") return FAST_DECODE_FALLBACK;
      encodedText = parsed;
    } catch {
      return FAST_DECODE_FALLBACK;
    }
  } else {
    return FAST_DECODE_FALLBACK;
  }

  const rawTextChunks = row.textChunks;
  let textChunks: string[] | undefined;
  if (rawTextChunks === undefined) {
    textChunks = undefined;
  } else if (rawTextChunks === "[]") {
    textChunks = [];
  } else if (typeof rawTextChunks === "string") {
    try {
      const parsed: unknown = JSON.parse(rawTextChunks);
      if (!Array.isArray(parsed)) return FAST_DECODE_FALLBACK;
      for (let i = 0; i < parsed.length; i += 1) {
        if (typeof parsed[i] !== "string") return FAST_DECODE_FALLBACK;
      }
      textChunks = parsed as string[];
    } catch {
      return FAST_DECODE_FALLBACK;
    }
  } else {
    return FAST_DECODE_FALLBACK;
  }

  if (rawAsyncUserInput !== undefined && textChunks !== undefined && encodedText !== undefined) {
    return {
      asyncUserInput: null,
      messageId: messageId as MessageId,
      threadId: threadId as ThreadId,
      turnId: turnId as TurnId | null,
      role: role as OrchestrationMessageRole,
      text,
      textChunks,
      encodedText,
      attachments,
      skills,
      mentions,
      dispatchMode: rawDispatchMode as TurnDispatchMode | null,
      dispatchOrigin: rawDispatchOrigin as MessageDispatchOrigin | null,
      startsNewTurn,
      isStreaming,
      source: source as OrchestrationMessageSource,
      sequence,
      createdAt,
      updatedAt,
    };
  }
  const decoded: Record<string, unknown> = {
    messageId: messageId as MessageId,
    threadId: threadId as ThreadId,
    turnId: turnId as TurnId | null,
    role: role as OrchestrationMessageRole,
    text,
    attachments,
    skills,
    mentions,
    dispatchMode: rawDispatchMode as TurnDispatchMode | null,
    dispatchOrigin: rawDispatchOrigin as MessageDispatchOrigin | null,
    startsNewTurn,
    isStreaming,
    source: source as OrchestrationMessageSource,
    sequence,
    createdAt,
    updatedAt,
  };
  if (rawAsyncUserInput !== undefined) {
    decoded.asyncUserInput = null;
  }
  if (textChunks !== undefined) {
    decoded.textChunks = textChunks;
  }
  if (encodedText !== undefined) {
    decoded.encodedText = encodedText;
  }
  return decoded;
}

// ─── Session row fast decoder ─────────────────────────────────

export function tryDecodeProjectionThreadSessionRowFast(
  raw: unknown,
): FastResult<Record<string, unknown>> {
  if (raw === null || typeof raw !== "object") return FAST_DECODE_FALLBACK;
  const row = raw as Record<string, unknown>;

  const threadId = asTrimmedNonEmpty(row.threadId);
  const status = row.status;
  const providerName = asStrictNullableTrimmedNonEmpty(row.providerName);
  const providerInstanceId = asStrictNullableTrimmedNonEmpty(row.providerInstanceId);
  const rawSteering = row.supportsNativeTurnSteering;
  const supportsNativeTurnSteering =
    rawSteering === undefined
      ? undefined
      : rawSteering === null
        ? null
        : rawSteering === 0
          ? false
          : rawSteering === 1
            ? true
            : FAST_DECODE_FALLBACK;
  const runtimeMode = row.runtimeMode;
  const activeTurnId = asStrictNullableTrimmedNonEmpty(row.activeTurnId);
  const lastError = asStrictNullableTrimmedNonEmpty(row.lastError);
  const lastActivityAt = asStrictNullableIsoDateTime(row.lastActivityAt);
  const lastProgressAt = asStrictNullableIsoDateTime(row.lastProgressAt);
  const updatedAt = row.updatedAt;

  if (
    threadId === FAST_DECODE_FALLBACK ||
    typeof status !== "string" ||
    !SESSION_STATUSES.has(status) ||
    providerName === FAST_DECODE_FALLBACK ||
    providerInstanceId === FAST_DECODE_FALLBACK ||
    supportsNativeTurnSteering === FAST_DECODE_FALLBACK ||
    typeof runtimeMode !== "string" ||
    !RUNTIME_MODES.has(runtimeMode) ||
    activeTurnId === FAST_DECODE_FALLBACK ||
    lastError === FAST_DECODE_FALLBACK ||
    lastActivityAt === FAST_DECODE_FALLBACK ||
    lastProgressAt === FAST_DECODE_FALLBACK ||
    typeof updatedAt !== "string"
  ) {
    return FAST_DECODE_FALLBACK;
  }

  const decoded: Record<string, unknown> = {
    threadId: threadId as ThreadId,
    status: status as OrchestrationSessionStatus,
    providerName,
    providerInstanceId: providerInstanceId as ProviderInstanceId | null,
    runtimeMode: runtimeMode as RuntimeMode,
    activeTurnId: activeTurnId as TurnId | null,
    lastError,
    lastActivityAt,
    lastProgressAt,
    updatedAt,
  };
  if (supportsNativeTurnSteering !== undefined) {
    decoded.supportsNativeTurnSteering = supportsNativeTurnSteering;
  }
  return decoded;
}

// ─── Latest turn row fast decoder ─────────────────────────────

export function tryDecodeProjectionLatestTurnRowFast(
  raw: unknown,
): FastResult<Record<string, unknown>> {
  if (raw === null || typeof raw !== "object") return FAST_DECODE_FALLBACK;
  const row = raw as Record<string, unknown>;

  const threadId = asTrimmedNonEmpty(row.threadId);
  const turnId = asTrimmedNonEmpty(row.turnId);
  const state = row.state;
  const requestedAt = row.requestedAt;
  const startedAt = asStrictNullableIsoDateTime(row.startedAt);
  const completedAt = asStrictNullableIsoDateTime(row.completedAt);
  const rawPendingMessageId = row.pendingMessageId;
  const pendingMessageId =
    rawPendingMessageId === undefined
      ? undefined
      : asStrictNullableTrimmedNonEmpty(rawPendingMessageId);
  const assistantMessageId = asStrictNullableTrimmedNonEmpty(row.assistantMessageId);
  const sourceProposedPlanThreadId = asStrictNullableTrimmedNonEmpty(
    row.sourceProposedPlanThreadId,
  );
  const sourceProposedPlanId = asStrictNullableTrimmedNonEmpty(row.sourceProposedPlanId);
  const rawHistoryUpdatedAt = row.historyUpdatedAt;
  const historyUpdatedAt =
    rawHistoryUpdatedAt === undefined
      ? undefined
      : asStrictNullableIsoDateTime(rawHistoryUpdatedAt);

  if (
    threadId === FAST_DECODE_FALLBACK ||
    turnId === FAST_DECODE_FALLBACK ||
    typeof state !== "string" ||
    typeof requestedAt !== "string" ||
    startedAt === FAST_DECODE_FALLBACK ||
    completedAt === FAST_DECODE_FALLBACK ||
    pendingMessageId === FAST_DECODE_FALLBACK ||
    assistantMessageId === FAST_DECODE_FALLBACK ||
    sourceProposedPlanThreadId === FAST_DECODE_FALLBACK ||
    sourceProposedPlanId === FAST_DECODE_FALLBACK ||
    historyUpdatedAt === FAST_DECODE_FALLBACK
  ) {
    return FAST_DECODE_FALLBACK;
  }

  const decoded: Record<string, unknown> = {
    threadId: threadId as ThreadId,
    turnId: turnId as TurnId,
    state,
    requestedAt,
    startedAt,
    completedAt,
    assistantMessageId: assistantMessageId as MessageId | null,
    sourceProposedPlanThreadId: sourceProposedPlanThreadId as ThreadId | null,
    sourceProposedPlanId: sourceProposedPlanId as OrchestrationProposedPlanId | null,
  };
  if (pendingMessageId !== undefined) {
    decoded.pendingMessageId = pendingMessageId as MessageId | null;
  }
  if (historyUpdatedAt !== undefined) {
    decoded.historyUpdatedAt = historyUpdatedAt;
  }
  return decoded;
}

// ─── Checkpoint row fast decoder ──────────────────────────────

export function tryDecodeProjectionCheckpointRowFast(
  raw: unknown,
): FastResult<Record<string, unknown>> {
  if (raw === null || typeof raw !== "object") return FAST_DECODE_FALLBACK;
  const row = raw as Record<string, unknown>;

  const threadId = asTrimmedNonEmpty(row.threadId);
  const turnId = asTrimmedNonEmpty(row.turnId);
  const checkpointTurnCount = asNonNegativeInt(row.checkpointTurnCount);
  const checkpointRef = asTrimmedNonEmpty(row.checkpointRef);
  const status = row.status;
  const rawFiles = row.files;
  const assistantMessageId = asStrictNullableTrimmedNonEmpty(row.assistantMessageId);
  const rawStartedAt = row.startedAt;
  const startedAt =
    rawStartedAt === undefined ? undefined : asStrictNullableIsoDateTime(rawStartedAt);
  const completedAt = row.completedAt;

  if (
    threadId === FAST_DECODE_FALLBACK ||
    turnId === FAST_DECODE_FALLBACK ||
    checkpointTurnCount === FAST_DECODE_FALLBACK ||
    checkpointRef === FAST_DECODE_FALLBACK ||
    typeof status !== "string" ||
    !CHECKPOINT_STATUSES.has(status) ||
    typeof rawFiles !== "string" ||
    assistantMessageId === FAST_DECODE_FALLBACK ||
    startedAt === FAST_DECODE_FALLBACK ||
    typeof completedAt !== "string"
  ) {
    return FAST_DECODE_FALLBACK;
  }

  let files: OrchestrationCheckpointFile[];
  if (rawFiles === "[]") {
    files = [];
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawFiles);
    } catch {
      return FAST_DECODE_FALLBACK;
    }
    if (!Array.isArray(parsed)) return FAST_DECODE_FALLBACK;
    files = [];
    for (let i = 0; i < parsed.length; i += 1) {
      const entry = parsed[i];
      if (entry === null || typeof entry !== "object") return FAST_DECODE_FALLBACK;
      const item = entry as Record<string, unknown>;
      const path = asTrimmedNonEmpty(item.path);
      const kind = asTrimmedNonEmpty(item.kind);
      const additions = asNonNegativeInt(item.additions);
      const deletions = asNonNegativeInt(item.deletions);
      if (
        path === FAST_DECODE_FALLBACK ||
        kind === FAST_DECODE_FALLBACK ||
        additions === FAST_DECODE_FALLBACK ||
        deletions === FAST_DECODE_FALLBACK
      ) {
        return FAST_DECODE_FALLBACK;
      }
      files.push({ path, kind, additions, deletions });
    }
  }

  const decoded: Record<string, unknown> = {
    threadId: threadId as ThreadId,
    turnId: turnId as TurnId,
    checkpointTurnCount,
    checkpointRef: checkpointRef as CheckpointRef,
    status: status as OrchestrationCheckpointStatus,
    files,
    assistantMessageId: assistantMessageId as MessageId | null,
    completedAt,
  };
  if (startedAt !== undefined) {
    decoded.startedAt = startedAt;
  }
  return decoded;
}

// ─── Batch decoder with exact Schema error fallback ───────────

// Decodes a SQLite result set using the fast path, falling back to Effect Schema
// only for individual rows that fail fast validation so error messages stay identical.
type UnknownExitDecoder = (input: unknown) => Exit.Exit<unknown, Schema.SchemaError>;

const cachedFallbackDecoders = new WeakMap<object, UnknownExitDecoder>();

function getCachedFallbackDecoder<A>(
  fallbackSchema: Schema.Decoder<A, never>,
): (input: unknown) => Exit.Exit<A, Schema.SchemaError> {
  let decoder = cachedFallbackDecoders.get(fallbackSchema as object);
  if (decoder === undefined) {
    decoder = Schema.decodeUnknownExit(fallbackSchema) as UnknownExitDecoder;
    cachedFallbackDecoders.set(fallbackSchema as object, decoder);
  }
  return decoder as (input: unknown) => Exit.Exit<A, Schema.SchemaError>;
}

export function decodeRowsWithSchemaFallback<A>(
  rawRows: ReadonlyArray<unknown>,
  tryFast: (raw: unknown) => FastResult<unknown>,
  fallbackSchema: Schema.Decoder<A, never>,
): Effect.Effect<ReadonlyArray<A>, Schema.SchemaError> {
  const len = rawRows.length;
  const results: A[] = [];
  let decodeOne: ((input: unknown) => Exit.Exit<A, Schema.SchemaError>) | undefined;
  for (let i = 0; i < len; i += 1) {
    const decoded = tryFast(rawRows[i]);
    if (decoded === FAST_DECODE_FALLBACK) {
      decodeOne ??= getCachedFallbackDecoder(fallbackSchema);
      const exit = decodeOne(rawRows[i]);
      if (Exit.isFailure(exit)) {
        return Effect.failCause(exit.cause);
      }
      results.push(exit.value);
    } else {
      results.push(decoded as A);
    }
  }
  return Effect.succeed(results);
}

export function decodeOptionRowWithSchemaFallback<A>(
  rawRows: ReadonlyArray<unknown>,
  tryFast: (raw: unknown) => FastResult<unknown>,
  fallbackSchema: Schema.Decoder<A, never>,
): Effect.Effect<Option.Option<A>, Schema.SchemaError> {
  if (rawRows.length === 0) {
    return Effect.succeed(Option.none());
  }
  const decoded = tryFast(rawRows[0]);
  if (decoded !== FAST_DECODE_FALLBACK) {
    return Effect.succeed(Option.some(decoded as A));
  }
  const exit = getCachedFallbackDecoder(fallbackSchema)(rawRows[0]);
  return Exit.isFailure(exit)
    ? Effect.failCause(exit.cause)
    : Effect.succeed(Option.some(exit.value));
}
