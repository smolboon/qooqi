import { joinMessageTextChunks } from "../../persistence/messageTextChunks.ts";
import {
  OrchestrationReadModel,
  OrchestrationShellSnapshot,
  OrchestrationThreadDetailSnapshot,
  REMOTE_THREAD_HANDOFF_MAX_BYTES,
  REMOTE_THREAD_HANDOFF_MAX_MESSAGES,
  ThreadId,
  type OrchestrationProject,
  OrchestrationThread,
  type OrchestrationThreadShell,
} from "@qooqi/contracts";
import { Effect, Layer, Option, Ref } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";

import {
  isPersistenceError,
  toPersistenceSqlOrDecodeError,
  toPersistenceSqlError,
  type ProjectionRepositoryError,
} from "../../persistence/Errors.ts";
import { maxIso } from "@qooqi/shared/threadSummary";
import { canSessionFinishBackgroundTasks } from "@qooqi/shared/backgroundTasks";
import { orchestrationMessageFromProjectionRow } from "../../persistence/projectionThreadMessageRow.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { threadHasInFlightTurn } from "../commandInvariants.ts";
import { hasMachineLocalPromptContext } from "../handoff.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionFullThreadDiffContext,
  type ProjectionGeneratedImageActivityRecord,
  type ProjectionManagedWorktreeThread,
  type ProjectionSnapshotCounts,
  type ProjectionSnapshotSequence,
  type ProjectionThreadCheckpointContext,
  type ProjectionThreadShellReadOptions,
  type ProjectionThreadTurnDiffContext,
  type ProjectionSnapshotQueryShape,
  type OrchestrationThreadMentionContext,
  type OrchestrationThreadWithoutActivities,
} from "../Services/ProjectionSnapshotQuery.ts";

import {
  MAX_THREAD_MESSAGES,
  EMPTY_LATEST_REPLY_PREVIEWS,
  toCheckpointSummary,
  type ProjectionThreadDbRowRaw,
  type ProjectionThreadShellDbRowRaw,
  type ProjectionProjectDbRowRaw,
  type ProjectionThreadShellDbRow,
  type ProjectionThreadSessionDbRow,
  decodeProjectionThreadRows,
  decodeProjectionProjectRows,
  decodeProjectionProjectOption,
  decodeProjectionThreadOption,
  REQUIRED_SNAPSHOT_PROJECTORS,
  type ShellSnapshotMemoVariant,
  type ShellSnapshotMemoState,
  isServableShellSnapshotMemo,
  SHELL_SNAPSHOT_REVISION_TRIGGERS,
  SHELL_SNAPSHOT_REVISION_SQL,
  maxOptionalIso,
  toProjectedProposedPlan,
  toProjectedActivity,
  toProjectedCheckpoint,
  withRequestedTurnId,
  toProjectedLatestTurn,
  toProjectedSession,
  toProjectedProject,
  toProjectedSpace,
  toProjectedSpaceShell,
  collectBaseUpdatedAt,
  collectProjectedMessages,
  attachThreadMessageSegments,
  collectProjectedProposedPlans,
  collectProjectedActivities,
  collectPendingInteractions,
  collectProjectedCheckpoints,
  collectProjectedLatestTurns,
  collectProjectedSessions,
  toProjectedProjectShell,
  countPendingBackgroundTasksByThread,
  collectLatestReplyPreviews,
  toProjectedThreadShellFromStoredSummary,
  toProjectedThread,
  computeSnapshotSequence,
  withEmptyThreadProof,
  withoutEmptyThreadProof,
} from "../projectionSnapshotQueryHelpers.ts";
import { createProjectionSnapshotSqlQueries } from "../projectionSnapshotSqlQueries.ts";

export {
  REQUIRED_SNAPSHOT_PROJECTORS,
  SHELL_SNAPSHOT_SESSION_REVISION_COLUMNS,
  SHELL_SNAPSHOT_SESSION_CURSOR_COLUMNS,
  SHELL_SNAPSHOT_REVISION_TRIGGERS,
  SHELL_SNAPSHOT_REVISION_SQL,
} from "../projectionSnapshotQueryHelpers.ts";

const makeProjectionSnapshotQuery = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const serverSettings = yield* ServerSettingsService;

  const readSettingsForModelSelectionDecode = (operation: string) =>
    serverSettings.getSettings.pipe(
      Effect.mapError(toPersistenceSqlError(`${operation}:getSettings`)),
    );

  const decodeProjectionProjectRowsForCurrentSettings = (
    rows: ReadonlyArray<ProjectionProjectDbRowRaw>,
    operation: string,
  ) =>
    readSettingsForModelSelectionDecode(operation).pipe(
      Effect.flatMap((settings) => decodeProjectionProjectRows(rows, operation, settings)),
    );

  const decodeProjectionThreadRowsForCurrentSettings = <Row extends ProjectionThreadShellDbRowRaw>(
    rows: ReadonlyArray<Row>,
    operation: string,
  ) =>
    readSettingsForModelSelectionDecode(operation).pipe(
      Effect.flatMap((settings) => decodeProjectionThreadRows(rows, operation, settings)),
    );

  const decodeProjectionProjectOptionForCurrentSettings = (
    option: Option.Option<ProjectionProjectDbRowRaw>,
    operation: string,
  ) =>
    readSettingsForModelSelectionDecode(operation).pipe(
      Effect.flatMap((settings) => decodeProjectionProjectOption(option, operation, settings)),
    );

  const decodeProjectionThreadOptionForCurrentSettings = (
    option: Option.Option<ProjectionThreadDbRowRaw>,
    operation: string,
  ) =>
    readSettingsForModelSelectionDecode(operation).pipe(
      Effect.flatMap((settings) => decodeProjectionThreadOption(option, operation, settings)),
    );

  const {
    listSpaceRows,
    listProjectRows,
    listThreadRows,
    listThreadShellRows,
    listManagedWorktreeThreadRows,
    listActiveSnoozedThreadRows,
    listActiveUsageLimitRecoveryThreadRows,
    listStaleInFlightThreadIdRows,
    listThreadMessageRows,
    loadMessageSegments,
    listThreadProposedPlanRows,
    listThreadActivityRows,
    listCheckpointRevertLifecycleActivityRows,
    listPendingInteractionRows,
    listThreadSessionRows,
    listCheckpointRows,
    listLatestTurnRows,
    listProjectionStateRows,
    readEmptyProjectShellRepair,
    readThreadEventExists,
    readProjectionCounts,
    getActiveProjectRowByWorkspaceRoot,
    getSpaceRowById,
    getFirstActiveThreadIdByProject,
    getProjectRowById,
    listProjectRowsByIds,
    getAnyThreadIdRowById,
    getThreadRowById,
    getSyntheticSubagentParentThreadRow,
    listThreadMessageRowsByThread,
    listThreadProposedPlanRowsByThread,
    listRestartActivityRowsByThread,
    listThreadActivityRowsByThread,
    listThreadPreviewActivityRowsByThread,
    listPendingInteractionRowsByThread,
    listLatestThreadMessageActivityRows,
    countThreadMessageRows,
    listThreadRowsByIds,
    listBackgroundTaskActivityRowsByThreads,
    listLatestReplyRows,
    listThreadSessionRowsByThreads,
    listLatestTurnRowsByThreads,
    getThreadSessionRowByThread,
    getLatestTurnRowByThread,
    getThreadCheckpointContextThreadRow,
    listTurnRequestMessageRowsByThread,
    listCheckpointRowsByThread,
    getMaxCheckpointTurnCountRowByThread,
    getCheckpointRowByThreadTurn,
    listFileChangeActivityPayloadsByThread,
    listGeneratedImageActivityRowsByTurn,
    getFullThreadDiffContextRow,
    listThreadWebsiteActivities,
    listTaskLifecycleActivitiesByThreads,
    getLatestTurnByThreadId,
  } = createProjectionSnapshotSqlQueries(sql);

  const getSnapshot: ProjectionSnapshotQueryShape["getSnapshot"] = () =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const [
            spaceRows,
            projectRows,
            threadRows,
            messageRows,
            proposedPlanRows,
            activityRows,
            pendingInteractionRows,
            sessionRows,
            checkpointRows,
            latestTurnRows,
            stateRows,
          ] = yield* Effect.all([
            listSpaceRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getSnapshot:listSpaces:query",
                  "ProjectionSnapshotQuery.getSnapshot:listSpaces:decodeRows",
                ),
              ),
            ),
            listProjectRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getSnapshot:listProjects:query",
                  "ProjectionSnapshotQuery.getSnapshot:listProjects:decodeRows",
                ),
              ),
              Effect.flatMap((rows) =>
                decodeProjectionProjectRowsForCurrentSettings(
                  rows,
                  "ProjectionSnapshotQuery.getSnapshot:listProjects:decodeModelSelections",
                ),
              ),
            ),
            listThreadRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getSnapshot:listThreads:query",
                  "ProjectionSnapshotQuery.getSnapshot:listThreads:decodeRows",
                ),
              ),
              Effect.flatMap((rows) =>
                decodeProjectionThreadRowsForCurrentSettings(
                  rows,
                  "ProjectionSnapshotQuery.getSnapshot:listThreads:decodeModelSelections",
                ),
              ),
            ),
            listThreadMessageRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getSnapshot:listThreadMessages:query",
                  "ProjectionSnapshotQuery.getSnapshot:listThreadMessages:decodeRows",
                ),
              ),
            ),
            listThreadProposedPlanRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getSnapshot:listThreadProposedPlans:query",
                  "ProjectionSnapshotQuery.getSnapshot:listThreadProposedPlans:decodeRows",
                ),
              ),
            ),
            listThreadActivityRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getSnapshot:listThreadActivities:query",
                  "ProjectionSnapshotQuery.getSnapshot:listThreadActivities:decodeRows",
                ),
              ),
            ),
            listPendingInteractionRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getSnapshot:listPendingInteractions:query",
                  "ProjectionSnapshotQuery.getSnapshot:listPendingInteractions:decodeRows",
                ),
              ),
            ),
            listThreadSessionRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getSnapshot:listThreadSessions:query",
                  "ProjectionSnapshotQuery.getSnapshot:listThreadSessions:decodeRows",
                ),
              ),
            ),
            listCheckpointRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getSnapshot:listCheckpoints:query",
                  "ProjectionSnapshotQuery.getSnapshot:listCheckpoints:decodeRows",
                ),
              ),
            ),
            listLatestTurnRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getSnapshot:listLatestTurns:query",
                  "ProjectionSnapshotQuery.getSnapshot:listLatestTurns:decodeRows",
                ),
              ),
            ),
            listProjectionStateRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getSnapshot:listProjectionState:query",
                  "ProjectionSnapshotQuery.getSnapshot:listProjectionState:decodeRows",
                ),
              ),
            ),
          ]);

          const segmentRows = yield* loadMessageSegments(
            messageRows,
            "ProjectionSnapshotQuery.getSnapshot",
          );
          const messages = collectProjectedMessages(
            attachThreadMessageSegments(messageRows, segmentRows),
          );
          const proposedPlans = collectProjectedProposedPlans(proposedPlanRows);
          const activities = collectProjectedActivities(activityRows);
          const pendingInteractions = collectPendingInteractions(pendingInteractionRows);
          const checkpoints = collectProjectedCheckpoints(checkpointRows);
          const latestTurns = collectProjectedLatestTurns(latestTurnRows);
          const sessions = collectProjectedSessions(sessionRows);

          let updatedAt = collectBaseUpdatedAt({ spaceRows, projectRows, threadRows, stateRows });
          updatedAt = maxOptionalIso(updatedAt, messages.updatedAt);
          updatedAt = maxOptionalIso(updatedAt, proposedPlans.updatedAt);
          updatedAt = maxOptionalIso(updatedAt, activities.updatedAt);
          updatedAt = maxOptionalIso(updatedAt, pendingInteractions.updatedAt);
          updatedAt = maxOptionalIso(updatedAt, checkpoints.updatedAt);
          updatedAt = maxOptionalIso(updatedAt, latestTurns.updatedAt);
          updatedAt = maxOptionalIso(updatedAt, sessions.updatedAt);

          const projects: ReadonlyArray<OrchestrationProject> = projectRows.map(toProjectedProject);

          const threads: ReadonlyArray<OrchestrationThread> = threadRows.map((row) =>
            toProjectedThread({
              threadRow: row,
              latestTurn: latestTurns.byThread.get(row.threadId) ?? null,
              messages: messages.byThread.get(row.threadId) ?? [],
              proposedPlans: proposedPlans.byThread.get(row.threadId) ?? [],
              activities: activities.byThread.get(row.threadId) ?? [],
              pendingInteractions: pendingInteractions.byThread.get(row.threadId) ?? [],
              checkpoints: checkpoints.byThread.get(row.threadId) ?? [],
              session: sessions.byThread.get(row.threadId) ?? null,
            }),
          );

          const snapshot: OrchestrationReadModel = {
            snapshotSequence: yield* computeSnapshotSequence(stateRows),
            spaces: spaceRows.map(toProjectedSpace),
            projects,
            threads,
            updatedAt: updatedAt ?? new Date(0).toISOString(),
          };

          return snapshot;
        }),
      )
      .pipe(
        // Every constituent row and modelSelection was already schema-validated at
        // the SQL boundary above; skipping a redundant full-graph decodeReadModel
        // pass avoids walking thousands of messages and activities a second time.
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getSnapshot:query")(error);
        }),
      );

  const getCommandReadModel: ProjectionSnapshotQueryShape["getCommandReadModel"] = () =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const [
            spaceRows,
            projectRows,
            threadRows,
            proposedPlanRows,
            checkpointRevertActivityRows,
            sessionRows,
            latestTurnRows,
            stateRows,
          ] = yield* Effect.all([
            listSpaceRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getCommandReadModel:listSpaces:query",
                  "ProjectionSnapshotQuery.getCommandReadModel:listSpaces:decodeRows",
                ),
              ),
            ),
            listProjectRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getCommandReadModel:listProjects:query",
                  "ProjectionSnapshotQuery.getCommandReadModel:listProjects:decodeRows",
                ),
              ),
              Effect.flatMap((rows) =>
                decodeProjectionProjectRowsForCurrentSettings(
                  rows,
                  "ProjectionSnapshotQuery.getCommandReadModel:listProjects:decodeModelSelections",
                ),
              ),
            ),
            listThreadRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getCommandReadModel:listThreads:query",
                  "ProjectionSnapshotQuery.getCommandReadModel:listThreads:decodeRows",
                ),
              ),
              Effect.flatMap((rows) =>
                decodeProjectionThreadRowsForCurrentSettings(
                  rows,
                  "ProjectionSnapshotQuery.getCommandReadModel:listThreads:decodeModelSelections",
                ),
              ),
            ),
            listThreadProposedPlanRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getCommandReadModel:listThreadProposedPlans:query",
                  "ProjectionSnapshotQuery.getCommandReadModel:listThreadProposedPlans:decodeRows",
                ),
              ),
            ),
            listCheckpointRevertLifecycleActivityRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getCommandReadModel:listCheckpointRevertActivities:query",
                  "ProjectionSnapshotQuery.getCommandReadModel:listCheckpointRevertActivities:decodeRows",
                ),
              ),
            ),
            listThreadSessionRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getCommandReadModel:listThreadSessions:query",
                  "ProjectionSnapshotQuery.getCommandReadModel:listThreadSessions:decodeRows",
                ),
              ),
            ),
            listLatestTurnRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getCommandReadModel:listLatestTurns:query",
                  "ProjectionSnapshotQuery.getCommandReadModel:listLatestTurns:decodeRows",
                ),
              ),
            ),
            listProjectionStateRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getCommandReadModel:listProjectionState:query",
                  "ProjectionSnapshotQuery.getCommandReadModel:listProjectionState:decodeRows",
                ),
              ),
            ),
          ]);

          const proposedPlans = collectProjectedProposedPlans(proposedPlanRows);
          const checkpointRevertActivities = collectProjectedActivities(
            checkpointRevertActivityRows,
          );
          const sessions = collectProjectedSessions(sessionRows);
          const latestTurns = collectProjectedLatestTurns(latestTurnRows);

          let updatedAt = collectBaseUpdatedAt({ spaceRows, projectRows, threadRows, stateRows });
          updatedAt = maxOptionalIso(updatedAt, proposedPlans.updatedAt);
          updatedAt = maxOptionalIso(updatedAt, checkpointRevertActivities.updatedAt);
          updatedAt = maxOptionalIso(updatedAt, sessions.updatedAt);
          updatedAt = maxOptionalIso(updatedAt, latestTurns.updatedAt);

          const projects: ReadonlyArray<OrchestrationProject> = projectRows.map(toProjectedProject);

          const threads: ReadonlyArray<OrchestrationThread> = threadRows.map((row) =>
            toProjectedThread({
              threadRow: row,
              latestTurn: latestTurns.byThread.get(row.threadId) ?? null,
              messages: [],
              proposedPlans: proposedPlans.byThread.get(row.threadId) ?? [],
              activities: checkpointRevertActivities.byThread.get(row.threadId) ?? [],
              pendingInteractions: [],
              checkpoints: [],
              session: sessions.byThread.get(row.threadId) ?? null,
            }),
          );

          const readModel: OrchestrationReadModel = {
            snapshotSequence: yield* computeSnapshotSequence(stateRows),
            spaces: spaceRows.map(toProjectedSpace),
            projects,
            threads,
            updatedAt: updatedAt ?? new Date(0).toISOString(),
          };
          return readModel;
        }),
      )
      .pipe(
        // Every row and modelSelection was already schema-decoded at the SQL boundary above;
        // skipping a redundant full-graph decodeReadModel pass avoids ~50% of boot CPU.
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getCommandReadModel:query")(error);
        }),
      );

  const loadPendingBackgroundTaskCounts = (
    sessionRows: Iterable<Pick<ProjectionThreadSessionDbRow, "threadId" | "status">>,
    tracePrefix: string,
  ) => {
    const threadIds: ThreadId[] = [];
    for (const row of sessionRows) {
      if (canSessionFinishBackgroundTasks(row.status)) threadIds.push(row.threadId);
    }
    if (threadIds.length === 0) {
      return Effect.succeed(new Map<string, number>());
    }
    return listBackgroundTaskActivityRowsByThreads({ threadIds }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          `${tracePrefix}:listBackgroundTaskActivities:query`,
          `${tracePrefix}:listBackgroundTaskActivities:decodeRows`,
        ),
      ),
      Effect.map(countPendingBackgroundTasksByThread),
    );
  };

  const loadLatestReplyPreviews = (
    threadIds: ReadonlyArray<ThreadId> | null,
    tracePrefix: string,
  ) =>
    listLatestReplyRows({ threadIds }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          `${tracePrefix}:listLatestReplies:query`,
          `${tracePrefix}:listLatestReplies:decodeRows`,
        ),
      ),
      Effect.map(collectLatestReplyPreviews),
    );

  const toShellSnapshotError = (
    error: ProjectionRepositoryError | SqlError,
  ): ProjectionRepositoryError =>
    isPersistenceError(error)
      ? (error as ProjectionRepositoryError)
      : toPersistenceSqlError("ProjectionSnapshotQuery.getShellSnapshot:query")(error);

  const loadShellSnapshot: ProjectionSnapshotQueryShape["getShellSnapshot"] = (options) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const [spaceRows, projectRows, threadRows, sessionRows, latestTurnRows, stateRows] =
            yield* Effect.all([
              listSpaceRows(undefined).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getShellSnapshot:listSpaces:query",
                    "ProjectionSnapshotQuery.getShellSnapshot:listSpaces:decodeRows",
                  ),
                ),
              ),
              listProjectRows(undefined).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getShellSnapshot:listProjects:query",
                    "ProjectionSnapshotQuery.getShellSnapshot:listProjects:decodeRows",
                  ),
                ),
                Effect.flatMap((rows) =>
                  decodeProjectionProjectRowsForCurrentSettings(
                    rows,
                    "ProjectionSnapshotQuery.getShellSnapshot:listProjects:decodeModelSelections",
                  ),
                ),
              ),
              listThreadShellRows(undefined).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getShellSnapshot:listThreads:query",
                    "ProjectionSnapshotQuery.getShellSnapshot:listThreads:decodeRows",
                  ),
                ),
                Effect.flatMap((rows) =>
                  decodeProjectionThreadRowsForCurrentSettings(
                    rows,
                    "ProjectionSnapshotQuery.getShellSnapshot:listThreads:decodeModelSelections",
                  ),
                ),
              ),
              listThreadSessionRows(undefined).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getShellSnapshot:listThreadSessions:query",
                    "ProjectionSnapshotQuery.getShellSnapshot:listThreadSessions:decodeRows",
                  ),
                ),
              ),
              listLatestTurnRows(undefined).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getShellSnapshot:listLatestTurns:query",
                    "ProjectionSnapshotQuery.getShellSnapshot:listLatestTurns:decodeRows",
                  ),
                ),
              ),
              listProjectionStateRows(undefined).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getShellSnapshot:listProjectionState:query",
                    "ProjectionSnapshotQuery.getShellSnapshot:listProjectionState:decodeRows",
                  ),
                ),
              ),
            ]);

          const latestTurns = collectProjectedLatestTurns(latestTurnRows);
          const sessions = collectProjectedSessions(sessionRows);
          const liveThreadRows: ProjectionThreadShellDbRow[] = [];
          const liveThreadIds = new Set<ThreadId>();
          for (const row of threadRows) {
            if (row.deletedAt === null) {
              liveThreadRows.push(row);
              liveThreadIds.add(row.threadId);
            }
          }
          const pendingBackgroundTaskCounts = yield* loadPendingBackgroundTaskCounts(
            sessionRows.filter((row) => liveThreadIds.has(row.threadId)),
            "ProjectionSnapshotQuery.getShellSnapshot",
          );
          const latestReplyPreviews = options?.includeLatestReplyPreview
            ? yield* loadLatestReplyPreviews(null, "ProjectionSnapshotQuery.getShellSnapshot")
            : EMPTY_LATEST_REPLY_PREVIEWS;

          let updatedAt = collectBaseUpdatedAt({ spaceRows, projectRows, threadRows, stateRows });
          updatedAt = maxOptionalIso(updatedAt, latestTurns.updatedAt);
          updatedAt = maxOptionalIso(updatedAt, sessions.updatedAt);

          const hasLiveThreads = liveThreadRows.length > 0;
          const shellIsEmpty =
            !projectRows.some((row) => row.deletedAt === null) && !hasLiveThreads;
          const requiresEmptyProjectShellRepair = shellIsEmpty
            ? yield* readEmptyProjectShellRepair(undefined).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getShellSnapshot:emptyProjectShellRepair:query",
                    "ProjectionSnapshotQuery.getShellSnapshot:emptyProjectShellRepair:decodeRow",
                  ),
                ),
                Effect.map((row) => row.required > 0),
              )
            : false;

          const emptyThreadShellVerified = options?.verifyEmptyThreads
            ? !hasLiveThreads &&
              !requiresEmptyProjectShellRepair &&
              (yield* readThreadEventExists(undefined).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getShellSnapshot:threadEventExists:query",
                    "ProjectionSnapshotQuery.getShellSnapshot:threadEventExists:decodeRow",
                  ),
                ),
                Effect.map((row) => row.exists === 0),
              ))
            : undefined;

          const snapshot: OrchestrationShellSnapshot = {
            snapshotSequence: yield* computeSnapshotSequence(stateRows),
            requiresEmptyProjectShellRepair,
            ...(emptyThreadShellVerified === undefined ? {} : { emptyThreadShellVerified }),
            spaces: spaceRows.filter((row) => row.deletedAt === null).map(toProjectedSpaceShell),
            projects: projectRows
              .filter((row) => row.deletedAt === null)
              .map((row) => toProjectedProjectShell(row)),
            threads: liveThreadRows.map((row) =>
              toProjectedThreadShellFromStoredSummary({
                threadRow: row,
                latestTurn: latestTurns.byThread.get(row.threadId) ?? null,
                session: sessions.byThread.get(row.threadId) ?? null,
                pendingBackgroundTaskCount: pendingBackgroundTaskCounts.get(row.threadId) ?? 0,
                latestReplyPreview: latestReplyPreviews.get(row.threadId),
              }),
            ),
            updatedAt: updatedAt ?? new Date(0).toISOString(),
          };

          return snapshot;
        }),
      )
      .pipe(Effect.mapError(toShellSnapshotError));

  // Shell snapshots are memoized per process on a projection revision; every input is covered, see the shellWriters test.
  const shellSnapshotMemoAvailable = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS "count" FROM sqlite_master
    WHERE type = 'trigger' AND name IN ${sql.in(SHELL_SNAPSHOT_REVISION_TRIGGERS)}
  `.pipe(
    Effect.map((rows) => Number(rows[0]?.count ?? 0) === SHELL_SNAPSHOT_REVISION_TRIGGERS.length),
    Effect.orElseSucceed(() => false),
  );
  if (!shellSnapshotMemoAvailable) {
    yield* Effect.logWarning(
      "shell snapshot memo disabled: the shell_snapshot_revision triggers are missing",
    );
  }

  const emptyShellSnapshotMemoSlots: ShellSnapshotMemoState["slots"] = {
    plain: null,
    preview: null,
  };
  const shellSnapshotMemoRef = yield* Ref.make<ShellSnapshotMemoState>({
    generation: 0,
    suspensions: 0,
    slots: emptyShellSnapshotMemoSlots,
  });

  const invalidatedShellSnapshotMemo = (
    state: ShellSnapshotMemoState,
    suspensionDelta: number,
  ): ShellSnapshotMemoState => ({
    generation: state.generation + 1,
    suspensions: state.suspensions + suspensionDelta,
    slots: emptyShellSnapshotMemoSlots,
  });

  const invalidateShellSnapshotMemo: NonNullable<
    ProjectionSnapshotQueryShape["invalidateShellSnapshotMemo"]
  > = () => Ref.update(shellSnapshotMemoRef, (state) => invalidatedShellSnapshotMemo(state, 0));

  const withShellSnapshotMemoSuspended: NonNullable<
    ProjectionSnapshotQueryShape["withShellSnapshotMemoSuspended"]
  > = (effect) =>
    Effect.acquireUseRelease(
      Ref.update(shellSnapshotMemoRef, (state) => invalidatedShellSnapshotMemo(state, 1)),
      () => effect,
      () => Ref.update(shellSnapshotMemoRef, (state) => invalidatedShellSnapshotMemo(state, -1)),
    );

  const readShellSnapshotSettingsRevision = serverSettings.getSnapshot.pipe(
    Effect.map((settings) => settings.revision),
  );

  const readShellSnapshotMemoKey = (generation: number, settingsRevision: number) =>
    sql.unsafe<{ revision: string | null }>(SHELL_SNAPSHOT_REVISION_SQL).pipe(
      Effect.map((rows) => `${generation}:${settingsRevision}:${rows[0]?.revision ?? ""}`),
      Effect.option,
    );

  const getShellSnapshot: ProjectionSnapshotQueryShape["getShellSnapshot"] = (options) =>
    Effect.gen(function* () {
      if (!shellSnapshotMemoAvailable) {
        return yield* loadShellSnapshot(options);
      }
      // Inside a caller's transaction reads see uncommitted writes that can roll back and leave a cursor value a later event reuses.
      if (Option.isSome(yield* Effect.serviceOption(SqlClient.TransactionConnection))) {
        return yield* loadShellSnapshot(options);
      }
      // Read before the key: an invalidation that lands during the load changes it.
      const { generation, suspensions } = yield* Ref.get(shellSnapshotMemoRef);
      if (suspensions > 0) {
        return yield* loadShellSnapshot(options);
      }
      const settingsRevision = yield* Effect.option(readShellSnapshotSettingsRevision);
      if (Option.isNone(settingsRevision)) {
        return yield* loadShellSnapshot(options);
      }
      const verifiesEmptyThreads = options?.verifyEmptyThreads === true;
      const variant: ShellSnapshotMemoVariant =
        options?.includeLatestReplyPreview === true ? "preview" : "plain";
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const key = yield* readShellSnapshotMemoKey(generation, settingsRevision.value);
            const state = yield* Ref.get(shellSnapshotMemoRef);
            const memoized = state.slots[variant];
            if (
              Option.isSome(key) &&
              memoized !== null &&
              memoized.key === key.value &&
              isServableShellSnapshotMemo(state, generation)
            ) {
              return verifiesEmptyThreads
                ? withEmptyThreadProof(memoized.snapshot)
                : memoized.snapshot;
            }
            const snapshot = yield* loadShellSnapshot(options);
            if (Option.isNone(key) || snapshot.threads.length === 0) {
              return snapshot;
            }
            const settingsRevisionAfter = yield* Effect.option(readShellSnapshotSettingsRevision);
            if (
              Option.isNone(settingsRevisionAfter) ||
              settingsRevisionAfter.value !== settingsRevision.value
            ) {
              return snapshot;
            }
            const entry = { key: key.value, snapshot: withoutEmptyThreadProof(snapshot) };
            yield* Ref.update(shellSnapshotMemoRef, (current) =>
              isServableShellSnapshotMemo(current, generation)
                ? { ...current, slots: { ...current.slots, [variant]: entry } }
                : current,
            );
            return snapshot;
          }),
        )
        .pipe(Effect.mapError(toShellSnapshotError));
    });

  const listStaleInFlightThreadIds: ProjectionSnapshotQueryShape["listStaleInFlightThreadIds"] = (
    input,
  ) =>
    listStaleInFlightThreadIdRows({ ...input, after: null }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.listStaleInFlightThreadIds:query",
          "ProjectionSnapshotQuery.listStaleInFlightThreadIds:decodeRows",
        ),
      ),
      Effect.map((rows) => rows.map((row) => row.threadId)),
    );

  const listStaleInFlightThreadPage: ProjectionSnapshotQueryShape["listStaleInFlightThreadPage"] = (
    input,
  ) =>
    listStaleInFlightThreadIdRows({ ...input, after: input.after ?? null }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.listStaleInFlightThreadPage:query",
          "ProjectionSnapshotQuery.listStaleInFlightThreadPage:decodeRows",
        ),
      ),
      Effect.map((rows) => ({
        threadIds: rows.map((row) => row.threadId),
        nextCursor: rows.at(-1) ?? null,
      })),
    );

  const listManagedWorktreeThreads: ProjectionSnapshotQueryShape["listManagedWorktreeThreads"] =
    () =>
      listManagedWorktreeThreadRows(undefined).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.listManagedWorktreeThreads:query",
            "ProjectionSnapshotQuery.listManagedWorktreeThreads:decodeRows",
          ),
        ),
        Effect.map((rows) =>
          rows.map(
            (row): ProjectionManagedWorktreeThread => ({
              id: row.threadId,
              archivedAt: row.archivedAt ?? null,
              deletedAt: row.deletedAt ?? null,
              worktreePath: row.worktreePath ?? null,
              associatedWorktreePath: row.associatedWorktreePath ?? null,
            }),
          ),
        ),
      );

  const getCounts: ProjectionSnapshotQueryShape["getCounts"] = () =>
    readProjectionCounts(undefined).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getCounts:query",
          "ProjectionSnapshotQuery.getCounts:decodeRow",
        ),
      ),
      Effect.map(
        (row): ProjectionSnapshotCounts => ({
          projectCount: row.projectCount,
          threadCount: row.threadCount,
        }),
      ),
    );

  const getSnapshotSequence: ProjectionSnapshotQueryShape["getSnapshotSequence"] = () =>
    listProjectionStateRows(undefined).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getSnapshotSequence:query",
          "ProjectionSnapshotQuery.getSnapshotSequence:decodeRows",
        ),
      ),
      Effect.flatMap((stateRows) =>
        computeSnapshotSequence(stateRows).pipe(
          Effect.map((snapshotSequence): ProjectionSnapshotSequence => ({ snapshotSequence })),
        ),
      ),
    );

  const getActiveProjectByWorkspaceRoot: ProjectionSnapshotQueryShape["getActiveProjectByWorkspaceRoot"] =
    (workspaceRoot) =>
      getActiveProjectRowByWorkspaceRoot({ workspaceRoot }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getActiveProjectByWorkspaceRoot:query",
            "ProjectionSnapshotQuery.getActiveProjectByWorkspaceRoot:decodeRow",
          ),
        ),
        Effect.flatMap((option) =>
          decodeProjectionProjectOptionForCurrentSettings(
            option,
            "ProjectionSnapshotQuery.getActiveProjectByWorkspaceRoot:decodeModelSelection",
          ),
        ),
        Effect.map((option) =>
          Option.map(
            option,
            (row): OrchestrationProject => ({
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
            }),
          ),
        ),
      );

  const getProjectShellById: ProjectionSnapshotQueryShape["getProjectShellById"] = (projectId) =>
    getProjectRowById({ projectId }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getProjectShellById:query",
          "ProjectionSnapshotQuery.getProjectShellById:decodeRow",
        ),
      ),
      Effect.flatMap((option) =>
        decodeProjectionProjectOptionForCurrentSettings(
          option,
          "ProjectionSnapshotQuery.getProjectShellById:decodeModelSelection",
        ),
      ),
      Effect.map((option) => Option.map(option, (row) => toProjectedProjectShell(row))),
    );

  const getProjectShellsByIds: ProjectionSnapshotQueryShape["getProjectShellsByIds"] = (
    projectIds,
  ) => {
    if (projectIds.length === 0) {
      return Effect.succeed([]);
    }
    return listProjectRowsByIds({ projectIds: [...projectIds] }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getProjectShellsByIds:query",
          "ProjectionSnapshotQuery.getProjectShellsByIds:decodeRow",
        ),
      ),
      Effect.flatMap((rows) =>
        decodeProjectionProjectRows(
          rows,
          "ProjectionSnapshotQuery.getProjectShellsByIds:decodeModelSelection",
        ),
      ),
      Effect.map((rows) => rows.map(toProjectedProjectShell)),
    );
  };

  const getSpaceShellById: ProjectionSnapshotQueryShape["getSpaceShellById"] = (spaceId) =>
    getSpaceRowById({ spaceId }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getSpaceShellById:query",
          "ProjectionSnapshotQuery.getSpaceShellById:decodeRow",
        ),
      ),
      Effect.map(Option.map(toProjectedSpaceShell)),
    );

  const getFirstActiveThreadIdByProjectId: ProjectionSnapshotQueryShape["getFirstActiveThreadIdByProjectId"] =
    (projectId) =>
      getFirstActiveThreadIdByProject({ projectId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getFirstActiveThreadIdByProjectId:query",
            "ProjectionSnapshotQuery.getFirstActiveThreadIdByProjectId:decodeRow",
          ),
        ),
        Effect.map(Option.map((row) => row.threadId)),
      );

  const getThreadCheckpointContext: ProjectionSnapshotQueryShape["getThreadCheckpointContext"] = (
    threadId,
    options,
  ) =>
    Effect.gen(function* () {
      const threadRow = yield* getThreadCheckpointContextThreadRow({ threadId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadCheckpointContext:getThread:query",
            "ProjectionSnapshotQuery.getThreadCheckpointContext:getThread:decodeRow",
          ),
        ),
      );
      if (Option.isNone(threadRow)) {
        return Option.none<ProjectionThreadCheckpointContext>();
      }

      const checkpointRows = yield* listCheckpointRowsByThread({
        threadId,
        includeLiveCheckpoints: options?.includeLiveCheckpoints ?? false,
      }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadCheckpointContext:listCheckpoints:query",
            "ProjectionSnapshotQuery.getThreadCheckpointContext:listCheckpoints:decodeRows",
          ),
        ),
      );
      const fileChangeActivityPayloads = options?.includeFileChangeActivityPayloads
        ? yield* listFileChangeActivityPayloadsByThread({ threadId }).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getThreadCheckpointContext:listFileChangeActivities:query",
                "ProjectionSnapshotQuery.getThreadCheckpointContext:listFileChangeActivities:decodeRows",
              ),
            ),
            Effect.map((rows) => rows.map((row) => row.payload)),
          )
        : undefined;

      return Option.some({
        threadId: threadRow.value.threadId,
        projectId: threadRow.value.projectId,
        projectKind: threadRow.value.projectKind,
        workspaceRoot: threadRow.value.workspaceRoot,
        envMode: threadRow.value.envMode,
        worktreePath: threadRow.value.worktreePath,
        workingDirectory: threadRow.value.workingDirectory,
        checkpoints: checkpointRows.map(toCheckpointSummary),
        ...(fileChangeActivityPayloads ? { fileChangeActivityPayloads } : {}),
      });
    });

  const getThreadTurnDiffContext: ProjectionSnapshotQueryShape["getThreadTurnDiffContext"] = (
    threadId,
    turnId,
  ) =>
    Effect.gen(function* () {
      const threadRow = yield* getThreadCheckpointContextThreadRow({ threadId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadTurnDiffContext:getThread:query",
            "ProjectionSnapshotQuery.getThreadTurnDiffContext:getThread:decodeRow",
          ),
        ),
      );
      if (Option.isNone(threadRow)) {
        return Option.none<ProjectionThreadTurnDiffContext>();
      }
      const maxRow = yield* getMaxCheckpointTurnCountRowByThread({ threadId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadTurnDiffContext:maxCheckpointTurnCount:query",
            "ProjectionSnapshotQuery.getThreadTurnDiffContext:maxCheckpointTurnCount:decodeRow",
          ),
        ),
      );
      const checkpointRow = yield* getCheckpointRowByThreadTurn({ threadId, turnId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadTurnDiffContext:getCheckpoint:query",
            "ProjectionSnapshotQuery.getThreadTurnDiffContext:getCheckpoint:decodeRow",
          ),
        ),
      );
      return Option.some({
        maxCheckpointTurnCount: maxRow.maxCheckpointTurnCount ?? 0,
        checkpoint: Option.isSome(checkpointRow) ? toCheckpointSummary(checkpointRow.value) : null,
      });
    });

  const listGeneratedImageActivitiesByTurn: ProjectionSnapshotQueryShape["listGeneratedImageActivitiesByTurn"] =
    (threadId, turnId) =>
      listGeneratedImageActivityRowsByTurn({ threadId, turnId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.listGeneratedImageActivitiesByTurn:query",
            "ProjectionSnapshotQuery.listGeneratedImageActivitiesByTurn:decodeRows",
          ),
        ),
        Effect.map(
          (rows): ReadonlyArray<ProjectionGeneratedImageActivityRecord> =>
            rows.map((row) => ({ kind: row.kind, payload: row.payload })),
        ),
      );

  const getFullThreadDiffContext: ProjectionSnapshotQueryShape["getFullThreadDiffContext"] = (
    threadId,
    toTurnCount,
  ) =>
    Effect.gen(function* () {
      const row = yield* getFullThreadDiffContextRow({
        threadId,
        checkpointTurnCount: toTurnCount,
      }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getFullThreadDiffContext:query",
            "ProjectionSnapshotQuery.getFullThreadDiffContext:decodeRow",
          ),
        ),
      );
      if (Option.isNone(row)) {
        return Option.none<ProjectionFullThreadDiffContext>();
      }

      return Option.some({
        threadId: row.value.threadId,
        projectId: row.value.projectId,
        projectKind: row.value.projectKind,
        workspaceRoot: row.value.workspaceRoot,
        envMode: row.value.envMode,
        worktreePath: row.value.worktreePath,
        workingDirectory: row.value.workingDirectory,
        latestCheckpointTurnCount: row.value.latestCheckpointTurnCount ?? 0,
        baselineCheckpointRef: row.value.baselineCheckpointRef,
        toCheckpointRef: row.value.toCheckpointRef,
      });
    });

  const threadIdExistsIncludingDeleted: ProjectionSnapshotQueryShape["threadIdExistsIncludingDeleted"] =
    (threadId) =>
      getAnyThreadIdRowById({ threadId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.threadIdExistsIncludingDeleted:query",
            "ProjectionSnapshotQuery.threadIdExistsIncludingDeleted:decodeRow",
          ),
        ),
        Effect.map(Option.isSome),
      );

  const loadThreadShell = (
    threadId: ThreadId,
    tracePrefix: string,
    options?: Pick<ProjectionThreadShellReadOptions, "includeLatestReplyPreview">,
  ) =>
    Effect.gen(function* () {
      const threadRow = yield* getThreadRowById({ threadId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            `${tracePrefix}:getThread:query`,
            `${tracePrefix}:getThread:decodeRow`,
          ),
        ),
        Effect.flatMap((option) =>
          decodeProjectionThreadOptionForCurrentSettings(
            option,
            `${tracePrefix}:getThread:decodeModelSelection`,
          ),
        ),
      );
      if (Option.isNone(threadRow)) {
        return Option.none<OrchestrationThreadShell>();
      }

      const [latestTurnRow, sessionRow] = yield* Effect.all([
        getLatestTurnRowByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `${tracePrefix}:getLatestTurn:query`,
              `${tracePrefix}:getLatestTurn:decodeRow`,
            ),
          ),
        ),
        getThreadSessionRowByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `${tracePrefix}:getSession:query`,
              `${tracePrefix}:getSession:decodeRow`,
            ),
          ),
        ),
      ]);

      const pendingBackgroundTaskCounts = yield* loadPendingBackgroundTaskCounts(
        Option.toArray(sessionRow),
        tracePrefix,
      );
      const latestReplyPreviews = options?.includeLatestReplyPreview
        ? yield* loadLatestReplyPreviews([threadId], tracePrefix)
        : EMPTY_LATEST_REPLY_PREVIEWS;

      return Option.some(
        toProjectedThreadShellFromStoredSummary({
          threadRow: threadRow.value,
          latestTurn: Option.match(latestTurnRow, {
            onNone: () => null,
            onSome: (row) => toProjectedLatestTurn(row),
          }),
          session: Option.match(sessionRow, {
            onNone: () => null,
            onSome: (row) => toProjectedSession(row),
          }),
          pendingBackgroundTaskCount: pendingBackgroundTaskCounts.get(threadId) ?? 0,
          latestReplyPreview: latestReplyPreviews.get(threadId),
        }),
      );
    });

  const getThreadShellsByIds: ProjectionSnapshotQueryShape["getThreadShellsByIds"] = (
    threadIds,
    options,
  ) => {
    const tracePrefix = "ProjectionSnapshotQuery.getThreadShellsByIds";
    const uniqueThreadIds = [...new Set(threadIds)];
    if (uniqueThreadIds.length === 0) {
      return Effect.succeed([]);
    }
    return sql
      .withTransaction(
        Effect.gen(function* () {
          const [threadRows, latestTurnRows, sessionRows, messageActivityRows] = yield* Effect.all([
            listThreadRowsByIds({ threadIds: uniqueThreadIds }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  `${tracePrefix}:listThreads:query`,
                  `${tracePrefix}:listThreads:decodeRows`,
                ),
              ),
              Effect.flatMap((rows) =>
                decodeProjectionThreadRowsForCurrentSettings(
                  rows,
                  `${tracePrefix}:listThreads:decodeModelSelections`,
                ),
              ),
            ),
            listLatestTurnRowsByThreads({ threadIds: uniqueThreadIds }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  `${tracePrefix}:listLatestTurns:query`,
                  `${tracePrefix}:listLatestTurns:decodeRows`,
                ),
              ),
            ),
            listThreadSessionRowsByThreads({ threadIds: uniqueThreadIds }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  `${tracePrefix}:listSessions:query`,
                  `${tracePrefix}:listSessions:decodeRows`,
                ),
              ),
            ),
            options?.includeLatestMessageActivity === true
              ? listLatestThreadMessageActivityRows({ threadIds: uniqueThreadIds }).pipe(
                  Effect.mapError(
                    toPersistenceSqlOrDecodeError(
                      `${tracePrefix}:listLatestMessageActivity:query`,
                      `${tracePrefix}:listLatestMessageActivity:decodeRows`,
                    ),
                  ),
                )
              : Effect.succeed([]),
          ]);
          const latestTurnByThread = new Map(
            latestTurnRows.map((row) => [row.threadId, toProjectedLatestTurn(row)] as const),
          );
          const sessionByThread = new Map(
            sessionRows.map((row) => [row.threadId, toProjectedSession(row)] as const),
          );
          const messageActivityByThread = new Map(
            messageActivityRows.map((row) => [row.threadId, row.updatedAt] as const),
          );
          const pendingBackgroundTaskCounts = yield* loadPendingBackgroundTaskCounts(
            sessionRows,
            tracePrefix,
          );
          const latestReplyPreviews = options?.includeLatestReplyPreview
            ? yield* loadLatestReplyPreviews(uniqueThreadIds, tracePrefix)
            : EMPTY_LATEST_REPLY_PREVIEWS;
          return threadRows.map((threadRow) => {
            const thread = toProjectedThreadShellFromStoredSummary({
              threadRow,
              latestTurn: latestTurnByThread.get(threadRow.threadId) ?? null,
              session: sessionByThread.get(threadRow.threadId) ?? null,
              pendingBackgroundTaskCount: pendingBackgroundTaskCounts.get(threadRow.threadId) ?? 0,
              latestReplyPreview: latestReplyPreviews.get(threadRow.threadId),
            });
            const messageActivityAt = messageActivityByThread.get(threadRow.threadId);
            return messageActivityAt === undefined
              ? thread
              : Object.assign(thread, { updatedAt: maxIso(thread.updatedAt, messageActivityAt) });
          });
        }),
      )
      .pipe(
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError(`${tracePrefix}:query`)(error);
        }),
      );
  };

  const getThreadShellById: ProjectionSnapshotQueryShape["getThreadShellById"] = (
    threadId,
    options,
  ) =>
    options?.includeLatestMessageActivity === true
      ? getThreadShellsByIds([threadId], options).pipe(
          Effect.map((threads) => Option.fromNullishOr(threads[0])),
        )
      : sql
          .withTransaction(
            loadThreadShell(threadId, "ProjectionSnapshotQuery.getThreadShellById", options),
          )
          .pipe(
            Effect.mapError((error) => {
              if (isPersistenceError(error)) {
                return error;
              }
              return toPersistenceSqlError("ProjectionSnapshotQuery.getThreadShellById:query")(
                error,
              );
            }),
          );

  const findSyntheticSubagentParentThread: ProjectionSnapshotQueryShape["findSyntheticSubagentParentThread"] =
    (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const parentRow = yield* getSyntheticSubagentParentThreadRow({ threadId }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.findSyntheticSubagentParentThread:getThread:query",
                  "ProjectionSnapshotQuery.findSyntheticSubagentParentThread:getThread:decodeRow",
                ),
              ),
              Effect.flatMap((option) =>
                decodeProjectionThreadOptionForCurrentSettings(
                  option,
                  "ProjectionSnapshotQuery.findSyntheticSubagentParentThread:getThread:decodeModelSelection",
                ),
              ),
            );
            if (Option.isNone(parentRow)) {
              return Option.none<OrchestrationThreadShell>();
            }
            return yield* loadThreadShell(
              parentRow.value.threadId,
              "ProjectionSnapshotQuery.findSyntheticSubagentParentThread",
            );
          }),
        )
        .pipe(
          Effect.mapError((error) => {
            if (isPersistenceError(error)) {
              return error;
            }
            return toPersistenceSqlError(
              "ProjectionSnapshotQuery.findSyntheticSubagentParentThread:query",
            )(error);
          }),
        );

  // Returns the raw projected thread so the CPU-bound decode runs outside the SQL transaction, which blocks the shared connection.
  const loadThreadDetailRaw = (
    threadId: ThreadId,
    options: {
      readonly messageLimit: number | null;
      readonly activityLimit?: number;
      readonly tracePrefix: string;
      readonly linkTurnRequests?: boolean;
      readonly detailScope?: "without-activities" | "restart";
      readonly includeLiveCheckpoints?: boolean;
    } = {
      messageLimit: MAX_THREAD_MESSAGES,
      tracePrefix: "ProjectionSnapshotQuery.getThreadDetailById",
    },
  ) =>
    Effect.gen(function* () {
      const threadRow = yield* getThreadRowById({ threadId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            `${options.tracePrefix}:getThread:query`,
            `${options.tracePrefix}:getThread:decodeRow`,
          ),
        ),
        Effect.flatMap((option) =>
          decodeProjectionThreadOptionForCurrentSettings(
            option,
            `${options.tracePrefix}:getThread:decodeModelSelection`,
          ),
        ),
      );
      if (Option.isNone(threadRow)) {
        return Option.none<ReturnType<typeof toProjectedThread>>();
      }

      const [
        messageRows,
        proposedPlanRows,
        activityRows,
        pendingInteractionRows,
        checkpointRows,
        latestTurnRow,
        sessionRow,
        turnRequestMessageRows,
      ] = yield* Effect.all([
        listThreadMessageRowsByThread({
          threadId,
          maxMessages: options.messageLimit,
          streamingAssistantsOnly: options.detailScope === "restart",
        }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `${options.tracePrefix}:listMessages:query`,
              `${options.tracePrefix}:listMessages:decodeRows`,
            ),
          ),
        ),
        listThreadProposedPlanRowsByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `${options.tracePrefix}:listPlans:query`,
              `${options.tracePrefix}:listPlans:decodeRows`,
            ),
          ),
        ),
        options.detailScope === "without-activities"
          ? Effect.succeed([])
          : options.activityLimit !== undefined
            ? listThreadPreviewActivityRowsByThread({
                threadId,
                maxActivities: options.activityLimit,
              }).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    `${options.tracePrefix}:listActivities:query`,
                    `${options.tracePrefix}:listActivities:decodeRows`,
                  ),
                ),
              )
            : (options.detailScope === "restart"
                ? listRestartActivityRowsByThread
                : listThreadActivityRowsByThread)({ threadId }).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    `${options.tracePrefix}:listActivities:query`,
                    `${options.tracePrefix}:listActivities:decodeRows`,
                  ),
                ),
              ),
        listPendingInteractionRowsByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `${options.tracePrefix}:listPendingInteractions:query`,
              `${options.tracePrefix}:listPendingInteractions:decodeRows`,
            ),
          ),
        ),
        listCheckpointRowsByThread({
          threadId,
          includeLiveCheckpoints: options.includeLiveCheckpoints,
        }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `${options.tracePrefix}:listCheckpoints:query`,
              `${options.tracePrefix}:listCheckpoints:decodeRows`,
            ),
          ),
        ),
        getLatestTurnRowByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `${options.tracePrefix}:getLatestTurn:query`,
              `${options.tracePrefix}:getLatestTurn:decodeRow`,
            ),
          ),
        ),
        getThreadSessionRowByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `${options.tracePrefix}:getSession:query`,
              `${options.tracePrefix}:getSession:decodeRow`,
            ),
          ),
        ),
        options.linkTurnRequests === true
          ? listTurnRequestMessageRowsByThread({ threadId }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  `${options.tracePrefix}:listTurnRequestMessages:query`,
                  `${options.tracePrefix}:listTurnRequestMessages:decodeRows`,
                ),
              ),
            )
          : Effect.succeed([]),
      ]);

      const segmentRows = yield* loadMessageSegments(messageRows, options.tracePrefix);
      const requestedTurnIdByMessageId = new Map(
        turnRequestMessageRows.map((row) => [row.messageId, row.turnId] as const),
      );
      const thread = toProjectedThread({
        threadRow: threadRow.value,
        latestTurn: Option.match(latestTurnRow, {
          onNone: () => null,
          onSome: (row) => toProjectedLatestTurn(row),
        }),
        messages: attachThreadMessageSegments(messageRows, segmentRows).map((row) =>
          withRequestedTurnId(
            orchestrationMessageFromProjectionRow(row),
            requestedTurnIdByMessageId,
          ),
        ),
        proposedPlans: proposedPlanRows.map((row) => toProjectedProposedPlan(row)),
        activities: activityRows.map((row) => toProjectedActivity(row)),
        pendingInteractions: pendingInteractionRows,
        checkpoints: checkpointRows.map(toProjectedCheckpoint),
        session: Option.match(sessionRow, {
          onNone: () => null,
          onSome: (row) => toProjectedSession(row),
        }),
      });

      return Option.some(thread);
    });

  // Rows are already validated by their SqlSchema decoders, so skip a redundant whole-thread re-decode.
  const readThreadDetail = (
    threadId: ThreadId,
    options: {
      readonly messageLimit: number | null;
      readonly tracePrefix: string;
      readonly detailScope?: "without-activities" | "restart";
    },
  ) =>
    sql.withTransaction(loadThreadDetailRaw(threadId, options)).pipe(
      Effect.mapError((error) => {
        if (isPersistenceError(error)) {
          return error;
        }
        return toPersistenceSqlError(`${options.tracePrefix}:query`)(error);
      }),
    );

  const getThreadMentionContextById: ProjectionSnapshotQueryShape["getThreadMentionContextById"] = (
    threadId,
    options,
  ) => {
    const tracePrefix = "ProjectionSnapshotQuery.getThreadMentionContextById";
    return sql
      .withTransaction(
        Effect.gen(function* () {
          const threadRow = yield* getThreadRowById({ threadId }).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                `${tracePrefix}:getThread:query`,
                `${tracePrefix}:getThread:decodeRow`,
              ),
            ),
            Effect.flatMap((option) =>
              decodeProjectionThreadOptionForCurrentSettings(
                option,
                `${tracePrefix}:getThread:decodeModelSelection`,
              ),
            ),
          );
          if (Option.isNone(threadRow)) {
            return Option.none<OrchestrationThreadMentionContext>();
          }
          const [messageRows, messageCount] = yield* Effect.all([
            listThreadMessageRowsByThread({
              threadId,
              maxMessages: options.messageLimit,
            }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  `${tracePrefix}:listMessages:query`,
                  `${tracePrefix}:listMessages:decodeRows`,
                ),
              ),
            ),
            countThreadMessageRows({ threadId }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  `${tracePrefix}:countMessages:query`,
                  `${tracePrefix}:countMessages:decodeRow`,
                ),
              ),
            ),
          ]);
          const segmentRows = yield* loadMessageSegments(messageRows, tracePrefix);
          return Option.some<OrchestrationThreadMentionContext>({
            id: threadRow.value.threadId,
            title: threadRow.value.title,
            modelSelection: threadRow.value.modelSelection,
            messages: attachThreadMessageSegments(messageRows, segmentRows).map(
              orchestrationMessageFromProjectionRow,
            ),
            totalMessageCount: Math.min(messageCount.count, MAX_THREAD_MESSAGES),
          });
        }),
      )
      .pipe(
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError(`${tracePrefix}:query`)(error);
        }),
      );
  };

  const getThreadDetailById: ProjectionSnapshotQueryShape["getThreadDetailById"] = (threadId) =>
    readThreadDetail(threadId, {
      messageLimit: MAX_THREAD_MESSAGES,
      tracePrefix: "ProjectionSnapshotQuery.getThreadDetailById",
    });

  const getThreadRestartContextById: ProjectionSnapshotQueryShape["getThreadRestartContextById"] = (
    threadId,
  ) =>
    readThreadDetail(threadId, {
      messageLimit: MAX_THREAD_MESSAGES,
      tracePrefix: "ProjectionSnapshotQuery.getThreadRestartContextById",
      detailScope: "restart",
    });

  const getThreadDetailWithoutActivitiesById: ProjectionSnapshotQueryShape["getThreadDetailWithoutActivitiesById"] =
    (threadId) =>
      readThreadDetail(threadId, {
        messageLimit: MAX_THREAD_MESSAGES,
        tracePrefix: "ProjectionSnapshotQuery.getThreadDetailWithoutActivitiesById",
        detailScope: "without-activities",
      }).pipe(
        Effect.map(
          Option.map(
            ({ activities: _activities, ...thread }): OrchestrationThreadWithoutActivities =>
              thread,
          ),
        ),
      );

  const getThreadDetailForExportById: ProjectionSnapshotQueryShape["getThreadDetailForExportById"] =
    (threadId) =>
      readThreadDetail(threadId, {
        messageLimit: null,
        tracePrefix: "ProjectionSnapshotQuery.getThreadDetailForExportById",
      });

  const readThreadForRemoteHandoff: ProjectionSnapshotQueryShape["readThreadForRemoteHandoff"] = (
    threadId,
  ) => {
    const trace = "ProjectionSnapshotQuery.readThreadForRemoteHandoff";
    return sql
      .withTransaction(
        Effect.gen(function* () {
          const row = yield* getThreadRowById({ threadId }).pipe(
            Effect.flatMap((option) =>
              decodeProjectionThreadOptionForCurrentSettings(option, trace),
            ),
          );
          if (Option.isNone(row)) return { status: "missing" } as const;
          const [latestTurn, session, [state], [size]] = yield* Effect.all([
            getLatestTurnRowByThread({ threadId }),
            getThreadSessionRowByThread({ threadId }),
            sql<{ readonly busy: number }>`
              SELECT (
                EXISTS(SELECT 1 FROM provider_session_runtime AS runtime WHERE thread_id = ${threadId}
                  AND json_extract(runtime_payload_json, '$.activeTurnId') IS NOT NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM projection_turns AS turn WHERE turn.thread_id = runtime.thread_id
                      AND turn.turn_id = json_extract(runtime.runtime_payload_json, '$.activeTurnId')
                      AND turn.state IN ('completed', 'interrupted', 'error')
                  ))
                OR EXISTS(SELECT 1 FROM queued_turn_promotions WHERE thread_id = ${threadId}
                  AND state IN ('queued', 'promoting'))
                OR EXISTS(SELECT 1 FROM projection_turns WHERE thread_id = ${threadId}
                  AND turn_id IS NULL AND state = 'pending' AND checkpoint_turn_count IS NULL)
                OR EXISTS(SELECT 1 FROM projection_pending_interactions WHERE thread_id = ${threadId}
                  AND status <> 'confirmed')
                OR EXISTS(SELECT 1 FROM projection_thread_messages WHERE thread_id = ${threadId}
                  AND is_streaming = 1)
                OR (
                  SELECT COALESCE(MAX(sequence), 0) FROM orchestration_events
                ) > (
                  SELECT COALESCE(MIN(last_applied_sequence), 0) FROM projection_state
                  WHERE ${sql.in("projector", REQUIRED_SNAPSHOT_PROJECTORS)}
                    AND (SELECT COUNT(*) FROM projection_state WHERE ${sql.in("projector", REQUIRED_SNAPSHOT_PROJECTORS)})
                      = ${REQUIRED_SNAPSHOT_PROJECTORS.length}
                )
              ) AS busy
            `,
            sql<{ readonly count: number; readonly bytes: number; readonly unsupported: number }>`
              SELECT
                COUNT(*) AS count,
                COALESCE(SUM(length(CAST(COALESCE(text_json, text) AS BLOB))), 0)
                  + (SELECT COALESCE(SUM(length(CAST(text_json AS BLOB))), 0)
                     FROM message_text_chunks WHERE thread_id = ${threadId}) AS bytes,
                COALESCE(MAX(
                  role NOT IN ('user', 'assistant')
                  OR COALESCE(json_array_length(attachments_json), 0) > 0
                  OR COALESCE(json_array_length(skills_json), 0) > 0
                  OR COALESCE(json_array_length(mentions_json), 0) > 0
                  OR async_user_input_json IS NOT NULL
                ), 0) AS unsupported
              FROM projection_thread_messages
              WHERE thread_id = ${threadId}
            `,
          ]);
          if (
            state?.busy ||
            row.value.claudeCacheReview ||
            row.value.usageLimitRecovery ||
            threadHasInFlightTurn({
              latestTurn: Option.getOrNull(Option.map(latestTurn, toProjectedLatestTurn)),
              session: Option.getOrNull(Option.map(session, toProjectedSession)),
            })
          ) {
            return { status: "busy" } as const;
          }
          if (!size?.count) return { status: "empty" } as const;
          if (
            size.count > REMOTE_THREAD_HANDOFF_MAX_MESSAGES ||
            size.bytes > REMOTE_THREAD_HANDOFF_MAX_BYTES
          )
            return { status: "oversized" } as const;
          if (row.value.isProjectImport || size.unsupported)
            return { status: "unsupported" } as const;

          const messages = yield* listThreadMessageRowsByThread({ threadId, maxMessages: null });
          const portable = [];
          for (const message of messages) {
            if (message.isStreaming === 1) return { status: "busy" } as const;
            if (message.role === "system") return { status: "unsupported" } as const;
            const text = joinMessageTextChunks(message);
            if (message.role === "user" && hasMachineLocalPromptContext(text, message.messageId))
              return { status: "unsupported" } as const;
            portable.push({
              messageId: message.messageId,
              role: message.role,
              text,
              ...(message.dispatchOrigin ? { dispatchOrigin: message.dispatchOrigin } : {}),
              createdAt: message.createdAt,
              updatedAt: message.updatedAt,
            });
          }
          if (!portable.some((message) => message.text.trim().length > 0))
            return { status: "empty" } as const;
          return {
            status: "ready",
            transcript: {
              title: row.value.title,
              sourceProvider: row.value.modelSelection.provider,
              messages: portable,
            },
          } as const;
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          isPersistenceError(error)
            ? error
            : toPersistenceSqlOrDecodeError(`${trace}:query`, `${trace}:decode`)(error),
        ),
      );
  };

  // One transaction so the fence cannot pass the detail; decode runs after commit so it does not hold the shared SQL connection.
  const getThreadDetailSnapshotById: ProjectionSnapshotQueryShape["getThreadDetailSnapshotById"] = (
    threadId,
  ) =>
    sql
      .withTransaction(
        Effect.all([
          loadThreadDetailRaw(threadId, {
            messageLimit: MAX_THREAD_MESSAGES,
            tracePrefix: "ProjectionSnapshotQuery.getThreadDetailSnapshotById",
            linkTurnRequests: true,
            includeLiveCheckpoints: true,
          }),
          listProjectionStateRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getThreadDetailSnapshotById:listProjectionState:query",
                "ProjectionSnapshotQuery.getThreadDetailSnapshotById:listProjectionState:decodeRows",
              ),
            ),
          ),
          sql<{ historyRevisionSequence: number }>`
            SELECT COALESCE(MAX(sequence), 0) AS "historyRevisionSequence"
            FROM orchestration_events
            -- The unary plus keeps SQLite off the per-stream index, which would walk every
            -- event of the thread. It then seeks the (event_type, stream_id) index instead.
            WHERE +aggregate_kind = 'thread' AND stream_id = ${threadId}
              AND event_type IN ('thread.reverted', 'thread.conversation-rolled-back')
              AND sequence <= COALESCE((
                SELECT MIN(last_applied_sequence) FROM projection_state
                WHERE ${sql.in("projector", REQUIRED_SNAPSHOT_PROJECTORS)}
              ), 0)
          `.pipe(
            Effect.mapError(
              toPersistenceSqlError(
                "ProjectionSnapshotQuery.getThreadDetailSnapshotById:historyRevision:query",
              ),
            ),
          ),
        ]),
      )
      .pipe(
        Effect.flatMap(([threadDetail, stateRows, revisions]) => {
          if (Option.isNone(threadDetail)) {
            return Effect.succeed(Option.none<OrchestrationThreadDetailSnapshot>());
          }
          return computeSnapshotSequence(stateRows).pipe(
            Effect.map((snapshotSequence) =>
              Option.some<OrchestrationThreadDetailSnapshot>({
                snapshotSequence,
                thread: threadDetail.value,
                historyRevisionSequence: Math.max(
                  0,
                  Math.trunc(revisions[0]?.historyRevisionSequence ?? 0),
                ),
              }),
            ),
          );
        }),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getThreadDetailSnapshotById:query")(
            error,
          );
        }),
      );

  const getThreadDetailPreviewById: NonNullable<
    ProjectionSnapshotQueryShape["getThreadDetailPreviewById"]
  > = (threadId, options) => {
    const maxMessages = Math.max(1, Math.floor(options?.maxMessages ?? 40));
    const maxActivities = Math.max(1, Math.floor(options?.maxActivities ?? 160));
    const minMessagesForPreview = Math.max(1, Math.floor(options?.minMessagesForPreview ?? 60));
    const minActivitiesForPreview = Math.max(
      1,
      Math.floor(options?.minActivitiesForPreview ?? 200),
    );
    return sql
      .withTransaction(
        Effect.gen(function* () {
          const [counts] = yield* sql<{ messageCount: number; activityCount: number }>`
            SELECT
              (SELECT COUNT(*) FROM (
                SELECT 1 FROM projection_thread_messages WHERE thread_id = ${threadId} LIMIT ${minMessagesForPreview + 1}
              )) AS "messageCount",
              (SELECT COUNT(*) FROM (
                SELECT 1 FROM projection_thread_activities WHERE thread_id = ${threadId} LIMIT ${minActivitiesForPreview + 1}
              )) AS "activityCount"
          `;
          if (
            !counts ||
            (counts.messageCount <= minMessagesForPreview &&
              counts.activityCount <= minActivitiesForPreview)
          ) {
            return Option.none<OrchestrationThreadDetailSnapshot>();
          }
          const [threadDetail, stateRows] = yield* Effect.all([
            loadThreadDetailRaw(threadId, {
              messageLimit: maxMessages,
              activityLimit: maxActivities,
              tracePrefix: "ProjectionSnapshotQuery.getThreadDetailPreviewById",
              linkTurnRequests: true,
              includeLiveCheckpoints: true,
            }),
            listProjectionStateRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getThreadDetailPreviewById:listProjectionState:query",
                  "ProjectionSnapshotQuery.getThreadDetailPreviewById:listProjectionState:decodeRows",
                ),
              ),
            ),
          ]);
          if (Option.isNone(threadDetail)) {
            return Option.none<OrchestrationThreadDetailSnapshot>();
          }
          const snapshotSequence = yield* computeSnapshotSequence(stateRows);
          return Option.some<OrchestrationThreadDetailSnapshot>({
            snapshotSequence,
            thread: threadDetail.value,
          });
        }),
      )
      .pipe(
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getThreadDetailPreviewById:query")(
            error,
          );
        }),
      );
  };

  const listActiveSnoozedThreads: NonNullable<
    ProjectionSnapshotQueryShape["listActiveSnoozedThreads"]
  > = () =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const [rows, stateRows] = yield* Effect.all([
            listActiveSnoozedThreadRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.listActiveSnoozedThreads:query",
                  "ProjectionSnapshotQuery.listActiveSnoozedThreads:decodeRows",
                ),
              ),
            ),
            listProjectionStateRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.listActiveSnoozedThreads:listProjectionState:query",
                  "ProjectionSnapshotQuery.listActiveSnoozedThreads:listProjectionState:decodeRows",
                ),
              ),
            ),
          ]);
          return {
            snapshotSequence: yield* computeSnapshotSequence(stateRows),
            threads: rows.map((row) => ({
              id: row.threadId,
              snoozedUntil: row.snoozedUntil,
            })),
          };
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          isPersistenceError(error)
            ? error
            : toPersistenceSqlError("ProjectionSnapshotQuery.listActiveSnoozedThreads:query")(
                error,
              ),
        ),
      );

  const listActiveUsageLimitRecoveryThreads: NonNullable<
    ProjectionSnapshotQueryShape["listActiveUsageLimitRecoveryThreads"]
  > = () =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const [rows, stateRows] = yield* Effect.all([
            listActiveUsageLimitRecoveryThreadRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.listActiveUsageLimitRecoveryThreads:query",
                  "ProjectionSnapshotQuery.listActiveUsageLimitRecoveryThreads:decodeRows",
                ),
              ),
            ),
            listProjectionStateRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.listActiveUsageLimitRecoveryThreads:listProjectionState:query",
                  "ProjectionSnapshotQuery.listActiveUsageLimitRecoveryThreads:listProjectionState:decodeRows",
                ),
              ),
            ),
          ]);
          return {
            snapshotSequence: yield* computeSnapshotSequence(stateRows),
            threads: rows.map((row) => ({
              id: row.threadId,
              usageLimitRecovery: row.usageLimitRecovery,
            })),
          };
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          isPersistenceError(error)
            ? error
            : toPersistenceSqlError(
                "ProjectionSnapshotQuery.listActiveUsageLimitRecoveryThreads:query",
              )(error),
        ),
      );

  return {
    getCommandReadModel,
    getSnapshot,
    getShellSnapshot,
    invalidateShellSnapshotMemo,
    withShellSnapshotMemoSuspended,
    getCounts,
    getSnapshotSequence,
    listStaleInFlightThreadIds,
    listStaleInFlightThreadPage,
    listManagedWorktreeThreads,
    listActiveSnoozedThreads,
    listActiveUsageLimitRecoveryThreads,
    getActiveProjectByWorkspaceRoot,
    getProjectShellById,
    getProjectShellsByIds,
    getSpaceShellById,
    getFirstActiveThreadIdByProjectId,
    getThreadCheckpointContext,
    getThreadTurnDiffContext,
    getLatestTurnByThreadId,
    listGeneratedImageActivitiesByTurn,
    listTaskLifecycleActivitiesByThreads,
    getFullThreadDiffContext,
    getThreadShellById,
    getThreadShellsByIds,
    threadIdExistsIncludingDeleted,
    findSyntheticSubagentParentThread,
    getThreadDetailById,
    getThreadRestartContextById,
    listThreadWebsiteActivities,
    getThreadDetailWithoutActivitiesById,
    getThreadMentionContextById,
    getThreadDetailForExportById,
    readThreadForRemoteHandoff,
    getThreadDetailSnapshotById,
    getThreadDetailPreviewById,
  } satisfies ProjectionSnapshotQueryShape;
});

export const OrchestrationProjectionSnapshotQueryLive = Layer.effect(
  ProjectionSnapshotQuery,
  makeProjectionSnapshotQuery,
);
