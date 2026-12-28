import { selectMessageTextChunks, selectSegmentEndedAt } from "../persistence/messageTextChunks.ts";
import {
  EventId,
  IsoDateTime,
  MessageId,
  OrchestrationPendingInteraction,
  STUDIO_OUTPUTS_ACTIVITY_KIND,
  ThreadId,
} from "@qooqi/contracts";
import { Effect, Option, Schema } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

import { toPersistenceSqlOrDecodeError } from "../persistence/Errors.ts";
import { projectionThreadColumns } from "../persistence/projectionThreadRow.ts";
import { BACKGROUND_TASKS_CHANGED_NATIVE_EVENT_TYPE } from "@qooqi/shared/backgroundTasks";
import { ProjectionSpace } from "../persistence/Services/ProjectionSpaces.ts";
import {
  ProjectionThreadMessageDbRowSchema,
  type ProjectionThreadMessageDbRow,
} from "../persistence/projectionThreadMessageRow.ts";
import { ProjectionThreadMessageSegmentDbRow } from "../persistence/Services/ProjectionThreadMessages.ts";
import {
  THREAD_LATEST_REPLY_PREVIEW_ENCODED_SOURCE_LENGTH,
  THREAD_LATEST_REPLY_PREVIEW_SOURCE_LENGTH,
} from "./threadLatestReplyPreview.ts";
import {
  decodeOptionRowWithSchemaFallback,
  decodeRowsWithSchemaFallback,
  tryDecodeProjectionCheckpointRowFast,
  tryDecodeProjectionLatestTurnRowFast,
  tryDecodeProjectionThreadActivityRowFast,
  tryDecodeProjectionThreadMessageRowFast,
  tryDecodeProjectionThreadRowFast,
  tryDecodeProjectionThreadSessionRowFast,
  tryDecodeProjectionThreadShellRowFast,
  tryDecodeThreadLatestReplyRowFast,
} from "./Layers/projectionRowDecoders.ts";
import {
  type ProjectionTaskLifecycleActivity,
  type ProjectionSnapshotQueryShape,
} from "./Services/ProjectionSnapshotQuery.ts";

import {
  MAX_THREAD_MESSAGES,
  MAX_SNAPSHOT_THREAD_ACTIVITIES,
  MAX_THREAD_DETAIL_ACTIVITIES,
  MAX_THREAD_FILE_CHANGE_ACTIVITIES,
  MAX_TURN_GENERATED_IMAGE_ACTIVITY_RECORDS,
  ProjectionProjectDbRowSchema,
  ProjectionThreadProposedPlanDbRowSchema,
  ProjectionThreadDbRowSchema,
  ProjectionThreadShellDbRowSchema,
  ProjectionActiveSnoozedThreadRowSchema,
  ProjectionActiveUsageLimitRecoveryThreadRowSchema,
  ProjectionManagedWorktreeThreadRowSchema,
  ProjectionThreadActivityDbRowSchema,
  BackgroundTaskActivityDbRowSchema,
  TaskLifecycleActivityDbRowSchema,
  type TaskLifecycleActivityDbRow,
  ThreadLatestReplyDbRowSchema,
  type ThreadLatestReplyDbRow,
  ProjectionThreadSessionDbRowSchema,
  ProjectionCheckpointDbRowSchema,
  TurnRequestMessageDbRowSchema,
  ProjectionFileChangeActivityPayloadDbRowSchema,
  ProjectionGeneratedImageActivityDbRowSchema,
  ProjectionLatestTurnDbRowSchema,
  ProjectionStateDbRowSchema,
  ProjectionCountsRowSchema,
  EmptyProjectShellRepairRowSchema,
  WorkspaceRootLookupInput,
  ProjectIdLookupInput,
  ProjectIdsLookupInput,
  SpaceIdLookupInput,
  ThreadIdLookupInput,
  StaleInFlightThreadLookupInput,
  ThreadTurnLookupInput,
  SyntheticSubagentParentLookupInput,
  FullThreadDiffContextLookupInput,
  ProjectionProjectLookupRowSchema,
  ProjectionThreadIdLookupRowSchema,
  ProjectionThreadActivityTimestampRowSchema,
  ProjectionThreadCheckpointContextThreadRowSchema,
  ProjectionFullThreadDiffContextRowSchema,
  type ProjectionThreadDbRowRaw,
  type ProjectionThreadShellDbRowRaw,
  type ProjectionThreadActivityDbRow,
  type ProjectionCheckpointDbRow,
  type ProjectionLatestTurnDbRow,
  type ProjectionThreadSessionDbRow,
  pushGrouped,
  toProjectedActivity,
  toProjectedLatestTurn,
  compareBackgroundTaskActivityRows,
} from "./projectionSnapshotQueryHelpers.ts";

export function createProjectionSnapshotSqlQueries(sql: SqlClient.SqlClient) {
  // getSnapshot consumers drop soft-deleted threads; filtering by thread leaves other threads' ROW_NUMBER ranks unchanged.
  const liveThreadScope = sql`
    thread_id IN (SELECT thread_id FROM projection_threads WHERE deleted_at IS NULL)
  `;

  const listSpaceRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionSpace,
    execute: () =>
      sql`
        SELECT
          space_id AS "spaceId",
          name,
          icon,
          sort_order AS "sortOrder",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt"
        FROM projection_spaces
        ORDER BY sort_order ASC, space_id ASC
      `,
  });

  const listProjectRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionProjectDbRowSchema,
    execute: () =>
      sql`
        SELECT
          project_id AS "projectId",
          kind,
          title,
          workspace_root AS "workspaceRoot",
          default_model_selection_json AS "defaultModelSelection",
          scripts_json AS "scripts",
          is_pinned AS "isPinned",
          space_id AS "spaceId",
          additional_folders_json AS "additionalFolders",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt"
        FROM projection_projects
        ORDER BY created_at ASC, project_id ASC
      `,
  });

  const projectImportProvenance = sql`EXISTS (
    SELECT 1 FROM project_import_origins
    WHERE project_import_origins.thread_id = projection_threads.thread_id
      AND project_import_origins.status = 'completed'
  )`;

  const { shell, full } = projectionThreadColumns(sql);
  const selectThreads = sql`
    SELECT ${full}, ${projectImportProvenance} AS "isProjectImport"
    FROM projection_threads
  `;

  const listThreadRows = (_request: undefined) =>
    sql`
        ${selectThreads}
        ORDER BY created_at ASC, thread_id ASC
      `.pipe(
      Effect.flatMap((rows) =>
        decodeRowsWithSchemaFallback<ProjectionThreadDbRowRaw>(
          rows,
          tryDecodeProjectionThreadRowFast,
          ProjectionThreadDbRowSchema,
        ),
      ),
    );

  const listThreadShellRows = (_request: undefined) =>
    sql`
        SELECT ${shell}, ${projectImportProvenance} AS "isProjectImport"
        FROM projection_threads
        ORDER BY created_at ASC, thread_id ASC
      `.pipe(
      Effect.flatMap((rows) =>
        decodeRowsWithSchemaFallback<ProjectionThreadShellDbRowRaw>(
          rows,
          tryDecodeProjectionThreadShellRowFast,
          ProjectionThreadShellDbRowSchema,
        ),
      ),
    );

  const listManagedWorktreeThreadRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionManagedWorktreeThreadRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          archived_at AS "archivedAt",
          deleted_at AS "deletedAt",
          worktree_path AS "worktreePath",
          associated_worktree_path AS "associatedWorktreePath"
        FROM projection_threads
        WHERE worktree_path IS NOT NULL
           OR associated_worktree_path IS NOT NULL
        ORDER BY created_at ASC, thread_id ASC
      `,
  });

  const listActiveSnoozedThreadRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionActiveSnoozedThreadRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          snoozed_until AS "snoozedUntil"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND archived_at IS NULL
          AND snoozed_until IS NOT NULL
        ORDER BY created_at ASC, thread_id ASC
      `,
  });

  const listActiveUsageLimitRecoveryThreadRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionActiveUsageLimitRecoveryThreadRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          usage_limit_recovery_json AS "usageLimitRecovery"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND archived_at IS NULL
          AND usage_limit_recovery_json IS NOT NULL
        ORDER BY created_at ASC, thread_id ASC
      `,
  });

  const listStaleInFlightThreadIdRows = SqlSchema.findAll({
    Request: StaleInFlightThreadLookupInput,
    Result: Schema.Struct({ threadId: ThreadId, observedAt: IsoDateTime }),
    execute: ({ updatedBefore, limit, after }) =>
      sql`
        WITH in_flight AS (
          SELECT
            threads.thread_id AS thread_id,
            MAX(
              COALESCE(sessions.updated_at, threads.updated_at),
              threads.updated_at,
              -- Ingestion stamps every runtime event here (throttled to ~15 s
              -- per thread), so a turn running a long command or subagent
              -- with no message updates still counts as observed.
              COALESCE(sessions.last_activity_at, threads.updated_at),
              COALESCE(
                (
                  SELECT MAX(messages.updated_at)
                  FROM projection_thread_messages AS messages
                  WHERE messages.thread_id = threads.thread_id
                    AND messages.turn_id IN (
                      sessions.active_turn_id,
                      json_extract(runtime.runtime_payload_json, '$.activeTurnId'),
                      CASE WHEN latest_turn.state = 'running' THEN latest_turn.turn_id END
                    )
                ),
                threads.updated_at
              )
            ) AS observed_at
          FROM projection_threads AS threads
          -- LEFT, not INNER: a thread whose runtime binding row was already
          -- removed is exactly the thread most likely to be stuck running with
          -- nothing left to settle it. Archived threads are included for the
          -- same reason - archiving does not stop a turn.
          LEFT JOIN provider_session_runtime AS runtime
            ON runtime.thread_id = threads.thread_id
          LEFT JOIN projection_thread_sessions AS sessions
            ON sessions.thread_id = threads.thread_id
          LEFT JOIN projection_turns AS latest_turn
            ON latest_turn.thread_id = threads.thread_id
           AND latest_turn.turn_id = threads.latest_turn_id
          WHERE threads.deleted_at IS NULL
            AND (
              (
                sessions.active_turn_id IS NOT NULL
                AND sessions.status <> 'error'
              )
              -- A lifecycle can be stranded before a provider turn id is bound.
              -- Keep stale starting/running sessions visible to the planner,
              -- which has a guarded abandoned-session recovery for this case.
              OR sessions.status IN ('starting', 'running')
              OR latest_turn.state = 'running'
              OR json_extract(runtime.runtime_payload_json, '$.activeTurnId') IS NOT NULL
            )
        )
        SELECT thread_id AS "threadId", observed_at AS "observedAt"
        FROM in_flight
        -- The message projection already advances on every assistant delta.
        -- Read activity only from turns that still appear in flight: a newer
        -- settled message can have a higher sequence while an older concurrent
        -- turn continues streaming.
        WHERE observed_at <= ${updatedBefore}
          AND (
            ${after?.observedAt ?? null} IS NULL
            OR observed_at > ${after?.observedAt ?? null}
            OR (
              observed_at = ${after?.observedAt ?? null}
              AND thread_id > ${after?.threadId ?? null}
            )
          )
        ORDER BY observed_at ASC, thread_id ASC
        LIMIT ${Math.max(1, Math.min(1_000, Math.floor(limit)))}
      `,
  });

  const selectMessages = sql`
    SELECT
      message_id AS "messageId",
      thread_id AS "threadId",
      turn_id AS "turnId",
      role,
      text,
      text_json AS "encodedText",
      ${selectMessageTextChunks(sql, "projection_thread_messages")},
      attachments_json AS "attachments",
      skills_json AS "skills",
      mentions_json AS "mentions",
      dispatch_mode AS "dispatchMode",
      dispatch_origin AS "dispatchOrigin",
      starts_new_turn AS "startsNewTurn",
      async_user_input_json AS "asyncUserInput",
      is_streaming AS "isStreaming",
      source,
      sequence,
      created_at AS "createdAt",
      updated_at AS "updatedAt"
  `;

  // Rank only identities before loading bodies: sorting full text makes SQLite copy the history into temp b-trees.
  const listThreadMessageRows = (_request: undefined) =>
    sql`
        ${selectMessages}
        FROM (
          SELECT
            thread_id,
            message_id,
            ROW_NUMBER() OVER (
              PARTITION BY thread_id
              ORDER BY
                CASE WHEN sequence IS NULL THEN 0 ELSE 1 END DESC,
                sequence DESC,
                created_at DESC,
                message_id DESC
            ) AS message_rank
          FROM projection_thread_messages
          WHERE ${liveThreadScope}
        ) AS ranks
        JOIN projection_thread_messages USING (thread_id, message_id)
        WHERE message_rank <= ${MAX_THREAD_MESSAGES}
        ORDER BY
          thread_id ASC,
          CASE WHEN sequence IS NULL THEN 0 ELSE 1 END ASC,
          sequence ASC,
          created_at ASC,
          message_id ASC
      `.pipe(
      Effect.flatMap((rows) =>
        decodeRowsWithSchemaFallback<ProjectionThreadMessageDbRow>(
          rows,
          tryDecodeProjectionThreadMessageRowFast,
          ProjectionThreadMessageDbRowSchema,
        ),
      ),
    );

  const listThreadMessageSegmentRows = SqlSchema.findAll({
    Request: Schema.Array(Schema.Struct({ threadId: ThreadId, messageId: MessageId })),
    Result: ProjectionThreadMessageSegmentDbRow,
    execute: (messages) =>
      sql`
        SELECT
          segments.thread_id AS "threadId",
          segments.message_id AS "messageId",
          segments.sequence,
          segments.started_at AS "startedAt",
          ${selectSegmentEndedAt(sql, "segments")},
          segments.text,
          segments.text_json AS "encodedText",
          ${selectMessageTextChunks(sql, "segments", true)}
        FROM json_each(${JSON.stringify(messages)}) AS selected
        JOIN message_text_segments AS segments
          ON segments.thread_id = json_extract(selected.value, '$.threadId')
          AND segments.message_id = json_extract(selected.value, '$.messageId')
        ORDER BY segments.sequence ASC, segments.message_id ASC
      `,
  });

  const loadMessageSegments = (
    messages: ReadonlyArray<ProjectionThreadMessageDbRow>,
    tracePrefix: string,
  ) =>
    messages.length === 0
      ? Effect.succeed<ReadonlyArray<ProjectionThreadMessageSegmentDbRow>>([])
      : listThreadMessageSegmentRows(
          messages.map(({ threadId, messageId }) => ({ threadId, messageId })),
        ).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `${tracePrefix}:listMessageSegments:query`,
              `${tracePrefix}:listMessageSegments:decodeRows`,
            ),
          ),
        );

  const listThreadProposedPlanRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadProposedPlanDbRowSchema,
    execute: () =>
      sql`
        SELECT
          plan_id AS "planId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          plan_markdown AS "planMarkdown",
          implemented_at AS "implementedAt",
          implementation_thread_id AS "implementationThreadId",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_proposed_plans
        ORDER BY thread_id ASC, created_at ASC, plan_id ASC
      `,
  });

  // Tool activity is capped, but a failed turn's terminal events are kept so success or cancel can supersede errors.
  const turnFailureActivityPredicate = sql.literal(`
    kind = 'runtime.error'
    OR (kind = 'turn.completed' AND (
      tone = 'error' OR json_extract(payload_json, '$.state') = 'failed'
    ))
  `);
  const durableTurnFailureActivityScope = sql.literal(`
    kind IN ('runtime.error', 'turn.completed', 'turn.aborted')
    AND (ranked.thread_id, ranked.turn_id) IN (
      SELECT thread_id, turn_id FROM failure_turns
    )
  `);
  // Unary `+` keeps SQLite on the (kind, thread_id, ...) index instead of scanning the full thread timeline.
  const activityCausalOrderDesc = sql.literal(`
    +(CASE WHEN sequence IS NULL THEN 0 ELSE 1 END) DESC,
    sequence DESC,
    created_at DESC,
    CASE
      WHEN kind LIKE '%.started' THEN 0
      WHEN kind LIKE '%.completed' OR kind LIKE '%.resolved' THEN 2
      ELSE 1
    END DESC,
    activity_id DESC
  `);
  // Time leads because `sequence` holds two unrelated counters; the causal keys only break ties.
  const activityWindowOrderDesc = sql.literal(`
    created_at DESC,
    CASE WHEN sequence IS NULL THEN 0 ELSE 1 END DESC,
    sequence DESC,
    CASE
      WHEN kind LIKE '%.started' THEN 0
      WHEN kind LIKE '%.completed' OR kind LIKE '%.resolved' THEN 2
      ELSE 1
    END DESC,
    activity_id DESC
  `);
  // Exact reverse of `activityWindowOrderDesc` (oldest first; `activity_id` is unique).
  const activityWindowOrderAsc = sql.literal(`
    created_at ASC,
    CASE WHEN sequence IS NULL THEN 0 ELSE 1 END ASC,
    sequence ASC,
    CASE
      WHEN kind LIKE '%.started' THEN 0
      WHEN kind LIKE '%.completed' OR kind LIKE '%.resolved' THEN 2
      ELSE 1
    END ASC,
    activity_id ASC
  `);

  const listThreadWebsiteActivityRows = SqlSchema.findAll({
    Request: Schema.Struct({ threadId: ThreadId, activityId: Schema.optional(EventId) }),
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId, activityId }) => sql`
      SELECT
        activity_id AS "activityId", thread_id AS "threadId", turn_id AS "turnId",
        tone, kind, summary, payload_json AS "payload", sequence, created_at AS "createdAt"
      FROM projection_thread_activities
      WHERE thread_id = ${threadId}
        ${activityId ? sql`AND activity_id = ${activityId}` : sql` `}
        AND EXISTS (
          SELECT 1 FROM projection_threads WHERE thread_id = ${threadId} AND deleted_at IS NULL
        )
        AND kind = 'visual.shown'
        AND json_extract(payload_json, '$.format') IN ('website', 'artifact')
      ORDER BY sequence ASC, created_at ASC, activity_id ASC
    `,
  });
  const listThreadWebsiteActivities: ProjectionSnapshotQueryShape["listThreadWebsiteActivities"] = (
    threadId,
    activityId,
  ) =>
    listThreadWebsiteActivityRows({ threadId, ...(activityId ? { activityId } : {}) }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.listThreadWebsiteActivities:query",
          "ProjectionSnapshotQuery.listThreadWebsiteActivities:decodeRows",
        ),
      ),
      Effect.map((rows) => rows.map(toProjectedActivity)),
    );

  const listThreadActivityRows = (_request: undefined) =>
    sql`
        WITH failure_turns AS MATERIALIZED (
          SELECT DISTINCT thread_id, turn_id
          FROM projection_thread_activities
          WHERE kind IN ('runtime.error', 'turn.completed')
            AND ${liveThreadScope}
            AND turn_id IS NOT NULL
            AND (${turnFailureActivityPredicate})
        ),
        -- Same single extraction as listThreadActivityRowsByThread (#1900).
        request_resolutions AS MATERIALIZED (
          SELECT
            thread_id,
            kind,
            sequence,
            created_at,
            activity_id,
            json_extract(payload_json, '$.requestId') AS request_id,
            lower(COALESCE(json_extract(payload_json, '$.detail'), '')) AS detail
          FROM projection_thread_activities
          WHERE ${liveThreadScope}
            AND kind IN (
              'approval.resolved',
              'provider.approval.respond.failed',
              'user-input.resolved',
              'provider.user-input.respond.failed'
            )
        )
        SELECT
          activity_id AS "activityId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          tone,
          kind,
          summary,
          COALESCE((
            SELECT CASE WHEN json_type(totals, '$.inputTokens') = 'integer'
              AND json_type(totals, '$.outputTokens') = 'integer'
              THEN json_patch(ranked.payload_json, json_object(
                'cumulativeUsage', json_object(
                  'inputTokens', json_extract(totals, '$.inputTokens'),
                  'outputTokens', json_extract(totals, '$.outputTokens'),
                  'cachedInputTokens', json_extract(totals, '$.cachedInputTokens'),
                  'cacheCreationInputTokens', json_extract(totals, '$.cacheWriteInputTokens')
                ),
                'usageSessionId', session_id
              )) END
            FROM (
              SELECT json_extract(event_json, '$.raw.payload.tokenUsage.total') AS totals,
                json_extract(event_json, '$.providerRefs.providerThreadId') ||
                CASE WHEN json_type(event_json, '$.lifecycleGeneration') = 'text'
                  THEN ':' || json_extract(event_json, '$.lifecycleGeneration') ELSE '' END AS session_id
              FROM provider_runtime_events
              WHERE event_id = ranked.activity_id AND thread_id = ranked.thread_id
                AND ranked.kind = 'context-window.updated'
                AND json_extract(event_json, '$.provider') = 'codex'
            )
          ), ranked.payload_json) AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM (
          SELECT
            thread_id,
            activity_id,
            ROW_NUMBER() OVER (
              PARTITION BY thread_id
              ORDER BY
                CASE WHEN sequence IS NULL THEN 0 ELSE 1 END DESC,
                sequence DESC,
                created_at DESC,
                activity_id DESC
            ) AS activity_rank
          FROM projection_thread_activities
          WHERE ${liveThreadScope}
        ) AS ranks
        JOIN projection_thread_activities AS ranked USING (thread_id, activity_id)
        WHERE activity_rank <= ${MAX_SNAPSHOT_THREAD_ACTIVITIES}
          OR (${durableTurnFailureActivityScope})
          OR (
            kind IN ('approval.requested', 'user-input.requested')
            AND json_extract(payload_json, '$.requestId') IS NOT NULL
            AND NOT EXISTS (
              SELECT 1
              FROM request_resolutions AS later
              WHERE later.thread_id = ranked.thread_id
                AND later.request_id = json_extract(ranked.payload_json, '$.requestId')
                AND (
                  (ranked.kind = 'approval.requested' AND later.kind = 'approval.resolved')
                  OR (
                    ranked.kind = 'approval.requested'
                    AND later.kind = 'provider.approval.respond.failed'
                    AND (
                      later.detail LIKE
                        '%stale pending approval request%'
                      OR later.detail LIKE
                        '%unknown pending approval request%'
                      OR later.detail LIKE
                        '%unknown pending permission request%'
                    )
                  )
                  OR (ranked.kind = 'user-input.requested' AND later.kind = 'user-input.resolved')
                  OR (
                    ranked.kind = 'user-input.requested'
                    AND later.kind = 'provider.user-input.respond.failed'
                    AND (
                      later.detail LIKE
                        '%stale pending user-input request%'
                      OR later.detail LIKE
                        '%unknown pending user-input request%'
                    )
                  )
                )
                AND (
                  CASE WHEN later.sequence IS NULL THEN 0 ELSE 1 END >
                    CASE WHEN ranked.sequence IS NULL THEN 0 ELSE 1 END
                  OR (
                    CASE WHEN later.sequence IS NULL THEN 0 ELSE 1 END =
                      CASE WHEN ranked.sequence IS NULL THEN 0 ELSE 1 END
                    AND COALESCE(later.sequence, -1) > COALESCE(ranked.sequence, -1)
                  )
                  OR (
                    CASE WHEN later.sequence IS NULL THEN 0 ELSE 1 END =
                      CASE WHEN ranked.sequence IS NULL THEN 0 ELSE 1 END
                    AND COALESCE(later.sequence, -1) = COALESCE(ranked.sequence, -1)
                    AND later.created_at > ranked.created_at
                  )
                  OR (
                    CASE WHEN later.sequence IS NULL THEN 0 ELSE 1 END =
                      CASE WHEN ranked.sequence IS NULL THEN 0 ELSE 1 END
                    AND COALESCE(later.sequence, -1) = COALESCE(ranked.sequence, -1)
                    AND later.created_at = ranked.created_at
                    AND later.activity_id > ranked.activity_id
                  )
                )
            )
          )
        ORDER BY
          thread_id ASC,
          CASE WHEN sequence IS NULL THEN 0 ELSE 1 END ASC,
          sequence ASC,
          created_at ASC,
          activity_id ASC
      `.pipe(
      Effect.flatMap((rows) =>
        decodeRowsWithSchemaFallback<ProjectionThreadActivityDbRow>(
          rows,
          tryDecodeProjectionThreadActivityRowFast,
          ProjectionThreadActivityDbRowSchema,
        ),
      ),
    );

  const checkpointRevertPredicate = sql.literal(`kind IN (
    'checkpoint.revert.started', 'checkpoint.revert.succeeded', 'checkpoint.revert.failed'
  )`);
  const listCheckpointRevertLifecycleActivityRows = (_request: undefined) =>
    sql`
        SELECT
          activity_id AS "activityId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          tone,
          kind,
          summary,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM (
          SELECT
            thread_id,
            activity_id,
            ROW_NUMBER() OVER (
              PARTITION BY thread_id
              ORDER BY
                CASE WHEN sequence IS NULL THEN 0 ELSE 1 END DESC,
                sequence DESC,
                created_at DESC,
                activity_id DESC
            ) AS activity_rank
          FROM projection_thread_activities
          WHERE ${checkpointRevertPredicate}
        ) AS ranks
        JOIN projection_thread_activities AS ranked USING (thread_id, activity_id)
        WHERE activity_rank = 1
        ORDER BY thread_id ASC
      `.pipe(
      Effect.flatMap((rows) =>
        decodeRowsWithSchemaFallback<ProjectionThreadActivityDbRow>(
          rows,
          tryDecodeProjectionThreadActivityRowFast,
          ProjectionThreadActivityDbRowSchema,
        ),
      ),
    );

  const listPendingInteractionRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: OrchestrationPendingInteraction,
    execute: () => sql`
      SELECT
        interaction_kind AS "interactionKind",
        request_id AS "requestId",
        thread_id AS "threadId",
        turn_id AS "turnId",
        lifecycle_generation AS "lifecycleGeneration",
        status,
        decision,
        response_command_id AS "responseCommandId",
        response_requested_at AS "responseRequestedAt",
        created_at AS "createdAt",
        resolved_at AS "resolvedAt"
      FROM projection_pending_interactions
      WHERE status <> 'confirmed'
      ORDER BY thread_id ASC, created_at ASC, interaction_kind ASC, request_id ASC
    `,
  });

  const listThreadSessionRows = (_request: undefined) =>
    sql`
        SELECT
          thread_id AS "threadId",
          status,
          provider_name AS "providerName",
          provider_instance_id AS "providerInstanceId",
          supports_native_turn_steering AS "supportsNativeTurnSteering",
          provider_session_id AS "providerSessionId",
          provider_thread_id AS "providerThreadId",
          runtime_mode AS "runtimeMode",
          active_turn_id AS "activeTurnId",
          last_error AS "lastError",
          last_activity_at AS "lastActivityAt",
          last_progress_at AS "lastProgressAt",
          updated_at AS "updatedAt"
        FROM projection_thread_sessions
        ORDER BY thread_id ASC
      `.pipe(
      Effect.flatMap((rows) =>
        decodeRowsWithSchemaFallback<ProjectionThreadSessionDbRow>(
          rows,
          tryDecodeProjectionThreadSessionRowFast,
          ProjectionThreadSessionDbRowSchema,
        ),
      ),
    );

  const listCheckpointRows = (_request: undefined) =>
    sql`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          checkpoint_turn_count AS "checkpointTurnCount",
          checkpoint_ref AS "checkpointRef",
          checkpoint_status AS "status",
          checkpoint_files_json AS "files",
          assistant_message_id AS "assistantMessageId",
          COALESCE(completed_at, started_at, requested_at) AS "completedAt"
        FROM projection_turns
        -- Client hydration keeps live turn selectors after reload/reconnect;
        -- command and Undo contexts use the completed-only per-thread default.
        WHERE checkpoint_turn_count IS NOT NULL
          AND (completed_at IS NOT NULL
            OR (checkpoint_status = 'missing' AND checkpoint_ref LIKE 'provider-diff:%'))
        ORDER BY thread_id ASC, checkpoint_turn_count ASC
      `.pipe(
      Effect.flatMap((rows) =>
        decodeRowsWithSchemaFallback<ProjectionCheckpointDbRow>(
          rows,
          tryDecodeProjectionCheckpointRowFast,
          ProjectionCheckpointDbRowSchema,
        ),
      ),
    );

  // Unary + keeps SQLite off the (thread_id, turn_id) unique index so it seeks the newest requested_at.
  const latestTurnOrder = sql.literal(`
    AND +turn_id IS NOT NULL
    ORDER BY requested_at DESC, turn_id DESC
    LIMIT 1
  `);

  const listLatestTurnRows = (_request: undefined) =>
    sql`
        SELECT
          latest.thread_id AS "threadId",
          latest.turn_id AS "turnId",
          latest.state,
          latest.requested_at AS "requestedAt",
          latest.started_at AS "startedAt",
          latest.completed_at AS "completedAt",
          latest.pending_message_id AS "pendingMessageId",
          latest.assistant_message_id AS "assistantMessageId",
          latest.source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          latest.source_proposed_plan_id AS "sourceProposedPlanId",
          (
            SELECT MAX(MAX(
              requested_at,
              COALESCE(started_at, requested_at),
              COALESCE(completed_at, requested_at)
            ))
            FROM projection_turns
            WHERE turn_id IS NOT NULL
          ) AS "historyUpdatedAt"
        FROM projection_threads AS threads
        JOIN projection_turns AS latest ON latest.row_id = (
          SELECT row_id
          FROM projection_turns
          WHERE thread_id = threads.thread_id
          ${latestTurnOrder}
        )
        WHERE threads.deleted_at IS NULL
        ORDER BY latest.thread_id ASC
      `.pipe(
      Effect.flatMap((rows) =>
        decodeRowsWithSchemaFallback<ProjectionLatestTurnDbRow>(
          rows,
          tryDecodeProjectionLatestTurnRowFast,
          ProjectionLatestTurnDbRowSchema,
        ),
      ),
    );

  const listProjectionStateRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionStateDbRowSchema,
    execute: () =>
      sql`
        SELECT
          projector,
          last_applied_sequence AS "lastAppliedSequence",
          updated_at AS "updatedAt"
        FROM projection_state
      `,
  });

  const readEmptyProjectShellRepair = SqlSchema.findOne({
    Request: Schema.Void,
    Result: EmptyProjectShellRepairRowSchema,
    execute: () =>
      sql`
        SELECT EXISTS (
          SELECT 1
          FROM orchestration_events AS created
          WHERE created.aggregate_kind = 'project'
            AND created.event_type = 'project.created'
            AND NOT EXISTS (
              SELECT 1
              FROM orchestration_events AS deleted
              WHERE deleted.aggregate_kind = 'project'
                AND deleted.stream_id = created.stream_id
                AND deleted.event_type = 'project.deleted'
                AND deleted.sequence > created.sequence
            )
        ) AS required
      `,
  });

  const readThreadEventExists = SqlSchema.findOne({
    Request: Schema.Void,
    Result: Schema.Struct({ exists: Schema.Number }),
    execute: () => sql`
      SELECT EXISTS (
        SELECT 1 FROM orchestration_events WHERE aggregate_kind = 'thread'
      ) AS "exists"
    `,
  });

  const readProjectionCounts = SqlSchema.findOne({
    Request: Schema.Void,
    Result: ProjectionCountsRowSchema,
    execute: () =>
      sql`
        SELECT
          (SELECT COUNT(*) FROM projection_projects) AS "projectCount",
          (SELECT COUNT(*) FROM projection_threads) AS "threadCount"
      `,
  });

  const getActiveProjectRowByWorkspaceRoot = SqlSchema.findOneOption({
    Request: WorkspaceRootLookupInput,
    Result: ProjectionProjectLookupRowSchema,
    execute: ({ workspaceRoot }) =>
      sql`
        SELECT
          project_id AS "projectId",
          kind,
          title,
          workspace_root AS "workspaceRoot",
          default_model_selection_json AS "defaultModelSelection",
          scripts_json AS "scripts",
          is_pinned AS "isPinned",
          space_id AS "spaceId",
          additional_folders_json AS "additionalFolders",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt"
        FROM projection_projects
        WHERE workspace_root = ${workspaceRoot}
          AND deleted_at IS NULL
        ORDER BY CASE kind WHEN 'project' THEN 0 ELSE 1 END, created_at ASC, project_id ASC
        LIMIT 1
      `,
  });

  const getSpaceRowById = SqlSchema.findOneOption({
    Request: SpaceIdLookupInput,
    Result: ProjectionSpace,
    execute: ({ spaceId }) =>
      sql`
        SELECT
          space_id AS "spaceId",
          name,
          icon,
          sort_order AS "sortOrder",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt"
        FROM projection_spaces
        WHERE space_id = ${spaceId}
          AND deleted_at IS NULL
        LIMIT 1
      `,
  });

  const getFirstActiveThreadIdByProject = SqlSchema.findOneOption({
    Request: ProjectIdLookupInput,
    Result: ProjectionThreadIdLookupRowSchema,
    execute: ({ projectId }) =>
      sql`
        SELECT
          thread_id AS "threadId"
        FROM projection_threads
        WHERE project_id = ${projectId}
          AND deleted_at IS NULL
        ORDER BY created_at ASC, thread_id ASC
        LIMIT 1
      `,
  });

  const getProjectRowById = SqlSchema.findOneOption({
    Request: ProjectIdLookupInput,
    Result: ProjectionProjectLookupRowSchema,
    execute: ({ projectId }) =>
      sql`
        SELECT
          project_id AS "projectId",
          kind,
          title,
          workspace_root AS "workspaceRoot",
          default_model_selection_json AS "defaultModelSelection",
          scripts_json AS "scripts",
          is_pinned AS "isPinned",
          space_id AS "spaceId",
          additional_folders_json AS "additionalFolders",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt"
        FROM projection_projects
        WHERE project_id = ${projectId}
          AND deleted_at IS NULL
        LIMIT 1
      `,
  });

  const listProjectRowsByIds = SqlSchema.findAll({
    Request: ProjectIdsLookupInput,
    Result: ProjectionProjectLookupRowSchema,
    execute: ({ projectIds }) =>
      sql`
        SELECT
          project_id AS "projectId",
          kind,
          title,
          workspace_root AS "workspaceRoot",
          default_model_selection_json AS "defaultModelSelection",
          scripts_json AS "scripts",
          is_pinned AS "isPinned",
          space_id AS "spaceId",
          additional_folders_json AS "additionalFolders",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt"
        FROM projection_projects
        WHERE deleted_at IS NULL
          AND project_id IN ${sql.in(projectIds)}
      `,
  });

  // Not filtered by deleted_at: thread.create is decided against tombstones, so an active-only lookup would be rejected forever.
  const getAnyThreadIdRowById = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadIdLookupRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          thread_id AS "threadId"
        FROM projection_threads
        WHERE thread_id = ${threadId}
        LIMIT 1
      `,
  });

  const getThreadRowById = ({ threadId }: { readonly threadId: ThreadId }) =>
    sql`
        ${selectThreads}
        WHERE thread_id = ${threadId}
          AND deleted_at IS NULL
        LIMIT 1
      `.pipe(
      Effect.flatMap((rows) =>
        decodeOptionRowWithSchemaFallback<ProjectionThreadDbRowRaw>(
          rows,
          tryDecodeProjectionThreadRowFast,
          ProjectionThreadDbRowSchema,
        ),
      ),
    );

  const getSyntheticSubagentParentThreadRow = SqlSchema.findOneOption({
    Request: SyntheticSubagentParentLookupInput,
    Result: ProjectionThreadDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        ${selectThreads}
        WHERE ${threadId} LIKE ('subagent:' || thread_id || ':%')
          AND deleted_at IS NULL
        ORDER BY length(thread_id) DESC, created_at ASC, thread_id ASC
        LIMIT 1
      `,
  });

  const listThreadMessageRowsByThread = ({
    threadId,
    maxMessages,
    streamingAssistantsOnly,
  }: {
    readonly threadId: ThreadId;
    readonly maxMessages: number | null;
    readonly streamingAssistantsOnly?: boolean | undefined;
  }) =>
    sql`
        ${selectMessages}
        FROM (
          SELECT
            thread_id,
            message_id
          FROM projection_thread_messages
          WHERE thread_id = ${threadId}
          ORDER BY sequence DESC, created_at DESC, message_id DESC
          LIMIT CASE
            WHEN ${maxMessages} IS NULL THEN -1
            ELSE MAX(0, CAST(${maxMessages} AS INTEGER))
          END
        ) AS tail
        JOIN projection_thread_messages USING (thread_id, message_id)
        WHERE thread_id = ${threadId}
          -- Filter after the normal tail limit so restart considers exactly the
          -- same unfinished replies without loading settled text or attachments.
          ${streamingAssistantsOnly ? sql`AND role = 'assistant' AND is_streaming = 1` : sql``}
        ORDER BY
          CASE WHEN sequence IS NULL THEN 0 ELSE 1 END ASC,
          sequence ASC,
          created_at ASC,
          message_id ASC
      `.pipe(
      Effect.flatMap((rows) =>
        decodeRowsWithSchemaFallback<ProjectionThreadMessageDbRow>(
          rows,
          tryDecodeProjectionThreadMessageRowFast,
          ProjectionThreadMessageDbRowSchema,
        ),
      ),
    );

  const listThreadProposedPlanRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadProposedPlanDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          plan_id AS "planId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          plan_markdown AS "planMarkdown",
          implemented_at AS "implementedAt",
          implementation_thread_id AS "implementationThreadId",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_proposed_plans
        WHERE thread_id = ${threadId}
        ORDER BY created_at ASC, plan_id ASC
      `,
  });

  // Server-created activities store their append/interrupt sequence; stream_id short-circuits other-thread collisions before JSON parsing.
  const isOrchestrationSequence = sql.literal(`EXISTS (
    SELECT 1
    FROM orchestration_events AS appended
    WHERE appended.sequence = activity.sequence
      AND appended.stream_id = activity.thread_id
      AND appended.event_type IN ('thread.activity-appended', 'thread.turn-interrupt-requested')
      AND json_valid(appended.payload_json)
      AND (
        (appended.event_type = 'thread.activity-appended'
          AND json_extract(appended.payload_json, '$.activity.id', '$.activity.sequence')
            = json_array(activity.activity_id, NULL))
        OR (appended.event_type = 'thread.turn-interrupt-requested'
          AND appended.event_id = activity.activity_id
          AND json_extract(appended.payload_json, '$.requestedBy') = 'user')
      )
  )`);
  const taskLifecyclePredicate = sql`
    kind IN ('task.started', 'task.updated', 'task.completed', 'runtime.warning')
    AND (
      kind <> 'runtime.warning'
      OR json_extract(payload_json, '$.nativeEventType') = ${BACKGROUND_TASKS_CHANGED_NATIVE_EVENT_TYPE}
    )
  `;

  // Restart needs every task transition, checkpoint revert state, and highest provider sequence; seek by kind/sequence without ranking the transcript.
  const listRestartActivityRowsByThread = ({ threadId }: { readonly threadId: ThreadId }) =>
    sql`
      SELECT
        activity_id AS "activityId",
        thread_id AS "threadId",
        turn_id AS "turnId",
        tone, kind, summary, payload_json AS "payload", sequence,
        CASE WHEN sequence IS NOT NULL AND ${isOrchestrationSequence}
          THEN 'orchestration' END AS "sequenceSource",
        created_at AS "createdAt"
      FROM projection_thread_activities AS activity
      WHERE rowid IN (
        SELECT rowid FROM projection_thread_activities
        WHERE thread_id = ${threadId} AND ${taskLifecyclePredicate}
        UNION ALL
        SELECT rowid FROM projection_thread_activities
        WHERE thread_id = ${threadId}
          AND ${checkpointRevertPredicate}
        UNION ALL
        SELECT (
          SELECT rowid FROM projection_thread_activities AS activity
          WHERE thread_id = ${threadId} AND sequence IS NOT NULL AND NOT ${isOrchestrationSequence}
          ORDER BY sequence DESC LIMIT 1
        )
      )
    `.pipe(
      Effect.flatMap((rows) =>
        decodeRowsWithSchemaFallback<ProjectionThreadActivityDbRow>(
          rows,
          tryDecodeProjectionThreadActivityRowFast,
          ProjectionThreadActivityDbRowSchema,
        ),
      ),
    );

  // Targeted index seeks per special kind + single LIMIT-bounded window query, hydrating payload_json only for surviving rows.
  const listThreadActivityRowsByThread = ({ threadId }: { readonly threadId: ThreadId }) =>
    sql`
        WITH window_rows AS MATERIALIZED (
          SELECT
            activity_id,
            turn_id,
            created_at,
            sequence,
            kind
          FROM projection_thread_activities
          WHERE thread_id = ${threadId}
          ORDER BY ${activityWindowOrderDesc}
          LIMIT ${MAX_THREAD_DETAIL_ACTIVITIES}
        ),
        cutoff_turn AS MATERIALIZED (
          SELECT turn_id AS cutoff_turn_id
          FROM window_rows
          WHERE (SELECT COUNT(*) FROM window_rows) = ${MAX_THREAD_DETAIL_ACTIVITIES}
          ORDER BY ${activityWindowOrderAsc}
          LIMIT 1
        ),
        cutoff_drop_turn AS MATERIALIZED (
          SELECT cutoff_turn_id AS turn_id
          FROM cutoff_turn
          WHERE cutoff_turn_id IS NOT NULL
            AND EXISTS (
              SELECT 1
              FROM window_rows
              WHERE turn_id IS NOT cutoff_turn_id
            )
            AND EXISTS (
              SELECT 1
              FROM projection_thread_activities AS older
              WHERE older.thread_id = ${threadId}
                AND older.turn_id = cutoff_turn_id
                AND older.activity_id NOT IN (SELECT activity_id FROM window_rows)
            )
        ),
        failure_turns AS MATERIALIZED (
          SELECT DISTINCT turn_id
          FROM projection_thread_activities
          WHERE thread_id = ${threadId}
            AND kind IN ('runtime.error', 'turn.completed')
            AND turn_id IS NOT NULL
            AND (${turnFailureActivityPredicate})
        ),
        -- Resolve the newest task state and the newest value of each task
        -- patch field in one pass over this thread's task rows only.
        task_activities AS MATERIALIZED (
          SELECT
            activity_id,
            kind,
            payload_json,
            json_extract(payload_json, '$.taskId') AS task_id,
            ROW_NUMBER() OVER (ORDER BY ${activityCausalOrderDesc}) AS task_rank
          FROM projection_thread_activities
          WHERE thread_id = ${threadId}
            AND kind IN ('task.updated', 'task.progress', 'task.completed')
            AND json_type(payload_json, '$.taskId') = 'text'
        ),
        latest_task_states AS MATERIALIZED (
          SELECT activity_id
          FROM (
            SELECT
              activity_id,
              task_rank,
              MIN(task_rank) OVER (PARTITION BY task_id) AS newest_rank
            FROM task_activities
            WHERE kind IN ('task.updated', 'task.completed')
          )
          WHERE task_rank = newest_rank
        ),
        latest_task_patches AS MATERIALIZED (
          SELECT DISTINCT activity_id
          FROM (
            SELECT
              task.activity_id,
              task.kind,
              task.task_rank,
              patch.key,
              MIN(task.task_rank) OVER (PARTITION BY task.task_id, patch.key) AS newest_rank
            FROM task_activities AS task, json_each(task.payload_json) AS patch
          )
          WHERE key != 'taskId'
            AND task_rank = newest_rank
            AND kind IN ('task.updated', 'task.progress')
        ),
        -- Requests outside the window stay visible until resolved. Extract the
        -- resolutions once via (kind, thread_id): a per-request scan of the whole
        -- thread was quadratic and stalled long-lived threads (#1900).
        request_resolutions AS MATERIALIZED (
          SELECT
            kind,
            sequence,
            created_at,
            activity_id,
            json_extract(payload_json, '$.requestId') AS request_id,
            lower(COALESCE(json_extract(payload_json, '$.detail'), '')) AS detail
          FROM projection_thread_activities
          WHERE thread_id = ${threadId}
            AND kind IN (
              'approval.resolved',
              'provider.approval.respond.failed',
              'user-input.resolved',
              'provider.user-input.respond.failed'
            )
        ),
        selected_activities AS MATERIALIZED (
          -- Newest window (dropping a split oldest turn unless one turn fills the window).
          SELECT activity_id
          FROM window_rows
          WHERE turn_id IS NULL
            OR turn_id NOT IN (SELECT turn_id FROM cutoff_drop_turn)
          UNION
          -- Durable failure-turn outcomes and their terminal siblings.
          SELECT activity_id
          FROM projection_thread_activities
          WHERE thread_id = ${threadId}
            AND kind IN ('runtime.error', 'turn.completed', 'turn.aborted')
            AND turn_id IN (SELECT turn_id FROM failure_turns)
          UNION
          -- Task state outlives the transcript window.
          SELECT activity_id
          FROM projection_thread_activities
          WHERE thread_id = ${threadId}
            AND kind = 'task.started'
            AND json_type(payload_json, '$.taskId') = 'text'
          UNION
          SELECT activity_id FROM latest_task_states
          UNION
          SELECT activity_id FROM latest_task_patches
          UNION
          -- Only the newest turn task list and background task snapshot survive outside the window.
          SELECT activity_id
          FROM (
            SELECT activity_id
            FROM projection_thread_activities
            WHERE thread_id = ${threadId}
              AND kind = 'turn.tasks.updated'
            ORDER BY ${activityCausalOrderDesc}
            LIMIT 1
          )
          UNION
          SELECT activity_id
          FROM (
            SELECT activity_id
            FROM projection_thread_activities
            WHERE thread_id = ${threadId}
              AND kind = 'runtime.warning'
              AND json_extract(payload_json, '$.nativeEventType') = 'background_tasks_changed'
            ORDER BY ${activityCausalOrderDesc}
            LIMIT 1
          )
          UNION
          -- Unresolved approval / user-input requests.
          SELECT activity.activity_id
          FROM projection_thread_activities AS activity
          WHERE activity.thread_id = ${threadId}
            AND activity.kind IN ('approval.requested', 'user-input.requested')
            AND json_extract(activity.payload_json, '$.requestId') IS NOT NULL
            AND NOT EXISTS (
              SELECT 1
              FROM request_resolutions AS later
              WHERE later.request_id = json_extract(activity.payload_json, '$.requestId')
                AND (
                  (activity.kind = 'approval.requested' AND later.kind = 'approval.resolved')
                  OR (
                    activity.kind = 'approval.requested'
                    AND later.kind = 'provider.approval.respond.failed'
                    AND (
                      later.detail LIKE
                        '%stale pending approval request%'
                      OR later.detail LIKE
                        '%unknown pending approval request%'
                      OR later.detail LIKE
                        '%unknown pending permission request%'
                    )
                  )
                  OR (activity.kind = 'user-input.requested' AND later.kind = 'user-input.resolved')
                  OR (
                    activity.kind = 'user-input.requested'
                    AND later.kind = 'provider.user-input.respond.failed'
                    AND (
                      later.detail LIKE
                        '%stale pending user-input request%'
                      OR later.detail LIKE
                        '%unknown pending user-input request%'
                    )
                  )
                )
                AND (
                  CASE WHEN later.sequence IS NULL THEN 0 ELSE 1 END >
                    CASE WHEN activity.sequence IS NULL THEN 0 ELSE 1 END
                  OR (
                    CASE WHEN later.sequence IS NULL THEN 0 ELSE 1 END =
                      CASE WHEN activity.sequence IS NULL THEN 0 ELSE 1 END
                    AND COALESCE(later.sequence, -1) > COALESCE(activity.sequence, -1)
                  )
                  OR (
                    CASE WHEN later.sequence IS NULL THEN 0 ELSE 1 END =
                      CASE WHEN activity.sequence IS NULL THEN 0 ELSE 1 END
                    AND COALESCE(later.sequence, -1) = COALESCE(activity.sequence, -1)
                    AND later.created_at > activity.created_at
                  )
                  OR (
                    CASE WHEN later.sequence IS NULL THEN 0 ELSE 1 END =
                      CASE WHEN activity.sequence IS NULL THEN 0 ELSE 1 END
                    AND COALESCE(later.sequence, -1) = COALESCE(activity.sequence, -1)
                    AND later.created_at = activity.created_at
                    AND later.activity_id > activity.activity_id
                  )
                )
            )
        )
        SELECT
          activity.activity_id AS "activityId",
          activity.thread_id AS "threadId",
          activity.turn_id AS "turnId",
          activity.tone,
          activity.kind,
          activity.summary,
          CASE WHEN activity.kind = 'context-window.updated' THEN COALESCE((
            SELECT CASE WHEN json_type(totals, '$.inputTokens') = 'integer'
              AND json_type(totals, '$.outputTokens') = 'integer'
              THEN json_patch(activity.payload_json, json_object(
                'cumulativeUsage', json_object(
                  'inputTokens', json_extract(totals, '$.inputTokens'),
                  'outputTokens', json_extract(totals, '$.outputTokens'),
                  'cachedInputTokens', json_extract(totals, '$.cachedInputTokens'),
                  'cacheCreationInputTokens', json_extract(totals, '$.cacheWriteInputTokens')
                ),
                'usageSessionId', session_id
              )) END
            FROM (
              SELECT json_extract(event_json, '$.raw.payload.tokenUsage.total') AS totals,
                json_extract(event_json, '$.providerRefs.providerThreadId') ||
                CASE WHEN json_type(event_json, '$.lifecycleGeneration') = 'text'
                  THEN ':' || json_extract(event_json, '$.lifecycleGeneration') ELSE '' END AS session_id
              FROM provider_runtime_events
              WHERE event_id = activity.activity_id AND thread_id = activity.thread_id
                AND json_extract(event_json, '$.provider') = 'codex'
            )
          ), activity.payload_json) ELSE activity.payload_json END AS "payload",
          activity.sequence,
          CASE WHEN activity.sequence IS NOT NULL AND ${isOrchestrationSequence}
            THEN 'orchestration' END AS "sequenceSource",
          activity.created_at AS "createdAt"
        FROM selected_activities
        -- Drive from the bounded surviving id set so SQLite seeks only those rows
        -- by primary key instead of scanning every activity in the thread.
        CROSS JOIN projection_thread_activities AS activity
          ON activity.activity_id = selected_activities.activity_id
        WHERE activity.thread_id = ${threadId}
        -- Oldest first in the window's own order, so a client that trims its
        -- oldest rows trims by time rather than by a mixed sequence.
        ORDER BY
          activity.created_at ASC,
          CASE WHEN activity.sequence IS NULL THEN 0 ELSE 1 END ASC,
          activity.sequence ASC,
          CASE
            WHEN activity.kind LIKE '%.started' THEN 0
            WHEN activity.kind LIKE '%.completed' OR activity.kind LIKE '%.resolved' THEN 2
            ELSE 1
          END ASC,
          activity.activity_id ASC
      `.pipe(
      Effect.flatMap((rows) =>
        decodeRowsWithSchemaFallback<ProjectionThreadActivityDbRow>(
          rows,
          tryDecodeProjectionThreadActivityRowFast,
          ProjectionThreadActivityDbRowSchema,
        ),
      ),
    );

  const listThreadPreviewActivityRowsByThread = SqlSchema.findAll({
    Request: Schema.Struct({
      threadId: ThreadId,
      maxActivities: Schema.Number,
    }),
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId, maxActivities }) =>
      sql`
        SELECT
          activity.activity_id AS "activityId",
          activity.thread_id AS "threadId",
          activity.turn_id AS "turnId",
          activity.tone,
          activity.kind,
          activity.summary,
          activity.payload_json AS "payload",
          activity.sequence,
          CASE WHEN activity.sequence IS NOT NULL AND ${isOrchestrationSequence}
            THEN 'orchestration' END AS "sequenceSource",
          activity.created_at AS "createdAt"
        FROM (
          SELECT rowid
          FROM projection_thread_activities
          WHERE thread_id = ${threadId}
          ORDER BY ${activityWindowOrderDesc}
          LIMIT ${Math.max(1, Math.floor(maxActivities))}
        ) AS latest
        JOIN projection_thread_activities AS activity
          ON activity.rowid = latest.rowid
        ORDER BY
          activity.created_at ASC,
          CASE WHEN activity.sequence IS NULL THEN 0 ELSE 1 END ASC,
          activity.sequence ASC,
          activity.activity_id ASC
      `,
  });

  const listPendingInteractionRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: OrchestrationPendingInteraction,
    execute: ({ threadId }) => sql`
      SELECT
        interaction_kind AS "interactionKind",
        request_id AS "requestId",
        thread_id AS "threadId",
        turn_id AS "turnId",
        lifecycle_generation AS "lifecycleGeneration",
        status,
        decision,
        response_command_id AS "responseCommandId",
        response_requested_at AS "responseRequestedAt",
        created_at AS "createdAt",
        resolved_at AS "resolvedAt"
      FROM projection_pending_interactions
      WHERE thread_id = ${threadId}
        AND status <> 'confirmed'
      ORDER BY created_at ASC, interaction_kind ASC, request_id ASC
    `,
  });

  const ThreadIdsLookupInput = Schema.Struct({ threadIds: Schema.Array(ThreadId) });

  const listLatestThreadMessageActivityRows = SqlSchema.findAll({
    Request: ThreadIdsLookupInput,
    Result: ProjectionThreadActivityTimestampRowSchema,
    execute: ({ threadIds }) =>
      sql`
        SELECT
          messages.thread_id AS "threadId",
          MAX(messages.updated_at) AS "updatedAt"
        FROM projection_threads AS threads
        LEFT JOIN projection_thread_sessions AS sessions
          ON sessions.thread_id = threads.thread_id
        LEFT JOIN provider_session_runtime AS runtime
          ON runtime.thread_id = threads.thread_id
        LEFT JOIN projection_turns AS latest_turn
          ON latest_turn.thread_id = threads.thread_id
         AND latest_turn.turn_id = threads.latest_turn_id
        -- Keep message lookup after the small owner set so SQLite can bind
        -- both thread_id and the in-flight turn IDs before reading the index.
        CROSS JOIN projection_thread_messages AS messages
        WHERE threads.thread_id IN ${sql.in(threadIds)}
          AND messages.thread_id = threads.thread_id
          AND threads.deleted_at IS NULL
          AND messages.turn_id IN (
            sessions.active_turn_id,
            json_extract(runtime.runtime_payload_json, '$.activeTurnId'),
            CASE WHEN latest_turn.state = 'running' THEN latest_turn.turn_id END
          )
        GROUP BY threads.thread_id
      `,
  });

  const countThreadMessageRows = SqlSchema.findOne({
    Request: ThreadIdLookupInput,
    Result: Schema.Struct({ count: Schema.Number }),
    execute: ({ threadId }) =>
      sql`
        SELECT COUNT(*) AS count
        FROM projection_thread_messages
        WHERE thread_id = ${threadId}
      `,
  });

  const listThreadRowsByIds = ({ threadIds }: { readonly threadIds: ReadonlyArray<ThreadId> }) =>
    sql`
        ${selectThreads}
        WHERE thread_id IN ${sql.in(threadIds)}
          AND deleted_at IS NULL
        ORDER BY created_at ASC, thread_id ASC
      `.pipe(
      Effect.flatMap((rows) =>
        decodeRowsWithSchemaFallback<ProjectionThreadDbRowRaw>(
          rows,
          tryDecodeProjectionThreadRowFast,
          ProjectionThreadDbRowSchema,
        ),
      ),
    );

  // Rows are ordered in memory: with ORDER BY SQLite walks every activity of the thread (3 ms vs 0.1 ms on 4.4k).
  const listTaskLifecycleActivityRowsByThreads = SqlSchema.findAll({
    Request: Schema.Struct({ threadIds: Schema.Array(ThreadId), discovery: Schema.Boolean }),
    Result: TaskLifecycleActivityDbRowSchema,
    execute: ({ threadIds, discovery }) =>
      sql`
        SELECT
          activity_id AS "activityId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          kind,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM projection_thread_activities
        WHERE thread_id IN ${sql.in(threadIds)}
          AND ${taskLifecyclePredicate}
          ${
            discovery
              ? sql`AND CASE
                WHEN kind = 'task.updated' AND json_valid(payload_json) THEN
                  json_type(payload_json, '$.isBackgrounded') IS 'true'
                  OR COALESCE(json_extract(payload_json, '$.status'), 'running') IS NOT 'running'
                ELSE 1
              END`
              : sql``
          }
      `,
  });

  const listTaskLifecycleActivitiesByThreads: ProjectionSnapshotQueryShape["listTaskLifecycleActivitiesByThreads"] =
    (threadIds, mode) => {
      if (threadIds.length === 0) {
        return Effect.succeed([]);
      }
      return listTaskLifecycleActivityRowsByThreads({
        threadIds,
        discovery: mode === "discovery",
      }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.listTaskLifecycleActivitiesByThreads:query",
            "ProjectionSnapshotQuery.listTaskLifecycleActivitiesByThreads:decodeRows",
          ),
        ),
        Effect.map((rows): ReadonlyArray<ProjectionTaskLifecycleActivity> => {
          const rowsByThread = new Map<string, TaskLifecycleActivityDbRow[]>();
          for (const row of rows) {
            pushGrouped(rowsByThread, row.threadId, row);
          }
          const ordered: ProjectionTaskLifecycleActivity[] = [];
          for (const threadRows of rowsByThread.values()) {
            threadRows.sort(compareBackgroundTaskActivityRows);
            for (const row of threadRows) {
              ordered.push({
                id: row.activityId,
                threadId: row.threadId,
                turnId: row.turnId,
                kind: row.kind,
                payload: row.payload,
                ...(row.sequence !== null ? { sequence: row.sequence } : {}),
                createdAt: row.createdAt,
              });
            }
          }
          return ordered;
        }),
      );
    };

  const listBackgroundTaskActivityRowsByThreads = SqlSchema.findAll({
    Request: ThreadIdsLookupInput,
    Result: BackgroundTaskActivityDbRowSchema,
    execute: ({ threadIds }) =>
      sql`
        SELECT
          activity_id AS "activityId",
          thread_id AS "threadId",
          kind,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM projection_thread_activities
        WHERE kind IN ('task.updated', 'task.completed', 'runtime.warning')
          AND thread_id IN ${sql.in(threadIds)}
          AND (
            kind <> 'runtime.warning'
            OR json_extract(payload_json, '$.nativeEventType') = ${BACKGROUND_TASKS_CHANGED_NATIVE_EVENT_TYPE}
          )
      `,
  });

  const listLatestReplyRows = ({
    threadIds,
  }: {
    readonly threadIds: ReadonlyArray<ThreadId> | null;
  }) =>
    sql`
        SELECT
          latest.thread_id AS "threadId",
          substr(messages.text, 1, ${THREAD_LATEST_REPLY_PREVIEW_SOURCE_LENGTH}) AS "text",
          substr(messages.text, ${THREAD_LATEST_REPLY_PREVIEW_SOURCE_LENGTH + 1}, 1) <> ''
            AS "textTruncated",
          substr(messages.text_json, 1, ${THREAD_LATEST_REPLY_PREVIEW_ENCODED_SOURCE_LENGTH})
            AS "encodedText",
          coalesce(
            substr(messages.text_json, ${THREAD_LATEST_REPLY_PREVIEW_ENCODED_SOURCE_LENGTH + 1}, 1) <> '',
            0
          ) AS "encodedTextTruncated"
        FROM (
          SELECT
            threads.thread_id,
            (
              SELECT candidate.message_id
              FROM projection_thread_messages AS candidate
              WHERE candidate.thread_id = threads.thread_id
                AND candidate.role = 'assistant'
                AND candidate.is_streaming = 0
                AND (candidate.text <> '' OR candidate.text_json IS NOT NULL)
              ORDER BY candidate.created_at DESC, candidate.message_id DESC
              LIMIT 1
            ) AS message_id
          FROM projection_threads AS threads
          WHERE threads.deleted_at IS NULL
            AND threads.archived_at IS NULL
            ${threadIds === null ? sql`` : sql`AND threads.thread_id IN ${sql.in(threadIds)}`}
        ) AS latest
        CROSS JOIN projection_thread_messages AS messages
        WHERE messages.thread_id = latest.thread_id
          AND messages.message_id = latest.message_id
      `.pipe(
      Effect.flatMap((rows) =>
        decodeRowsWithSchemaFallback<ThreadLatestReplyDbRow>(
          rows,
          tryDecodeThreadLatestReplyRowFast,
          ThreadLatestReplyDbRowSchema,
        ),
      ),
    );

  const listThreadSessionRowsByThreads = ({
    threadIds,
  }: {
    readonly threadIds: ReadonlyArray<ThreadId>;
  }) =>
    sql`
        SELECT
          thread_id AS "threadId",
          status,
          provider_name AS "providerName",
          provider_instance_id AS "providerInstanceId",
          supports_native_turn_steering AS "supportsNativeTurnSteering",
          provider_session_id AS "providerSessionId",
          provider_thread_id AS "providerThreadId",
          runtime_mode AS "runtimeMode",
          active_turn_id AS "activeTurnId",
          last_error AS "lastError",
          last_activity_at AS "lastActivityAt",
          last_progress_at AS "lastProgressAt",
          updated_at AS "updatedAt"
        FROM projection_thread_sessions
        WHERE thread_id IN ${sql.in(threadIds)}
        ORDER BY thread_id ASC
      `.pipe(
      Effect.flatMap((rows) =>
        decodeRowsWithSchemaFallback<ProjectionThreadSessionDbRow>(
          rows,
          tryDecodeProjectionThreadSessionRowFast,
          ProjectionThreadSessionDbRowSchema,
        ),
      ),
    );

  const listLatestTurnRowsByThreads = ({
    threadIds,
  }: {
    readonly threadIds: ReadonlyArray<ThreadId>;
  }) =>
    sql`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          state,
          requested_at AS "requestedAt",
          started_at AS "startedAt",
          completed_at AS "completedAt",
          pending_message_id AS "pendingMessageId",
          assistant_message_id AS "assistantMessageId",
          source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          source_proposed_plan_id AS "sourceProposedPlanId"
        FROM projection_turns
        WHERE row_id IN (
          SELECT (
            SELECT row_id FROM projection_turns
            WHERE thread_id = threads.thread_id
            ${latestTurnOrder}
          )
          FROM projection_threads AS threads
          WHERE threads.thread_id IN ${sql.in(threadIds)}
        )
        ORDER BY thread_id ASC
      `.pipe(
      Effect.flatMap((rows) =>
        decodeRowsWithSchemaFallback<ProjectionLatestTurnDbRow>(
          rows,
          tryDecodeProjectionLatestTurnRowFast,
          ProjectionLatestTurnDbRowSchema,
        ),
      ),
    );

  const getThreadSessionRowByThread = ({ threadId }: { readonly threadId: ThreadId }) =>
    sql`
        SELECT
          thread_id AS "threadId",
          status,
          provider_name AS "providerName",
          provider_instance_id AS "providerInstanceId",
          supports_native_turn_steering AS "supportsNativeTurnSteering",
          provider_session_id AS "providerSessionId",
          provider_thread_id AS "providerThreadId",
          runtime_mode AS "runtimeMode",
          active_turn_id AS "activeTurnId",
          last_error AS "lastError",
          last_activity_at AS "lastActivityAt",
          last_progress_at AS "lastProgressAt",
          updated_at AS "updatedAt"
        FROM projection_thread_sessions
        WHERE thread_id = ${threadId}
        LIMIT 1
      `.pipe(
      Effect.flatMap((rows) =>
        decodeOptionRowWithSchemaFallback<ProjectionThreadSessionDbRow>(
          rows,
          tryDecodeProjectionThreadSessionRowFast,
          ProjectionThreadSessionDbRowSchema,
        ),
      ),
    );

  const getLatestTurnRowByThread = ({ threadId }: { readonly threadId: ThreadId }) =>
    sql`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          state,
          requested_at AS "requestedAt",
          started_at AS "startedAt",
          completed_at AS "completedAt",
          pending_message_id AS "pendingMessageId",
          assistant_message_id AS "assistantMessageId",
          source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          source_proposed_plan_id AS "sourceProposedPlanId"
        FROM projection_turns
        WHERE thread_id = ${threadId}
        ${latestTurnOrder}
      `.pipe(
      Effect.flatMap((rows) =>
        decodeOptionRowWithSchemaFallback<ProjectionLatestTurnDbRow>(
          rows,
          tryDecodeProjectionLatestTurnRowFast,
          ProjectionLatestTurnDbRowSchema,
        ),
      ),
    );

  const getLatestTurnByThreadId: ProjectionSnapshotQueryShape["getLatestTurnByThreadId"] = (
    threadId,
  ) =>
    getLatestTurnRowByThread({ threadId }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getLatestTurnByThreadId:query",
          "ProjectionSnapshotQuery.getLatestTurnByThreadId:decodeRow",
        ),
      ),
      Effect.map((row) => Option.getOrNull(Option.map(row, toProjectedLatestTurn))),
    );

  const getThreadCheckpointContextThreadRow = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadCheckpointContextThreadRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          threads.thread_id AS "threadId",
          threads.project_id AS "projectId",
          projects.kind AS "projectKind",
          projects.workspace_root AS "workspaceRoot",
          threads.env_mode AS "envMode",
          threads.worktree_path AS "worktreePath",
          threads.working_directory AS "workingDirectory"
        FROM projection_threads AS threads
        INNER JOIN projection_projects AS projects
          ON projects.project_id = threads.project_id
        WHERE threads.thread_id = ${threadId}
          AND threads.deleted_at IS NULL
        LIMIT 1
      `,
  });

  // A user message is written when it is sent, before the turn it requests
  // exists (a queued request waits for the running turn). The turn projection
  // links them once the turn starts.
  const listTurnRequestMessageRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: TurnRequestMessageDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          turn_id AS "turnId",
          pending_message_id AS "messageId"
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND turn_id IS NOT NULL
          AND pending_message_id IS NOT NULL
      `,
  });

  const listCheckpointRowsByThread = ({
    threadId,
    includeLiveCheckpoints,
  }: {
    readonly threadId: ThreadId;
    readonly includeLiveCheckpoints?: boolean | undefined;
  }) =>
    sql`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          checkpoint_turn_count AS "checkpointTurnCount",
          checkpoint_ref AS "checkpointRef",
          checkpoint_status AS "status",
          checkpoint_files_json AS "files",
          assistant_message_id AS "assistantMessageId",
          started_at AS "startedAt",
          COALESCE(completed_at, started_at, requested_at) AS "completedAt"
        FROM projection_turns
        -- Default reads retain the completed-checkpoint contract. The read-only
        -- diff query and client hydration opt into live placeholders explicitly.
        WHERE thread_id = ${threadId}
          AND checkpoint_turn_count IS NOT NULL
          AND (
            completed_at IS NOT NULL
            OR (${includeLiveCheckpoints ? 1 : 0} AND checkpoint_status = 'missing'
              AND checkpoint_ref LIKE 'provider-diff:%')
          )
        ORDER BY checkpoint_turn_count ASC
      `.pipe(
      Effect.flatMap((rows) =>
        decodeRowsWithSchemaFallback<ProjectionCheckpointDbRow>(
          rows,
          tryDecodeProjectionCheckpointRowFast,
          ProjectionCheckpointDbRowSchema,
        ),
      ),
    );

  const getMaxCheckpointTurnCountRowByThread = SqlSchema.findOne({
    Request: ThreadIdLookupInput,
    Result: Schema.Struct({ maxCheckpointTurnCount: Schema.NullOr(Schema.Number) }),
    execute: ({ threadId }) =>
      sql`
        SELECT MAX(checkpoint_turn_count) AS "maxCheckpointTurnCount"
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND checkpoint_turn_count IS NOT NULL
          AND completed_at IS NOT NULL
      `,
  });

  const getCheckpointRowByThreadTurn = SqlSchema.findOneOption({
    Request: ThreadTurnLookupInput,
    Result: ProjectionCheckpointDbRowSchema,
    execute: ({ threadId, turnId }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          checkpoint_turn_count AS "checkpointTurnCount",
          checkpoint_ref AS "checkpointRef",
          checkpoint_status AS "status",
          checkpoint_files_json AS "files",
          assistant_message_id AS "assistantMessageId",
          started_at AS "startedAt",
          COALESCE(completed_at, started_at, requested_at) AS "completedAt"
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND turn_id = ${turnId}
          AND checkpoint_turn_count IS NOT NULL
          AND completed_at IS NOT NULL
        LIMIT 1
      `,
  });

  const listFileChangeActivityPayloadsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionFileChangeActivityPayloadDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT payload_json AS "payload"
        FROM projection_thread_activities
        WHERE thread_id = ${threadId}
          AND (
            (kind = 'tool.completed' AND json_extract(payload_json, '$.itemType') = 'file_change')
            OR kind = ${STUDIO_OUTPUTS_ACTIVITY_KIND}
          )
        ORDER BY created_at DESC, activity_id DESC
        LIMIT ${MAX_THREAD_FILE_CHANGE_ACTIVITIES}
      `,
  });

  // Keep independent of the thread-detail activity window: a long turn can emit far more activities before its terminal event.
  const listGeneratedImageActivityRowsByTurn = SqlSchema.findAll({
    Request: ThreadTurnLookupInput,
    Result: ProjectionGeneratedImageActivityDbRowSchema,
    execute: ({ threadId, turnId }) =>
      sql`
        SELECT kind, payload_json AS "payload"
        FROM projection_thread_activities
        WHERE thread_id = ${threadId}
          AND turn_id = ${turnId}
          AND (
            (kind = 'tool.completed' AND json_extract(payload_json, '$.itemType') = 'image_generation')
            OR (
              kind = ${STUDIO_OUTPUTS_ACTIVITY_KIND}
              AND json_type(payload_json, '$.data.generatedImage') = 'object'
            )
          )
        -- Provider replay can project the same completion more than once. Collapse
        -- exact payload duplicates before applying the two-records-per-image cap.
        GROUP BY kind, payload_json
        ORDER BY MIN(created_at) ASC, MIN(activity_id) ASC
        LIMIT ${MAX_TURN_GENERATED_IMAGE_ACTIVITY_RECORDS}
      `,
  });

  const getFullThreadDiffContextRow = SqlSchema.findOneOption({
    Request: FullThreadDiffContextLookupInput,
    Result: ProjectionFullThreadDiffContextRowSchema,
    execute: ({ threadId, checkpointTurnCount }) =>
      sql`
        SELECT
          threads.thread_id AS "threadId",
          threads.project_id AS "projectId",
          projects.kind AS "projectKind",
          projects.workspace_root AS "workspaceRoot",
          threads.env_mode AS "envMode",
          threads.worktree_path AS "worktreePath",
          threads.working_directory AS "workingDirectory",
          (
            SELECT MAX(turns.checkpoint_turn_count)
            FROM projection_turns AS turns
            WHERE turns.thread_id = threads.thread_id
              AND turns.checkpoint_turn_count IS NOT NULL
              AND turns.completed_at IS NOT NULL
          ) AS "latestCheckpointTurnCount",
          (
            SELECT turns.checkpoint_ref
            FROM projection_turns AS turns
            WHERE turns.thread_id = threads.thread_id
              AND turns.checkpoint_turn_count IS NOT NULL
              AND turns.completed_at IS NOT NULL
            ORDER BY turns.checkpoint_turn_count ASC
            LIMIT 1
          ) AS "baselineCheckpointRef",
          (
            SELECT turns.checkpoint_ref
            FROM projection_turns AS turns
            WHERE turns.thread_id = threads.thread_id
              AND turns.checkpoint_turn_count = ${checkpointTurnCount}
              AND turns.completed_at IS NOT NULL
            LIMIT 1
          ) AS "toCheckpointRef"
        FROM projection_threads AS threads
        INNER JOIN projection_projects AS projects
          ON projects.project_id = threads.project_id
        WHERE threads.thread_id = ${threadId}
          AND threads.deleted_at IS NULL
        LIMIT 1
      `,
  });

  return {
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
  };
}
