import { joinMessageTextChunks } from "../persistence/messageTextChunks.ts";
import {
  CheckpointRef,
  EventId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  OrchestrationPendingInteraction,
  OrchestrationCheckpointFile,
  OrchestrationProjectShell,
  OrchestrationSpaceShell,
  OrchestrationProposedPlanId,
  OrchestrationShellSnapshot,
  ProjectScript,
  ProjectAdditionalFolders,
  ProjectId,
  ProjectKind,
  SpaceId,
  ThreadId,
  ThreadEnvironmentMode,
  TrimmedNonEmptyString,
  TurnId,
  type OrchestrationCheckpointSummary,
  type OrchestrationLatestTurn,
  type OrchestrationMessage,
  type OrchestrationProposedPlan,
  type OrchestrationProject,
  type OrchestrationSession,
  OrchestrationThread,
  type OrchestrationThreadShell,
  OrchestrationThreadActivity,
  UsageLimitRecovery,
  ModelSelection,
  type ServerSettings,
} from "@qooqi/contracts";
import { Effect, Exit, Option, Schema, Struct } from "effect";

import {
  ProjectionStateIncompleteError,
  toPersistenceDecodeError,
  type ProjectionRepositoryError,
} from "../persistence/Errors.ts";
import { normalizePersistedModelSelection } from "../persistence/modelSelectionCompatibility.ts";
import {
  projectionThreadJsonFields,
  resolveStoredPullRequestLinks,
} from "../persistence/projectionThreadRow.ts";
import { deriveThreadSummaryMetadata, maxIso } from "@qooqi/shared/threadSummary";
import { foldOutstandingBackgroundTaskIds } from "@qooqi/shared/backgroundTasks";
import { ProjectionCheckpoint } from "../persistence/Services/ProjectionCheckpoints.ts";
import { ProjectionProject } from "../persistence/Services/ProjectionProjects.ts";
import { ProjectionSpace } from "../persistence/Services/ProjectionSpaces.ts";
import { ProjectionState } from "../persistence/Services/ProjectionState.ts";
import { ProjectionThreadActivity } from "../persistence/Services/ProjectionThreadActivities.ts";
import {
  orchestrationMessageFromProjectionRow,
  type ProjectionThreadMessageDbRow,
} from "../persistence/projectionThreadMessageRow.ts";
import { ProjectionThreadProposedPlan } from "../persistence/Services/ProjectionThreadProposedPlans.ts";
import {
  ProjectionThreadMessageSegmentDbRow,
  type ProjectionThreadMessageTextSegment,
} from "../persistence/Services/ProjectionThreadMessages.ts";
import { ProjectionThreadSession } from "../persistence/Services/ProjectionThreadSessions.ts";
import { ProjectionThread } from "../persistence/Services/ProjectionThreads.ts";
import { ORCHESTRATION_PROJECTOR_NAMES } from "./Layers/ProjectionPipeline.ts";
import { formatThreadLatestReplyPreview } from "./threadLatestReplyPreview.ts";

export const decodeModelSelection = Schema.decodeUnknownExit(ModelSelection);
const decodeUnknownJson = Schema.decodeUnknownExit(Schema.fromJsonString(Schema.Unknown));
const ModelSelectionJsonRaw = Schema.String;
export const MAX_THREAD_MESSAGES = 2_000;
export const MAX_SNAPSHOT_THREAD_ACTIVITIES = 500;
// A single opened thread keeps a deeper window: providers emit hundreds of activity rows per turn.
export const MAX_THREAD_DETAIL_ACTIVITIES = 2_000;
export const MAX_THREAD_FILE_CHANGE_ACTIVITIES = 2_000;
export const MAX_TURN_GENERATED_IMAGE_ACTIVITY_RECORDS = 64;
export const EMPTY_LATEST_REPLY_PREVIEWS: ReadonlyMap<string, string> = new Map();
const NullableTrimmedNonEmptyString = Schema.NullOr(TrimmedNonEmptyString);
const OptionalNullableTrimmedNonEmptyString = Schema.optional(NullableTrimmedNonEmptyString).pipe(
  Schema.withDecodingDefault(() => null),
);
export const ProjectionProjectDbRowSchema = ProjectionProject.mapFields(
  Struct.assign({
    title: TrimmedNonEmptyString,
    workspaceRoot: TrimmedNonEmptyString,
    defaultModelSelection: Schema.NullOr(ModelSelectionJsonRaw),
    scripts: Schema.fromJsonString(Schema.Array(ProjectScript)),
    additionalFolders: Schema.fromJsonString(ProjectAdditionalFolders),
    isPinned: Schema.Number,
  }),
);
export const ProjectionThreadProposedPlanDbRowSchema = ProjectionThreadProposedPlan;
export const ProjectionThreadDbRowSchema = ProjectionThread.mapFields(
  Struct.assign({
    title: TrimmedNonEmptyString,
    branch: NullableTrimmedNonEmptyString,
    worktreePath: NullableTrimmedNonEmptyString,
    workingDirectory: OptionalNullableTrimmedNonEmptyString,
    associatedWorktreePath: OptionalNullableTrimmedNonEmptyString,
    associatedWorktreeBranch: OptionalNullableTrimmedNonEmptyString,
    associatedWorktreeRef: OptionalNullableTrimmedNonEmptyString,
    gatewayOperationId: OptionalNullableTrimmedNonEmptyString,
    subagentAgentId: OptionalNullableTrimmedNonEmptyString,
    subagentNickname: OptionalNullableTrimmedNonEmptyString,
    subagentRole: OptionalNullableTrimmedNonEmptyString,
    isProjectImport: Schema.Number,
    createBranchFlowCompleted: Schema.Number,
    isPinned: Schema.Number,
    ...projectionThreadJsonFields,
    modelSelection: ModelSelectionJsonRaw,
  }),
);
const {
  pinnedMessages: _projectionThreadPinnedMessagesField,
  notes: _projectionThreadNotesField,
  goalAchievements: _projectionThreadGoalAchievementsField,
  ...ProjectionThreadShellFields
} = ProjectionThreadDbRowSchema.fields;
export const ProjectionThreadShellDbRowSchema = Schema.Struct(ProjectionThreadShellFields);
export const ProjectionActiveSnoozedThreadRowSchema = Schema.Struct({
  threadId: ThreadId,
  snoozedUntil: IsoDateTime,
});
export const ProjectionActiveUsageLimitRecoveryThreadRowSchema = Schema.Struct({
  threadId: ThreadId,
  usageLimitRecovery: Schema.fromJsonString(UsageLimitRecovery),
});
/** Keeps soft-deleted threads: retention-deleted threads still own worktrees that must be reclaimed. */
export const ProjectionManagedWorktreeThreadRowSchema = Schema.Struct({
  threadId: ProjectionThread.fields.threadId,
  archivedAt: ProjectionThread.fields.archivedAt,
  deletedAt: ProjectionThread.fields.deletedAt,
  worktreePath: ProjectionThread.fields.worktreePath,
  associatedWorktreePath: ProjectionThread.fields.associatedWorktreePath,
});
export const ProjectionThreadActivityDbRowSchema = ProjectionThreadActivity.mapFields(
  Struct.assign({
    kind: TrimmedNonEmptyString,
    summary: TrimmedNonEmptyString,
    payload: Schema.fromJsonString(OrchestrationThreadActivity.fields.payload),
    sequence: Schema.NullOr(NonNegativeInt),
    sequenceSource: Schema.optional(Schema.NullOr(Schema.Literal("orchestration"))),
  }),
);
export const BackgroundTaskActivityDbRowSchema = Schema.Struct({
  activityId: Schema.String,
  threadId: ThreadId,
  kind: Schema.String,
  payload: Schema.fromJsonString(Schema.Unknown),
  sequence: Schema.NullOr(Schema.Number),
  createdAt: Schema.String,
});
type BackgroundTaskActivityDbRow = typeof BackgroundTaskActivityDbRowSchema.Type;
export const TaskLifecycleActivityDbRowSchema = Schema.Struct({
  activityId: EventId,
  threadId: ThreadId,
  turnId: Schema.NullOr(TurnId),
  kind: Schema.String,
  payload: Schema.fromJsonString(Schema.Json),
  sequence: Schema.NullOr(Schema.Number),
  createdAt: Schema.String,
});
export type TaskLifecycleActivityDbRow = typeof TaskLifecycleActivityDbRowSchema.Type;
export const ThreadLatestReplyDbRowSchema = Schema.Struct({
  threadId: ThreadId,
  text: Schema.String,
  textTruncated: Schema.Number,
  encodedText: Schema.NullOr(Schema.String),
  encodedTextTruncated: Schema.Number,
});
export type ThreadLatestReplyDbRow = typeof ThreadLatestReplyDbRowSchema.Type;
type PendingInteractionRow = typeof OrchestrationPendingInteraction.Type;
export const ProjectionThreadSessionDbRowSchema = ProjectionThreadSession.mapFields(
  Struct.assign({
    providerName: NullableTrimmedNonEmptyString,
    lastError: NullableTrimmedNonEmptyString,
  }),
);
export const ProjectionCheckpointDbRowSchema = ProjectionCheckpoint.mapFields(
  Struct.assign({
    files: Schema.fromJsonString(Schema.Array(OrchestrationCheckpointFile)),
    startedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  }),
);
export const TurnRequestMessageDbRowSchema = Schema.Struct({
  turnId: TurnId,
  messageId: MessageId,
});
export const ProjectionFileChangeActivityPayloadDbRowSchema = Schema.Struct({
  payload: Schema.fromJsonString(Schema.Unknown),
});
export const ProjectionGeneratedImageActivityDbRowSchema = Schema.Struct({
  kind: Schema.String,
  payload: Schema.fromJsonString(Schema.Unknown),
});
export const ProjectionLatestTurnDbRowSchema = Schema.Struct({
  threadId: ProjectionThread.fields.threadId,
  turnId: TurnId,
  state: Schema.String,
  requestedAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  pendingMessageId: Schema.optional(Schema.NullOr(MessageId)),
  assistantMessageId: Schema.NullOr(MessageId),
  sourceProposedPlanThreadId: Schema.NullOr(ThreadId),
  sourceProposedPlanId: Schema.NullOr(OrchestrationProposedPlanId),
  historyUpdatedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
});
export const ProjectionStateDbRowSchema = ProjectionState;
export const ProjectionCountsRowSchema = Schema.Struct({
  projectCount: Schema.Number,
  threadCount: Schema.Number,
});
export const EmptyProjectShellRepairRowSchema = Schema.Struct({
  required: Schema.Number,
});
export const WorkspaceRootLookupInput = Schema.Struct({
  workspaceRoot: Schema.String,
});
export const ProjectIdLookupInput = Schema.Struct({
  projectId: ProjectId,
});
export const ProjectIdsLookupInput = Schema.Struct({
  projectIds: Schema.Array(ProjectId),
});
export const SpaceIdLookupInput = Schema.Struct({
  spaceId: SpaceId,
});
export function toCheckpointSummary(
  row: typeof ProjectionCheckpointDbRowSchema.Type,
): OrchestrationCheckpointSummary {
  return {
    turnId: row.turnId,
    checkpointTurnCount: row.checkpointTurnCount,
    checkpointRef: row.checkpointRef,
    status: row.status,
    files: row.files,
    assistantMessageId: row.assistantMessageId,
    completedAt: row.completedAt,
  };
}

export const ThreadIdLookupInput = Schema.Struct({
  threadId: ThreadId,
});
export const StaleInFlightThreadLookupInput = Schema.Struct({
  updatedBefore: IsoDateTime,
  limit: Schema.Number,
  after: Schema.NullOr(
    Schema.Struct({
      observedAt: IsoDateTime,
      threadId: ThreadId,
    }),
  ),
});
export const ThreadTurnLookupInput = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
});
export const SyntheticSubagentParentLookupInput = Schema.Struct({
  threadId: ThreadId,
});
export const FullThreadDiffContextLookupInput = Schema.Struct({
  threadId: ThreadId,
  checkpointTurnCount: NonNegativeInt,
});
export const ProjectionProjectLookupRowSchema = ProjectionProjectDbRowSchema;
export const ProjectionThreadIdLookupRowSchema = Schema.Struct({
  threadId: ThreadId,
});
export const ProjectionThreadActivityTimestampRowSchema = Schema.Struct({
  threadId: ThreadId,
  updatedAt: IsoDateTime,
});
export const ProjectionThreadCheckpointContextThreadRowSchema = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  projectKind: ProjectKind.pipe(Schema.withDecodingDefault(() => "project")),
  workspaceRoot: Schema.String,
  envMode: ThreadEnvironmentMode,
  worktreePath: Schema.NullOr(Schema.String),
  workingDirectory: Schema.NullOr(Schema.String),
});
export const ProjectionFullThreadDiffContextRowSchema = Schema.Struct({
  ...ProjectionThreadCheckpointContextThreadRowSchema.fields,
  latestCheckpointTurnCount: Schema.NullOr(NonNegativeInt),
  baselineCheckpointRef: Schema.NullOr(CheckpointRef),
  toCheckpointRef: Schema.NullOr(CheckpointRef),
});

export type ProjectionThreadDbRowRaw = Schema.Schema.Type<typeof ProjectionThreadDbRowSchema>;
export type ProjectionThreadShellDbRowRaw = Schema.Schema.Type<
  typeof ProjectionThreadShellDbRowSchema
>;
export type ProjectionProjectDbRowRaw = Schema.Schema.Type<typeof ProjectionProjectDbRowSchema>;
type ProjectionSpaceDbRow = Schema.Schema.Type<typeof ProjectionSpace>;
type WithModelSelection<Row> = Omit<Row, "modelSelection"> & {
  readonly modelSelection: typeof ModelSelection.Type;
};
type ProjectionThreadDbRow = WithModelSelection<ProjectionThreadDbRowRaw>;
export type ProjectionThreadShellDbRow = WithModelSelection<ProjectionThreadShellDbRowRaw>;
type ProjectionProjectDbRow = Omit<ProjectionProjectDbRowRaw, "defaultModelSelection"> & {
  readonly defaultModelSelection: typeof ModelSelection.Type | null;
};
type ProjectionThreadProposedPlanDbRow = Schema.Schema.Type<
  typeof ProjectionThreadProposedPlanDbRowSchema
>;
export type ProjectionThreadActivityDbRow = Schema.Schema.Type<
  typeof ProjectionThreadActivityDbRowSchema
>;
export type ProjectionCheckpointDbRow = Schema.Schema.Type<typeof ProjectionCheckpointDbRowSchema>;
export type ProjectionLatestTurnDbRow = Schema.Schema.Type<typeof ProjectionLatestTurnDbRowSchema>;
export type ProjectionThreadSessionDbRow = Schema.Schema.Type<
  typeof ProjectionThreadSessionDbRowSchema
>;
type ProjectionStateDbRow = Schema.Schema.Type<typeof ProjectionStateDbRowSchema>;

type DecodedSelection = Exit.Exit<typeof ModelSelection.Type, Schema.SchemaError>;

function decodeModelSelectionJson(
  rawJson: string,
  settings?: ServerSettings,
  cache?: Map<string, DecodedSelection>,
): DecodedSelection {
  const cached = cache?.get(rawJson);
  if (cached !== undefined) return cached;
  const parsed = decodeUnknownJson(rawJson);
  if (Exit.isFailure(parsed)) return Exit.failCause(parsed.cause);
  const decoded = decodeModelSelection(normalizePersistedModelSelection(parsed.value, settings));
  cache?.set(rawJson, decoded);
  return decoded;
}

function decodeProjectionProjectRow(
  row: ProjectionProjectDbRowRaw,
  settings?: ServerSettings,
  cache?: Map<string, DecodedSelection>,
): Effect.Effect<ProjectionProjectDbRow, Schema.SchemaError> {
  if (row.defaultModelSelection === null) {
    return Effect.succeed({ ...row, defaultModelSelection: null });
  }
  return decodeModelSelectionJson(row.defaultModelSelection, settings, cache).pipe(
    Effect.map((defaultModelSelection) => ({ ...row, defaultModelSelection })),
  );
}

// Synchronous batch path: each distinct selection decodes once and mutates freshly decoded per-query row objects in place.
export function decodeProjectionThreadRows<Row extends ProjectionThreadShellDbRowRaw>(
  rows: ReadonlyArray<Row>,
  operation: string,
  settings: ServerSettings,
): Effect.Effect<ReadonlyArray<WithModelSelection<Row>>, ProjectionRepositoryError> {
  const len = rows.length;
  if (len === 0) {
    return Effect.succeed([]);
  }
  const cache = new Map<string, DecodedSelection>();
  const out: WithModelSelection<Row>[] = [];
  for (let i = 0; i < len; i += 1) {
    const row = rows[i]!;
    const decoded = decodeModelSelectionJson(row.modelSelection, settings, cache);
    if (Exit.isFailure(decoded)) {
      return Effect.mapError(Effect.failCause(decoded.cause), toPersistenceDecodeError(operation));
    }
    (row as unknown as { modelSelection: typeof ModelSelection.Type }).modelSelection =
      decoded.value;
    out.push(row as unknown as WithModelSelection<Row>);
  }
  return Effect.succeed(out);
}

export function decodeProjectionProjectRows(
  rows: ReadonlyArray<ProjectionProjectDbRowRaw>,
  operation: string,
  settings?: ServerSettings,
): Effect.Effect<ReadonlyArray<ProjectionProjectDbRow>, ProjectionRepositoryError> {
  const cache = new Map<string, DecodedSelection>();
  return Effect.forEach(rows, (row) => decodeProjectionProjectRow(row, settings, cache)).pipe(
    Effect.mapError(toPersistenceDecodeError(operation)),
  );
}

export function decodeProjectionProjectOption(
  option: Option.Option<ProjectionProjectDbRowRaw>,
  operation: string,
  settings?: ServerSettings,
): Effect.Effect<Option.Option<ProjectionProjectDbRow>, ProjectionRepositoryError> {
  if (Option.isNone(option)) {
    return Effect.succeed(Option.none());
  }
  return decodeProjectionProjectRow(option.value, settings).pipe(
    Effect.map(Option.some),
    Effect.mapError(toPersistenceDecodeError(operation)),
  );
}

export function decodeProjectionThreadOption(
  option: Option.Option<ProjectionThreadDbRowRaw>,
  operation: string,
  settings?: ServerSettings,
): Effect.Effect<Option.Option<ProjectionThreadDbRow>, ProjectionRepositoryError> {
  if (Option.isNone(option)) {
    return Effect.succeed(Option.none());
  }
  const row = option.value;
  return decodeModelSelectionJson(row.modelSelection, settings).pipe(
    Effect.map((modelSelection) => Option.some({ ...row, modelSelection })),
    Effect.mapError(toPersistenceDecodeError(operation)),
  );
}

export const REQUIRED_SNAPSHOT_PROJECTORS = [
  ORCHESTRATION_PROJECTOR_NAMES.hot,
  ORCHESTRATION_PROJECTOR_NAMES.threadShellSummaries,
] as const;

export type ShellSnapshotMemoVariant = "plain" | "preview";

interface ShellSnapshotMemoEntry {
  readonly key: string;
  readonly snapshot: OrchestrationShellSnapshot;
}

export interface ShellSnapshotMemoState {
  readonly generation: number;
  readonly suspensions: number;
  readonly slots: Readonly<Record<ShellSnapshotMemoVariant, ShellSnapshotMemoEntry | null>>;
}

export const isServableShellSnapshotMemo = (state: ShellSnapshotMemoState, generation: number) =>
  state.suspensions === 0 && state.generation === generation;

/** touchLastActivity moves the activity pair without a cursor; a trigger (migration 156) bumps shell_snapshot_revision instead. */
export const SHELL_SNAPSHOT_SESSION_REVISION_COLUMNS = [
  "last_activity_at",
  "last_progress_at",
] as const;

export const SHELL_SNAPSHOT_SESSION_CURSOR_COLUMNS = [
  "thread_id",
  "status",
  "provider_name",
  "provider_instance_id",
  "supports_native_turn_steering",
  "runtime_mode",
  "active_turn_id",
  "last_error",
  "updated_at",
  "provider_session_id",
  "provider_thread_id",
] as const;

/** A migration that rebuilds their table drops the triggers, so the layer keeps no memo without them. */
export const SHELL_SNAPSHOT_REVISION_TRIGGERS = [
  "trg_shell_snapshot_revision_session_activity",
  "trg_shell_snapshot_revision_import_origin_insert",
  "trg_shell_snapshot_revision_import_origin_update",
  "trg_shell_snapshot_revision_import_origin_delete",
] as const;

export const SHELL_SNAPSHOT_REVISION_SQL = `
  SELECT
    COALESCE((
      SELECT group_concat(projector || ':' || last_applied_sequence || ':' || updated_at, ';')
      FROM (SELECT projector, last_applied_sequence, updated_at
            FROM projection_state ORDER BY projector)
    ), '')
    || ';' || (SELECT COUNT(*) FROM projection_spaces)
    || ';' || (SELECT COUNT(*) FROM projection_projects)
    || ';' || (SELECT COUNT(*) FROM projection_threads)
    || ';' || COALESCE((SELECT revision FROM shell_snapshot_revision WHERE id = 1), '-')
      AS "revision"
`;

export function maxOptionalIso(
  left: string | null,
  right: string | null | undefined,
): string | null {
  return right ? maxIso(left, right) : left;
}

export function pushGrouped<T>(map: Map<string, T[]>, threadId: string, value: T): void {
  const existing = map.get(threadId);
  if (existing) {
    existing.push(value);
    return;
  }
  map.set(threadId, [value]);
}

export function toProjectedProposedPlan(
  row: ProjectionThreadProposedPlanDbRow,
): OrchestrationProposedPlan {
  return {
    id: row.planId,
    turnId: row.turnId,
    planMarkdown: row.planMarkdown,
    implementedAt: row.implementedAt,
    implementationThreadId: row.implementationThreadId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function toProjectedActivity(
  row: ProjectionThreadActivityDbRow,
): OrchestrationThreadActivity {
  const activity: {
    -readonly [K in keyof OrchestrationThreadActivity]: OrchestrationThreadActivity[K];
  } = {
    id: row.activityId,
    tone: row.tone,
    kind: row.kind,
    summary: row.summary,
    payload: row.payload as OrchestrationThreadActivity["payload"],
    turnId: row.turnId,
    createdAt: row.createdAt,
  };
  if (row.sequence !== null) {
    activity.sequence = row.sequence;
    if (row.sequenceSource === "orchestration") {
      activity.sequenceSource = "orchestration";
    }
  }
  return activity;
}

export function toProjectedCheckpoint(
  row: ProjectionCheckpointDbRow,
): OrchestrationCheckpointSummary {
  const checkpoint: {
    -readonly [K in keyof OrchestrationCheckpointSummary]: OrchestrationCheckpointSummary[K];
  } = {
    turnId: row.turnId,
    checkpointTurnCount: row.checkpointTurnCount,
    checkpointRef: row.checkpointRef,
    status: row.status,
    files: row.files,
    assistantMessageId: row.assistantMessageId,
    completedAt: row.completedAt,
  };
  if (row.startedAt) {
    checkpoint.startedAt = row.startedAt;
  }
  return checkpoint;
}

export function withRequestedTurnId(
  message: OrchestrationMessage,
  requestedTurnIdByMessageId: ReadonlyMap<MessageId, TurnId>,
): OrchestrationMessage {
  if (message.role !== "user" || message.turnId !== null || message.startsNewTurn === false) {
    return message;
  }
  const turnId = requestedTurnIdByMessageId.get(message.id);
  return turnId === undefined ? message : { ...message, turnId };
}

export function toProjectedLatestTurn(row: ProjectionLatestTurnDbRow): OrchestrationLatestTurn {
  const latestTurn: {
    -readonly [K in keyof OrchestrationLatestTurn]: OrchestrationLatestTurn[K];
  } = {
    turnId: row.turnId,
    state:
      row.state === "error"
        ? "error"
        : row.state === "interrupted"
          ? "interrupted"
          : row.state === "completed"
            ? "completed"
            : "running",
    requestedAt: row.requestedAt,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    pendingMessageId: row.pendingMessageId ?? null,
    assistantMessageId: row.assistantMessageId,
  };
  if (row.sourceProposedPlanThreadId !== null && row.sourceProposedPlanId !== null) {
    latestTurn.sourceProposedPlan = {
      threadId: row.sourceProposedPlanThreadId,
      planId: row.sourceProposedPlanId,
    };
  }
  return latestTurn;
}

export function toProjectedSession(row: ProjectionThreadSessionDbRow): OrchestrationSession {
  const session: {
    -readonly [K in keyof OrchestrationSession]: OrchestrationSession[K];
  } = {
    threadId: row.threadId,
    status: row.status,
    providerName: row.providerName,
    runtimeMode: row.runtimeMode,
    activeTurnId: row.activeTurnId,
    lastError: row.lastError,
    lastActivityAt: row.lastActivityAt,
    lastProgressAt: row.lastProgressAt,
    updatedAt: row.updatedAt,
  };
  if (row.providerInstanceId) {
    session.providerInstanceId = row.providerInstanceId;
  }
  if (row.supportsNativeTurnSteering != null) {
    session.supportsNativeTurnSteering = row.supportsNativeTurnSteering;
  }
  return session;
}

export function toProjectedProject(row: ProjectionProjectDbRow): OrchestrationProject {
  return {
    id: row.projectId,
    kind: row.kind,
    title: row.title,
    workspaceRoot: row.workspaceRoot,
    defaultModelSelection: row.defaultModelSelection,
    scripts: row.scripts,
    isPinned: row.isPinned > 0,
    spaceId: row.spaceId,
    additionalFolders: row.additionalFolders,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
  };
}

export function toProjectedSpace(row: ProjectionSpaceDbRow) {
  return {
    id: row.spaceId,
    name: row.name,
    icon: row.icon,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
  } as const;
}

export function toProjectedSpaceShell(row: ProjectionSpaceDbRow): OrchestrationSpaceShell {
  return {
    id: row.spaceId,
    name: row.name,
    icon: row.icon,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function collectBaseUpdatedAt(input: {
  readonly spaceRows: ReadonlyArray<ProjectionSpaceDbRow>;
  readonly projectRows: ReadonlyArray<ProjectionProjectDbRow>;
  readonly threadRows: ReadonlyArray<{ readonly updatedAt: string }>;
  readonly stateRows: ReadonlyArray<ProjectionStateDbRow>;
}): string | null {
  let updatedAt: string | null = null;
  for (const row of input.spaceRows) {
    updatedAt = maxIso(updatedAt, row.updatedAt);
  }
  for (const row of input.projectRows) {
    updatedAt = maxIso(updatedAt, row.updatedAt);
  }
  for (const row of input.threadRows) {
    updatedAt = maxIso(updatedAt, row.updatedAt);
  }
  for (const row of input.stateRows) {
    updatedAt = maxIso(updatedAt, row.updatedAt);
  }
  return updatedAt;
}

export function collectProjectedMessages(rows: ReadonlyArray<ProjectionThreadMessageDbRow>): {
  readonly byThread: Map<string, Array<OrchestrationMessage>>;
  readonly updatedAt: string | null;
} {
  const byThread = new Map<string, Array<OrchestrationMessage>>();
  let updatedAt: string | null = null;
  for (const row of rows) {
    updatedAt = maxIso(updatedAt, row.updatedAt);
    pushGrouped(byThread, row.threadId, orchestrationMessageFromProjectionRow(row));
  }
  return { byThread, updatedAt };
}

export function attachThreadMessageSegments(
  rows: ReadonlyArray<ProjectionThreadMessageDbRow>,
  segmentRows: ReadonlyArray<ProjectionThreadMessageSegmentDbRow>,
): ReadonlyArray<ProjectionThreadMessageDbRow> {
  if (segmentRows.length === 0) {
    return rows;
  }
  const segmentsByMessage = new Map<string, ProjectionThreadMessageTextSegment[]>();
  for (const segment of segmentRows) {
    const key = `${segment.threadId}\0${segment.messageId}`;
    const entry = {
      sequence: segment.sequence,
      startedAt: segment.startedAt,
      endedAt: segment.endedAt,
      text: joinMessageTextChunks(segment),
    };
    const existing = segmentsByMessage.get(key);
    if (existing) {
      existing.push(entry);
    } else {
      segmentsByMessage.set(key, [entry]);
    }
  }
  return rows.map((row) => {
    const rowSegments = segmentsByMessage.get(`${row.threadId}\0${row.messageId}`);
    return rowSegments ? { ...row, textSegments: rowSegments } : row;
  });
}

export function collectProjectedProposedPlans(
  rows: ReadonlyArray<ProjectionThreadProposedPlanDbRow>,
): {
  readonly byThread: Map<string, Array<OrchestrationProposedPlan>>;
  readonly updatedAt: string | null;
} {
  const byThread = new Map<string, Array<OrchestrationProposedPlan>>();
  let updatedAt: string | null = null;
  for (const row of rows) {
    updatedAt = maxIso(updatedAt, row.updatedAt);
    pushGrouped(byThread, row.threadId, toProjectedProposedPlan(row));
  }
  return { byThread, updatedAt };
}

export function collectProjectedActivities(rows: ReadonlyArray<ProjectionThreadActivityDbRow>): {
  readonly byThread: Map<string, Array<OrchestrationThreadActivity>>;
  readonly updatedAt: string | null;
} {
  const byThread = new Map<string, Array<OrchestrationThreadActivity>>();
  let updatedAt: string | null = null;
  for (const row of rows) {
    updatedAt = maxIso(updatedAt, row.createdAt);
    pushGrouped(byThread, row.threadId, toProjectedActivity(row));
  }
  return { byThread, updatedAt };
}

export function collectPendingInteractions(rows: ReadonlyArray<PendingInteractionRow>): {
  readonly byThread: Map<string, Array<PendingInteractionRow>>;
  readonly updatedAt: string | null;
} {
  const byThread = new Map<string, Array<PendingInteractionRow>>();
  let updatedAt: string | null = null;
  for (const row of rows) {
    updatedAt = maxIso(updatedAt, row.createdAt);
    updatedAt = maxOptionalIso(updatedAt, row.responseRequestedAt);
    updatedAt = maxOptionalIso(updatedAt, row.resolvedAt);
    pushGrouped(byThread, row.threadId, row);
  }
  return { byThread, updatedAt };
}

export function collectProjectedCheckpoints(rows: ReadonlyArray<ProjectionCheckpointDbRow>): {
  readonly byThread: Map<string, Array<OrchestrationCheckpointSummary>>;
  readonly updatedAt: string | null;
} {
  const byThread = new Map<string, Array<OrchestrationCheckpointSummary>>();
  let updatedAt: string | null = null;
  for (const row of rows) {
    updatedAt = maxIso(updatedAt, row.completedAt);
    pushGrouped(byThread, row.threadId, toProjectedCheckpoint(row));
  }
  return { byThread, updatedAt };
}

export function collectProjectedLatestTurns(rows: ReadonlyArray<ProjectionLatestTurnDbRow>): {
  readonly byThread: Map<string, OrchestrationLatestTurn>;
  readonly updatedAt: string | null;
} {
  const byThread = new Map<string, OrchestrationLatestTurn>();
  let updatedAt: string | null = null;
  for (const row of rows) {
    updatedAt = maxOptionalIso(updatedAt, row.historyUpdatedAt);
    updatedAt = maxIso(updatedAt, row.requestedAt);
    updatedAt = maxOptionalIso(updatedAt, row.startedAt);
    updatedAt = maxOptionalIso(updatedAt, row.completedAt);
    if (byThread.has(row.threadId)) {
      continue;
    }
    byThread.set(row.threadId, toProjectedLatestTurn(row));
  }
  return { byThread, updatedAt };
}

export function collectProjectedSessions(rows: ReadonlyArray<ProjectionThreadSessionDbRow>): {
  readonly byThread: Map<string, OrchestrationSession>;
  readonly updatedAt: string | null;
} {
  const byThread = new Map<string, OrchestrationSession>();
  let updatedAt: string | null = null;
  for (const row of rows) {
    updatedAt = maxIso(updatedAt, row.updatedAt);
    byThread.set(row.threadId, toProjectedSession(row));
  }
  return { byThread, updatedAt };
}

export function toProjectedProjectShell(row: ProjectionProjectDbRow): OrchestrationProjectShell {
  return {
    id: row.projectId,
    kind: row.kind,
    title: row.title,
    workspaceRoot: row.workspaceRoot,
    defaultModelSelection: row.defaultModelSelection,
    scripts: row.scripts,
    isPinned: row.isPinned > 0,
    spaceId: row.spaceId,
    additionalFolders: row.additionalFolders,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function backgroundTaskActivityLifecycleRank(kind: string): number {
  if (kind === "task.started") return 0;
  return kind === "task.completed" ? 2 : 1;
}

// Must match compareActivitiesByOrder in apps/web/src/workLog.ts.
export function compareBackgroundTaskActivityRows(
  left: BackgroundTaskActivityDbRow,
  right: BackgroundTaskActivityDbRow,
): number {
  if (left.sequence !== null && right.sequence !== null) {
    if (left.sequence !== right.sequence) return left.sequence - right.sequence;
  } else if (left.sequence !== null) {
    return 1;
  } else if (right.sequence !== null) {
    return -1;
  }
  const createdAtComparison = left.createdAt.localeCompare(right.createdAt);
  if (createdAtComparison !== 0) return createdAtComparison;
  const rankComparison =
    backgroundTaskActivityLifecycleRank(left.kind) -
    backgroundTaskActivityLifecycleRank(right.kind);
  if (rankComparison !== 0) return rankComparison;
  return left.activityId.localeCompare(right.activityId);
}

export function countPendingBackgroundTasksByThread(
  rows: ReadonlyArray<BackgroundTaskActivityDbRow>,
): Map<string, number> {
  const rowsByThread = new Map<string, BackgroundTaskActivityDbRow[]>();
  for (const row of rows) {
    pushGrouped(rowsByThread, row.threadId, row);
  }
  const counts = new Map<string, number>();
  for (const [threadId, threadRows] of rowsByThread) {
    threadRows.sort(compareBackgroundTaskActivityRows);
    counts.set(threadId, foldOutstandingBackgroundTaskIds(threadRows).length);
  }
  return counts;
}

export function collectLatestReplyPreviews(
  rows: ReadonlyArray<ThreadLatestReplyDbRow>,
): Map<string, string> {
  const previews = new Map<string, string>();
  for (const row of rows) {
    const preview = formatThreadLatestReplyPreview({
      text: row.text,
      textTruncated: row.textTruncated > 0,
      encodedText: row.encodedText,
      encodedTextTruncated: row.encodedTextTruncated > 0,
    });
    if (preview !== undefined) previews.set(row.threadId, preview);
  }
  return previews;
}

export function toProjectedThreadShellFromStoredSummary(input: {
  readonly threadRow: ProjectionThreadShellDbRow;
  readonly latestTurn: OrchestrationLatestTurn | null;
  readonly session: OrchestrationSession | null;
  readonly pendingBackgroundTaskCount: number;
  readonly latestReplyPreview: string | undefined;
}): OrchestrationThreadShell {
  const { threadRow } = input;
  const shell: {
    -readonly [K in keyof OrchestrationThreadShell]: OrchestrationThreadShell[K];
  } = {
    id: threadRow.threadId,
    projectId: threadRow.projectId,
    title: threadRow.title,
    modelSelection: threadRow.modelSelection,
    runtimeMode: threadRow.runtimeMode,
    interactionMode: threadRow.interactionMode,
    envMode: threadRow.envMode,
    branch: threadRow.branch,
    worktreePath: threadRow.worktreePath,
    workingDirectory: threadRow.workingDirectory,
    associatedWorktreePath: threadRow.associatedWorktreePath,
    associatedWorktreeBranch: threadRow.associatedWorktreeBranch,
    associatedWorktreeRef: threadRow.associatedWorktreeRef,
    createBranchFlowCompleted: threadRow.createBranchFlowCompleted > 0,
    isPinned: threadRow.isPinned > 0,
    parentThreadId: threadRow.parentThreadId ?? null,
    creationSource: threadRow.creationSource ?? null,
    sourceThreadId: threadRow.sourceThreadId ?? null,
    sourceTurnId: threadRow.sourceTurnId ?? null,
    gatewayOperationId: threadRow.gatewayOperationId ?? null,
    gatewayOperationIndex: threadRow.gatewayOperationIndex ?? null,
    subagentAgentId: threadRow.subagentAgentId ?? null,
    subagentNickname: threadRow.subagentNickname ?? null,
    subagentRole: threadRow.subagentRole ?? null,
    forkSourceThreadId: threadRow.forkSourceThreadId ?? null,
    sidechatSourceThreadId: threadRow.sidechatSourceThreadId ?? null,
    sidechatContext: threadRow.sidechatContext ?? null,
    sidechatLastActivityAt: threadRow.sidechatLastActivityAt ?? null,
    sidechatExpiredAt: threadRow.sidechatExpiredAt ?? null,
    lastKnownPr: threadRow.lastKnownPr,
    pullRequests: resolveStoredPullRequestLinks(threadRow),
    latestTurn: input.latestTurn,
    latestUserMessageAt: threadRow.latestUserMessageAt,
    latestHumanMessageAt: threadRow.latestHumanMessageAt ?? null,
    hasPendingApprovals: threadRow.pendingApprovalCount > 0,
    hasPendingUserInput: threadRow.pendingUserInputCount > 0,
    hasActionableProposedPlan: threadRow.hasActionableProposedPlan > 0,
    createdAt: threadRow.createdAt,
    updatedAt: threadRow.updatedAt,
    archivedAt: threadRow.archivedAt ?? null,
    settledAt: threadRow.settledAt ?? null,
    usageLimitRecoverySource: threadRow.usageLimitRecoverySource ?? null,
    usageLimitRecovery: threadRow.usageLimitRecovery ?? null,
    usageLimitRecoveryCancelledAt: threadRow.usageLimitRecoveryCancelledAt ?? null,
    usageLimitRecoveryCancelledTurnId: threadRow.usageLimitRecoveryCancelledTurnId ?? null,
    usageLimitRecoveryLastResetAt: threadRow.usageLimitRecoveryLastResetAt ?? null,
    snoozedUntil: threadRow.snoozedUntil ?? null,
    snoozeReminderAt: threadRow.snoozeReminderAt ?? null,
    handoff: threadRow.handoff,
    goal: threadRow.goal ?? "",
    goalStartedAt: threadRow.goalStartedAt ?? null,
    goalPausedAt: threadRow.goalPausedAt ?? null,
    session: input.session,
    pendingBackgroundTaskCount: input.pendingBackgroundTaskCount,
  };
  if (threadRow.forkSourceMessageId) shell.forkSourceMessageId = threadRow.forkSourceMessageId;
  if (threadRow.isProjectImport > 0) shell.isProjectImport = true;
  if (threadRow.claudeCacheReview != null) shell.claudeCacheReview = threadRow.claudeCacheReview;
  if (input.latestReplyPreview !== undefined) shell.latestReplyPreview = input.latestReplyPreview;
  return shell;
}

export function toProjectedThread(input: {
  readonly threadRow: ProjectionThreadDbRow;
  readonly latestTurn: OrchestrationLatestTurn | null;
  readonly messages: ReadonlyArray<OrchestrationMessage>;
  readonly proposedPlans: ReadonlyArray<OrchestrationProposedPlan>;
  readonly activities: ReadonlyArray<OrchestrationThreadActivity>;
  readonly pendingInteractions: ReadonlyArray<PendingInteractionRow>;
  readonly checkpoints: ReadonlyArray<OrchestrationCheckpointSummary>;
  readonly session: OrchestrationSession | null;
}): OrchestrationThread {
  const { threadRow } = input;
  const summary = deriveThreadSummaryMetadata(input);
  const thread: {
    -readonly [K in keyof OrchestrationThread]: OrchestrationThread[K];
  } = {
    id: threadRow.threadId,
    projectId: threadRow.projectId,
    title: threadRow.title,
    modelSelection: threadRow.modelSelection,
    runtimeMode: threadRow.runtimeMode,
    interactionMode: threadRow.interactionMode,
    envMode: threadRow.envMode,
    branch: threadRow.branch,
    worktreePath: threadRow.worktreePath,
    workingDirectory: threadRow.workingDirectory,
    associatedWorktreePath: threadRow.associatedWorktreePath,
    associatedWorktreeBranch: threadRow.associatedWorktreeBranch,
    associatedWorktreeRef: threadRow.associatedWorktreeRef,
    createBranchFlowCompleted: threadRow.createBranchFlowCompleted > 0,
    isPinned: threadRow.isPinned > 0,
    parentThreadId: threadRow.parentThreadId ?? null,
    creationSource: threadRow.creationSource ?? null,
    sourceThreadId: threadRow.sourceThreadId ?? null,
    sourceTurnId: threadRow.sourceTurnId ?? null,
    gatewayOperationId: threadRow.gatewayOperationId ?? null,
    gatewayOperationIndex: threadRow.gatewayOperationIndex ?? null,
    subagentAgentId: threadRow.subagentAgentId ?? null,
    subagentNickname: threadRow.subagentNickname ?? null,
    subagentRole: threadRow.subagentRole ?? null,
    forkSourceThreadId: threadRow.forkSourceThreadId,
    sidechatSourceThreadId: threadRow.sidechatSourceThreadId ?? null,
    sidechatContext: threadRow.sidechatContext ?? null,
    sidechatLastActivityAt: threadRow.sidechatLastActivityAt ?? null,
    sidechatExpiredAt: threadRow.sidechatExpiredAt ?? null,
    lastKnownPr: threadRow.lastKnownPr,
    pullRequests: resolveStoredPullRequestLinks(threadRow),
    latestTurn: input.latestTurn,
    createdAt: threadRow.createdAt,
    updatedAt: threadRow.updatedAt,
    archivedAt: threadRow.archivedAt ?? null,
    settledAt: threadRow.settledAt ?? null,
    usageLimitRecoverySource: threadRow.usageLimitRecoverySource ?? null,
    usageLimitRecovery: threadRow.usageLimitRecovery ?? null,
    usageLimitRecoveryCancelledAt: threadRow.usageLimitRecoveryCancelledAt ?? null,
    usageLimitRecoveryCancelledTurnId: threadRow.usageLimitRecoveryCancelledTurnId ?? null,
    usageLimitRecoveryLastResetAt: threadRow.usageLimitRecoveryLastResetAt ?? null,
    snoozedUntil: threadRow.snoozedUntil ?? null,
    snoozeReminderAt: threadRow.snoozeReminderAt ?? null,
    deletedAt: threadRow.deletedAt,
    handoff: threadRow.handoff,
    latestUserMessageAt: summary.latestUserMessageAt,
    latestHumanMessageAt: threadRow.latestHumanMessageAt ?? null,
    hasPendingApprovals: summary.hasPendingApprovals,
    hasPendingUserInput: summary.hasPendingUserInput,
    hasActionableProposedPlan: summary.hasActionableProposedPlan,
    messages: input.messages,
    proposedPlans: input.proposedPlans,
    activities: input.activities,
    pendingInteractions: input.pendingInteractions,
    checkpoints: input.checkpoints,
    session: input.session,
  };
  if (threadRow.forkSourceMessageId) thread.forkSourceMessageId = threadRow.forkSourceMessageId;
  if (threadRow.isProjectImport > 0) thread.isProjectImport = true;
  if (threadRow.claudeCacheReview != null) thread.claudeCacheReview = threadRow.claudeCacheReview;
  if (threadRow.pinnedMessages !== null) thread.pinnedMessages = threadRow.pinnedMessages;
  if (threadRow.notes !== null) thread.notes = threadRow.notes;
  if (threadRow.goal !== null) thread.goal = threadRow.goal;
  if (threadRow.goalStartedAt !== null) thread.goalStartedAt = threadRow.goalStartedAt;
  if (threadRow.goalPausedAt !== null) thread.goalPausedAt = threadRow.goalPausedAt;
  if (threadRow.goalAchievements !== null) thread.goalAchievements = threadRow.goalAchievements;
  return thread;
}

/** A non-empty cursor table missing a required cursor fails typed: mapping it to 0 would demand resnapshots forever. */
export function computeSnapshotSequence(
  stateRows: ReadonlyArray<Schema.Schema.Type<typeof ProjectionStateDbRowSchema>>,
): Effect.Effect<number, ProjectionStateIncompleteError> {
  if (stateRows.length === 0) {
    return Effect.succeed(0);
  }
  const sequenceByProjector = new Map(
    stateRows.map((row) => [row.projector, row.lastAppliedSequence] as const),
  );

  let minSequence = Number.POSITIVE_INFINITY;
  const missingProjectors: string[] = [];
  for (const projector of REQUIRED_SNAPSHOT_PROJECTORS) {
    const sequence = sequenceByProjector.get(projector);
    if (sequence === undefined) {
      missingProjectors.push(projector);
      continue;
    }
    if (sequence < minSequence) {
      minSequence = sequence;
    }
  }
  if (missingProjectors.length > 0) {
    return Effect.fail(
      new ProjectionStateIncompleteError({
        missingProjectors,
        knownProjectors: stateRows.map((row) => row.projector),
      }),
    );
  }

  return Effect.succeed(Number.isFinite(minSequence) ? minSequence : 0);
}

/** With a live thread the empty-thread proof is the constant false, so it is layered onto the memoized payload. */
export function withEmptyThreadProof(
  snapshot: OrchestrationShellSnapshot,
): OrchestrationShellSnapshot {
  return snapshot.emptyThreadShellVerified === false
    ? snapshot
    : { ...snapshot, emptyThreadShellVerified: false };
}

export function withoutEmptyThreadProof(
  snapshot: OrchestrationShellSnapshot,
): OrchestrationShellSnapshot {
  if (snapshot.emptyThreadShellVerified === undefined) {
    return snapshot;
  }
  const { emptyThreadShellVerified: _proof, ...rest } = snapshot;
  return rest;
}
