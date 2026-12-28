import {
  type AssistantDeliveryMode,
  CommandId,
  isToolLifecycleItemType,
  MessageId,
  type OrchestrationCheckpointFile,
  type OrchestrationEvent,
  CheckpointRef,
  STUDIO_OUTPUTS_ACTIVITY_KIND,
  ThreadId,
  TurnId,
  type OrchestrationThreadActivity,
  type OrchestrationThread,
  type OrchestrationThreadShell,
  type ProviderRuntimeEvent,
  type RuntimeMode,
} from "@qooqi/contracts";
import { Cause, Duration, Effect, Stream } from "effect";
import {
  buildSubagentIdentityDirectory,
  extractSubagentIdentityHints,
  resolveSubagentIdentityFromDirectory,
} from "@qooqi/shared/subagents";

import {
  generatedImagePathFromRuntimeEvent,
  isCodexGeneratedImageArtifact,
} from "../codexGeneratedImages.ts";
import { parseCheckpointFilesFromUnifiedDiff } from "../checkpointing/Diffs.ts";
import { type PersistedProviderRuntimeEvent } from "../persistence/Services/ProviderRuntimeEvents.ts";
import {
  type OrchestrationThreadWithoutActivities,
  type ProjectionGeneratedImageActivityRecord,
} from "./Services/ProjectionSnapshotQuery.ts";
import {
  readableReasoningDetail,
  runtimePayloadRecord,
} from "./providerRuntimeActivityProjection.ts";

export const providerTurnKey = (threadId: ThreadId, turnId: TurnId) => `${threadId}:${turnId}`;
export const providerCommandId = (
  event: ProviderRuntimeEvent,
  tag: string,
  target = "event",
): CommandId => CommandId.makeUnsafe(`provider:${event.eventId}:${tag}:${target}`);

// Default unbound turns to streaming: "buffered" silently withheld the whole message until completion after a restart or lost request.
export const DEFAULT_ASSISTANT_DELIVERY_MODE: AssistantDeliveryMode = "streaming";
export const PROVIDER_RUNTIME_INGESTION_CAPACITY = 1_024;
export const PROVIDER_RUNTIME_REPLAY_PAGE_SIZE = 128;
export const PROVIDER_RUNTIME_REPLAY_POLL_MIN_MS = 250;
const PROVIDER_RUNTIME_REPLAY_POLL_MAX_MS = 5_000;
export const TURN_MESSAGE_IDS_BY_TURN_CACHE_CAPACITY = 2_048;
export const BUFFERED_MESSAGE_TEXT_BY_MESSAGE_ID_CACHE_CAPACITY = 1_024;
export const BUFFERED_PROPOSED_PLAN_BY_ID_CACHE_CAPACITY = 1_024;
export const BUFFERED_PROPOSED_PLAN_BY_ID_TTL = Duration.minutes(60);
export const BUFFERED_TOOL_OUTPUT_BY_KEY_CACHE_CAPACITY = 2_048;
export const BUFFERED_TOOL_OUTPUT_BY_KEY_TTL = Duration.minutes(60);
export const BUFFERED_REASONING_SUMMARY_BY_KEY_CACHE_CAPACITY = 2_048;
export const BUFFERED_REASONING_SUMMARY_BY_KEY_TTL = Duration.minutes(60);
export const PENDING_GENERATED_IMAGES_CACHE_CAPACITY = 512;

// A user-message item (the recovery steer's own echo) must not count as progress, or a nudge would reset the quiet window forever.
const WORKER_PROGRESS_ITEM_TYPES = new Set<string>([
  "assistant_message",
  "reasoning",
  "plan",
  "command_execution",
  "file_change",
  "mcp_tool_call",
  "dynamic_tool_call",
  "collab_agent_tool_call",
  "web_search",
  "image_view",
  "image_generation",
  "review_entered",
  "review_exited",
  "context_compaction",
  "error",
]);

export function isWorkerProgressRuntimeEvent(event: ProviderRuntimeEvent): boolean {
  switch (event.type) {
    case "turn.started":
    case "turn.completed":
    case "turn.aborted":
      return true;
    case "item.started":
    case "item.updated":
    case "item.completed":
      return WORKER_PROGRESS_ITEM_TYPES.has(event.payload.itemType);
    case "content.delta":
      return event.payload.streamKind !== "unknown";
    default:
      return false;
  }
}
export const PENDING_GENERATED_IMAGES_TTL = Duration.minutes(60);
export const ACTIVITY_UPDATE_FINGERPRINT_CACHE_CAPACITY = 4_096;
export const ACTIVITY_UPDATE_FINGERPRINT_TTL = Duration.minutes(360);
export const MAX_NATIVE_CHILDREN_PER_PARENT_TURN = 20;
export const NATIVE_CHILD_IDS_BY_SOURCE_TURN_CACHE_CAPACITY = 2_048;
export const NATIVE_CHILD_IDS_BY_SOURCE_TURN_TTL = Duration.minutes(360);
export const ASSISTANT_DELIVERY_MODE_BY_TURN_CACHE_CAPACITY = 2_048;
export const ASSISTANT_DELIVERY_MODE_BY_TURN_TTL = Duration.minutes(60);
export const SETTLED_TURN_STATE_CACHE_CAPACITY = 2_048;
export const SETTLED_TURN_STATE_TTL = Duration.minutes(60);
export const MAX_PENDING_GENERATED_IMAGES_PER_TURN = 32;
export const MAX_BUFFERED_ASSISTANT_CHARS = 24_000;
export const MAX_BUFFERED_PROPOSED_PLAN_CHARS = 64_000;
export const MAX_BUFFERED_TOOL_OUTPUT_CHARS = 24_000;
export const MAX_BUFFERED_REASONING_SUMMARY_CHARS = 8_000;
export const MAX_BUFFERED_REASONING_SUMMARY_PARTS = 24;
export const REASONING_PREVIEW_INTERVAL_MS = 250;
const BUFFERED_TEXT_TRUNCATION_MARKER = "... [truncated]";
export const STRICT_PROVIDER_LIFECYCLE_GUARD =
  process.env.QOOQI_STRICT_PROVIDER_LIFECYCLE_GUARD !== "0";

export function nextRuntimeJournalSafetyPollDelayMs(
  currentDelayMs: number,
  hadBacklog: boolean,
): number {
  if (hadBacklog) return PROVIDER_RUNTIME_REPLAY_POLL_MIN_MS;
  return Math.min(
    PROVIDER_RUNTIME_REPLAY_POLL_MAX_MS,
    Math.max(PROVIDER_RUNTIME_REPLAY_POLL_MIN_MS, currentDelayMs * 2),
  );
}

export type RuntimeIngestionDomainEvent = Extract<
  OrchestrationEvent,
  {
    type:
      | "thread.turn-start-requested"
      | "thread.reverted"
      | "thread.conversation-rolled-back"
      | "thread.deleted";
  }
>;

export type RuntimeIngestionInput =
  | {
      source: "runtime";
      sequence: number;
      event: ProviderRuntimeEvent;
      suppressProgressActivity?: boolean;
    }
  | {
      source: "domain";
      event: RuntimeIngestionDomainEvent;
    };

export type AssistantSegmentState = {
  hasText: boolean;
  splitPending: boolean;
  lastSequence?: number;
  lastStartedNewSegment?: boolean;
  bufferedThroughSequence?: number;
};
// appliedThroughSequence makes appends idempotent: a retried journal row must not append its delta twice.
export type BufferedToolOutput = {
  readonly text: string;
  readonly truncated: boolean;
  readonly appliedThroughSequence?: number;
};
export type BufferedReasoningSummary = {
  readonly parts: ReadonlyMap<number, string>;
  readonly sourceEvent: Extract<ProviderRuntimeEvent, { readonly type: "content.delta" }>;
  readonly createdAt: string;
  readonly sequence: number | undefined;
  readonly lastPreviewAt?: number;
  readonly appliedThroughSequence?: number;
};

export const alreadyApplied = (
  appliedThroughSequence: number | undefined,
  sequence: number | undefined,
) =>
  appliedThroughSequence !== undefined &&
  sequence !== undefined &&
  sequence <= appliedThroughSequence;
export type AssistantDeliveryModeBindingState = {
  readonly pendingModesByThreadId: ReadonlyMap<ThreadId, ReadonlyArray<AssistantDeliveryMode>>;
  readonly unmatchedTurnIdsByThreadId: ReadonlyMap<ThreadId, ReadonlyArray<TurnId>>;
  readonly settledUnmatchedRequestDebtByThreadId: ReadonlyMap<ThreadId, number>;
};
export type ProviderDiffPlaceholder = {
  readonly checkpointRef: CheckpointRef;
  readonly checkpointTurnCount: number;
  readonly files: ReadonlyArray<OrchestrationCheckpointFile>;
};
export type NativeChildSlotState = {
  initialized: boolean;
  readonly childIds: Set<string>;
  overflowNoticeAttempted: boolean;
};

export function threadDetailFromShell(
  shell: OrchestrationThreadShell,
): OrchestrationThreadWithoutActivities {
  return {
    ...shell,
    deletedAt: null,
    messages: [],
    proposedPlans: [],
    checkpoints: [],
  };
}

export function readModelSelectionProviderInstanceId(
  modelSelection:
    | OrchestrationThread["modelSelection"]
    | OrchestrationThreadShell["modelSelection"],
): string | undefined {
  return "instanceId" in modelSelection ? modelSelection.instanceId : undefined;
}

/** Loading full thread detail per event was quadratic on long streams; only handlers reading the heavy arrays pay for it. */
export function eventNeedsHeavyThreadDetail(event: ProviderRuntimeEvent): boolean {
  if (event.type === "item.completed") {
    return (
      event.payload.itemType === "assistant_message" ||
      generatedImagePathFromRuntimeEvent(event) !== undefined
    );
  }
  return (
    event.type === "turn.proposed.completed" ||
    event.type === "turn.completed" ||
    event.type === "turn.aborted" ||
    event.type === "session.exited" ||
    event.type === "runtime.error"
  );
}

export function parseProviderTurnDiffFiles(
  unifiedDiff: string,
): Effect.Effect<OrchestrationCheckpointFile[] | null> {
  return parseCheckpointFilesFromUnifiedDiff(unifiedDiff).pipe(
    Effect.catchCause(() => Effect.succeed(null)),
  );
}

export function toTurnId(value: TurnId | string | undefined): TurnId | undefined {
  return value === undefined ? undefined : TurnId.makeUnsafe(String(value));
}

export function sameId(left: string | null | undefined, right: string | null | undefined): boolean {
  return typeof left === "string" && typeof right === "string" && left === right;
}

export function inferRuntimeModeFromUserInputAnswers(
  answers: Record<string, unknown> | undefined,
): RuntimeMode | null {
  const sandboxMode = typeof answers?.sandbox_mode === "string" ? answers.sandbox_mode : null;
  const approvalPolicy =
    typeof answers?.approval_policy === "string" ? answers.approval_policy : null;

  if (sandboxMode === "danger-full-access") {
    return approvalPolicy === null || approvalPolicy === "never"
      ? "full-access"
      : "approval-required";
  }
  if (sandboxMode === "read-only" || sandboxMode === "workspace-write") {
    return "approval-required";
  }
  if (approvalPolicy === "never") {
    return "full-access";
  }
  if (
    approvalPolicy === "untrusted" ||
    approvalPolicy === "on-failure" ||
    approvalPolicy === "on-request"
  ) {
    return "approval-required";
  }
  return null;
}

export function appendCappedBufferedText(existing: string, delta: string, limit: number): string {
  const normalizedLimit = Math.max(0, Math.floor(limit));
  if (normalizedLimit === 0) {
    return "";
  }
  if (Number.isNaN(normalizedLimit)) {
    return BUFFERED_TEXT_TRUNCATION_MARKER;
  }
  if (existing.length + delta.length <= normalizedLimit) {
    if (delta.length === 0) return existing;
    if (existing.length === 0) return delta;
    return `${existing}${delta}`;
  }
  if (normalizedLimit <= BUFFERED_TEXT_TRUNCATION_MARKER.length) {
    return BUFFERED_TEXT_TRUNCATION_MARKER.slice(0, normalizedLimit);
  }
  const prefixLimit = normalizedLimit - BUFFERED_TEXT_TRUNCATION_MARKER.length;
  if (existing.length === normalizedLimit && existing.endsWith(BUFFERED_TEXT_TRUNCATION_MARKER)) {
    return existing;
  }
  if (existing.length >= prefixLimit) {
    return `${existing.slice(0, prefixLimit)}${BUFFERED_TEXT_TRUNCATION_MARKER}`;
  }
  return `${existing}${delta.slice(0, prefixLimit - existing.length)}${BUFFERED_TEXT_TRUNCATION_MARKER}`;
}

export function isRowMakingProviderRuntimeEvent(event: ProviderRuntimeEvent): boolean {
  switch (event.type) {
    case "item.started":
    case "item.updated":
    case "item.completed": {
      const itemType = event.payload.itemType;
      return isToolLifecycleItemType(itemType) || itemType === "context_compaction";
    }
    case "runtime.warning":
      // A Claude Monitor event is dated before the reply it woke, so it may be
      // read back mid-reply but never renders inside it.
      return (
        (event.payload.detail as { subtype?: unknown } | undefined)?.subtype !== "monitor_event"
      );
    case "user-input.requested":
    case "user-input.resolved":
      return true;
    case "content.delta":
      return (
        event.payload.streamKind === "command_output" ||
        event.payload.streamKind === "file_change_output"
      );
    default:
      return false;
  }
}

export function assistantMessageSegmentKey(threadId: ThreadId, messageId: MessageId): string {
  return `${threadId.length}:${threadId}:${messageId}`;
}

export function reasoningSummaryBufferKey(
  event: ProviderRuntimeEvent,
  threadId = event.threadId,
): string | null {
  if (
    (event.provider !== "codex" &&
      event.provider !== "antigravity" &&
      event.provider !== "claudeAgent" &&
      event.provider !== "opencode") ||
    !event.itemId
  ) {
    return null;
  }
  if (
    event.type === "content.delta" &&
    (event.payload.streamKind === "reasoning_summary_text" ||
      ((event.provider === "antigravity" ||
        event.provider === "claudeAgent" ||
        event.provider === "opencode") &&
        event.payload.streamKind === "reasoning_text"))
  ) {
    return `${threadId}:${event.turnId ?? "no-turn"}:${event.itemId}`;
  }
  if (
    (event.type === "item.started" ||
      event.type === "item.updated" ||
      event.type === "item.completed") &&
    event.payload.itemType === "reasoning"
  ) {
    return `${threadId}:${event.turnId ?? "no-turn"}:${event.itemId}`;
  }
  return null;
}

export function joinedBufferedReasoningSummaryParts(
  parts: ReadonlyMap<number, string> | undefined,
): string | undefined {
  if (!parts || parts.size === 0) return undefined;
  if (parts.size === 1) {
    for (const text of parts.values()) {
      return readableReasoningDetail(text.trim());
    }
  }
  const sortedEntries = Array.from(parts.entries()).toSorted(([left], [right]) => left - right);
  let combined = "";
  for (let i = 0; i < sortedEntries.length; i += 1) {
    const trimmed = sortedEntries[i]![1].trim();
    if (trimmed.length === 0) continue;
    combined = combined.length === 0 ? trimmed : `${combined}\n\n${trimmed}`;
  }
  return readableReasoningDetail(combined);
}

export function joinedBufferedReasoningSummary(
  summary: BufferedReasoningSummary | undefined,
): string | undefined {
  return joinedBufferedReasoningSummaryParts(summary?.parts);
}

export function withBufferedReasoningSummary(
  event: ProviderRuntimeEvent,
  summary: BufferedReasoningSummary | undefined,
): ProviderRuntimeEvent {
  if (
    event.type !== "item.completed" ||
    event.payload.itemType !== "reasoning" ||
    readableReasoningDetail(event.payload.detail)
  ) {
    return event;
  }
  const bufferedDetail = joinedBufferedReasoningSummary(summary);
  if (!bufferedDetail) {
    return event;
  }
  return {
    ...event,
    payload: {
      ...event.payload,
      detail: bufferedDetail,
    },
  };
}

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function mergeBufferedToolOutputData(
  data: unknown,
  bufferedOutput: BufferedToolOutput,
): Record<string, unknown> {
  const baseData = isJsonObject(data) ? data : {};
  const existingRawOutput = isJsonObject(baseData.rawOutput)
    ? baseData.rawOutput
    : typeof baseData.rawOutput === "string" && baseData.rawOutput.trim().length > 0
      ? { output: baseData.rawOutput }
      : {};
  const hasStructuredOutput =
    hasNonEmptyString(existingRawOutput.output) ||
    hasNonEmptyString(existingRawOutput.stdout) ||
    hasNonEmptyString(existingRawOutput.stderr);
  return {
    ...baseData,
    rawOutput: {
      ...existingRawOutput,
      ...(hasStructuredOutput ? {} : { output: bufferedOutput.text }),
      ...(bufferedOutput.truncated ? { truncated: true } : {}),
    },
  };
}

export function withBufferedToolOutputData(
  event: ProviderRuntimeEvent,
  bufferedOutput: BufferedToolOutput | undefined,
): ProviderRuntimeEvent {
  if (!bufferedOutput) {
    return event;
  }
  if (event.type !== "item.updated" && event.type !== "item.completed") {
    return event;
  }
  if (event.payload.itemType !== "command_execution" && event.payload.itemType !== "file_change") {
    return event;
  }
  return {
    ...event,
    payload: {
      ...event.payload,
      data: mergeBufferedToolOutputData(event.payload.data, bufferedOutput),
    },
  } as ProviderRuntimeEvent;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function normalizeNonEmptyString(value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}

export function hasRenderableAssistantText(text: string | undefined): boolean {
  return (text?.trim().length ?? 0) > 0;
}

export function proposedPlanIdForTurn(threadId: ThreadId, turnId: TurnId): string {
  return `plan:${threadId}:turn:${turnId}`;
}

export function proposedPlanIdFromEvent(event: ProviderRuntimeEvent, threadId: ThreadId): string {
  const turnId = toTurnId(event.turnId);
  if (turnId) {
    return proposedPlanIdForTurn(threadId, turnId);
  }
  if (event.itemId) {
    return `plan:${threadId}:item:${event.itemId}`;
  }
  return `plan:${threadId}:event:${event.eventId}`;
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function asObject(value: unknown): Record<string, unknown> | undefined {
  return isJsonObject(value) ? value : undefined;
}

export function stableActivityState(activity: {
  readonly createdAt: string;
  readonly sequence?: number | undefined;
  readonly payload: unknown;
}) {
  const status = asObject(activity.payload)?.status;
  return {
    createdAt: activity.createdAt,
    sequence: activity.sequence,
    terminalStatus: status === "failed" || status === "completed" ? status : undefined,
  };
}

export function withLastActivityAt(
  payload: OrchestrationThreadActivity["payload"],
  lastActivityAt: string,
): OrchestrationThreadActivity["payload"] {
  return isJsonObject(payload) ? { ...payload, lastActivityAt } : payload;
}

export function collectPersistedGeneratedImagePaths(
  records: ReadonlyArray<ProjectionGeneratedImageActivityRecord>,
): string[] {
  const studioDisplayPathBySourcePath = new Map<string, string>();
  for (const record of records) {
    if (record.kind !== STUDIO_OUTPUTS_ACTIVITY_KIND) {
      continue;
    }
    const payload = asObject(record.payload);
    const data = asObject(payload?.data);
    const generatedImage = asObject(data?.generatedImage);
    const sourcePath = asString(generatedImage?.sourcePath)?.trim();
    const fullPath = asString(generatedImage?.fullPath)?.trim();
    if (sourcePath && fullPath) {
      studioDisplayPathBySourcePath.set(sourcePath, fullPath);
    }
  }

  const paths: string[] = [];
  const seenPaths = new Set<string>();
  const representedSourcePaths = new Set<string>();
  const addPath = (path: string) => {
    if (!seenPaths.has(path)) {
      seenPaths.add(path);
      paths.push(path);
    }
  };

  for (const record of records) {
    if (record.kind !== "tool.completed") {
      continue;
    }
    const payload = asObject(record.payload);
    if (payload?.itemType !== "image_generation") {
      continue;
    }
    const artifact = isCodexGeneratedImageArtifact(payload.data) ? payload.data : undefined;
    if (!artifact) {
      continue;
    }
    representedSourcePaths.add(artifact.path);
    addPath(studioDisplayPathBySourcePath.get(artifact.path) ?? artifact.path);
  }

  for (const [sourcePath, fullPath] of studioDisplayPathBySourcePath) {
    if (!representedSourcePaths.has(sourcePath)) {
      addPath(fullPath);
    }
  }

  return paths;
}

export interface SubagentIdentity {
  readonly providerThreadId: string;
  readonly agentId?: string;
  readonly nickname?: string;
  readonly role?: string;
  readonly model?: string;
  readonly modelIsRequestedHint?: boolean;
  readonly prompt?: string;
}

export function extractCollabPayload(
  event: ProviderRuntimeEvent,
): Record<string, unknown> | undefined {
  const payload = runtimePayloadRecord(event);
  return asObject(payload?.data);
}

export function extractSubagentIdentity(
  event: ProviderRuntimeEvent,
  providerThreadId: string,
): SubagentIdentity | undefined {
  const collabPayload = extractCollabPayload(event);
  const item = asObject(collabPayload?.item) ?? collabPayload;
  if (!item) {
    return undefined;
  }
  return resolveSubagentIdentityFromDirectory(
    buildSubagentIdentityDirectory(extractSubagentIdentityHints(item)),
    {
      providerThreadId,
    },
  ) as SubagentIdentity | undefined;
}

const SUBAGENT_PROMPT_TITLE_MAX_CHARS = 60;

function subagentPromptTitle(prompt: string | undefined): string | undefined {
  const firstLine = prompt
    ?.split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) {
    return undefined;
  }
  const collapsed = firstLine.replace(/\s+/gu, " ");
  return collapsed.length > SUBAGENT_PROMPT_TITLE_MAX_CHARS
    ? `${collapsed.slice(0, SUBAGENT_PROMPT_TITLE_MAX_CHARS - 1).trimEnd()}…`
    : collapsed;
}

export function subagentThreadTitle(identity: {
  nickname?: string | undefined;
  role?: string | undefined;
  prompt?: string | undefined;
}): string {
  if (identity.nickname && identity.role) {
    return `${identity.nickname} [${identity.role}]`;
  }
  if (identity.nickname) {
    return identity.nickname;
  }
  const promptTitle = subagentPromptTitle(identity.prompt);
  if (promptTitle && identity.role) {
    return `${promptTitle} [${identity.role}]`;
  }
  if (promptTitle) {
    return promptTitle;
  }
  if (identity.role) {
    return `Subagent [${identity.role}]`;
  }
  return "Subagent";
}

function isPlaceholderSubagentThreadTitle(title: string): boolean {
  return /^Subagent(?: \S+)?$/u.test(title.trim());
}

export function nextSubagentThreadTitle(
  existing: {
    readonly title: string;
    readonly subagentNickname?: string | null | undefined;
    readonly subagentRole?: string | null | undefined;
  },
  identity: Pick<SubagentIdentity, "nickname" | "role" | "prompt"> | undefined,
): string | undefined {
  const nickname = identity?.nickname ?? existing.subagentNickname ?? undefined;
  const role = identity?.role ?? existing.subagentRole ?? undefined;
  let next: string | undefined;
  if (nickname !== undefined) {
    next =
      identity?.nickname !== undefined || identity?.role !== undefined
        ? subagentThreadTitle({ nickname, role })
        : undefined;
  } else if (isPlaceholderSubagentThreadTitle(existing.title)) {
    next =
      identity?.prompt !== undefined || identity?.role !== undefined
        ? subagentThreadTitle({ role, prompt: identity?.prompt })
        : undefined;
  }
  return next !== undefined && next !== existing.title ? next : undefined;
}

export function selectProviderRuntimeJournalStream(input: {
  readonly streamEvents: Stream.Stream<ProviderRuntimeEvent>;
  readonly streamPersistedEvents?: Stream.Stream<PersistedProviderRuntimeEvent>;
  readonly append: (
    event: ProviderRuntimeEvent,
  ) => Effect.Effect<PersistedProviderRuntimeEvent, unknown>;
}) {
  return (
    input.streamPersistedEvents ??
    input.streamEvents.pipe(
      Stream.mapEffect((event) =>
        input.append(event).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.logWarning("provider runtime event journal ingestion failed", {
                  eventId: event.eventId,
                  eventType: event.type,
                  cause: Cause.pretty(cause),
                }).pipe(Effect.as(undefined)),
          ),
        ),
      ),
      Stream.filter(
        (persisted): persisted is NonNullable<typeof persisted> => persisted !== undefined,
      ),
    )
  );
}

export function cloneAssistantDeliveryModeBindings(state: AssistantDeliveryModeBindingState) {
  return {
    pendingModesByThreadId: new Map(state.pendingModesByThreadId),
    unmatchedTurnIdsByThreadId: new Map(state.unmatchedTurnIdsByThreadId),
    settledUnmatchedRequestDebtByThreadId: new Map(state.settledUnmatchedRequestDebtByThreadId),
  };
}

export function shiftThreadQueue<Value>(
  queues: Map<ThreadId, ReadonlyArray<Value>>,
  threadId: ThreadId,
): Value | undefined {
  const values = queues.get(threadId) ?? [];
  const value = values[0];
  if (value === undefined) return undefined;
  if (values.length === 1) queues.delete(threadId);
  else queues.set(threadId, values.slice(1));
  return value;
}
