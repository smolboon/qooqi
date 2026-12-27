// FILE: releasedSchemas.test.ts
// Purpose: Released-schema multi-hop persistence upgrade matrix backed by
//          declarative historical checkpoints (early baseline 15, mid-lineage 60/100,
//          pre-Wave-0 157, and pre-Swarms 158 -> HEAD 159), verifying zero data loss, SQLite
//          integrity/FK checks, replay/re-run idempotency, MigrationBackup
//          CoW/fallback restore pairing, and SqliteCompaction pairing.
// Layer: Persistence verification test

import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import checkpointsFixture from "./fixtures/releasedSchemaCheckpoints.json" with { type: "json" };
import {
  MigrationRecoveryRequiredError,
  inspectSqliteMigrationBackup,
  migrationBackupDirectory,
  migrationRecoveryMarkerPath,
  requireNoPendingMigrationRecovery,
  restoreMarkedMigrationBackup,
  runWithPreMigrationBackup,
  type MigrationSnapshotCopier,
} from "./MigrationBackup.ts";
import { LATEST_MIGRATION_ID, migrationEntries, runMigrations } from "./Migrations.ts";
import * as NodeSqliteClient from "./NodeSqliteClient.ts";
import {
  ORCHESTRATION_EVENT_COMPACTION_INDEX_NAME,
  REQUIRED_COMPACTION_PROJECTORS,
  REQUIRED_GLOBAL_COMPACTION_CONSUMERS,
  buildSelectCompactableOrchestrationEventsQuery,
  compactOrchestrationEvents,
  compactSqliteDatabase,
} from "./SqliteCompaction.ts";

interface ModelSelectionFixture {
  readonly provider: string;
  readonly model: string;
}

interface ProjectFixture {
  readonly projectId: string;
  readonly spaceId?: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly legacyDefaultModel?: string;
  readonly expectedProvider?: string;
  readonly expectedModel?: string;
  readonly modelSelection?: ModelSelectionFixture;
  readonly scriptsJson: string;
}

interface ThreadFixture {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly legacyModel?: string;
  readonly expectedProvider?: string;
  readonly expectedModel?: string;
  readonly modelSelection?: ModelSelectionFixture;
  readonly runtimeMode: string;
  readonly interactionMode: string;
  readonly envMode?: string;
}

interface MessageFixture {
  readonly messageId: string;
  readonly threadId: string;
  readonly turnId?: string;
  readonly role: string;
  readonly text: string;
  readonly sequence?: number;
  readonly chunkTextJson?: string;
}

interface TurnFixture {
  readonly threadId: string;
  readonly turnId: string;
  readonly pendingMessageId?: string;
  readonly assistantMessageId?: string;
  readonly state: string;
  readonly checkpointTurnCount?: number;
  readonly checkpointFilesJson: string;
}

interface ActivityFixture {
  readonly activityId: string;
  readonly threadId: string;
  readonly turnId?: string;
  readonly tone: string;
  readonly kind: string;
  readonly summary: string;
  readonly payload: Record<string, unknown>;
}

interface PendingApprovalFixture {
  readonly requestId: string;
  readonly threadId: string;
  readonly turnId?: string;
  readonly status: string;
  readonly lifecycleGeneration?: string;
}

interface PendingInteractionFixture {
  readonly interactionKind: string;
  readonly requestId: string;
  readonly threadId: string;
  readonly turnId?: string;
  readonly status: string;
}

interface AutomationFixture {
  readonly automationId: string;
  readonly projectId: string;
  readonly sourceThreadId?: string;
  readonly name: string;
  readonly prompt: string;
  readonly scheduleJson: string;
  readonly modelSelectionJson: string;
  readonly providerOptionsJson?: string;
  readonly run: {
    readonly runId: string;
    readonly threadId: string;
    readonly triggerType: string;
    readonly status: string;
  };
}

interface MateFixture {
  readonly projectId: string;
  readonly kind: string;
  readonly role: string;
  readonly mascotShape: string;
  readonly mascotColor: string;
}

interface OrchestrationEventFixture {
  readonly eventId: string;
  readonly aggregateKind: string;
  readonly streamId: string;
  readonly streamVersion: number;
  readonly eventType: string;
  readonly commandId: string;
  readonly actorKind: string;
  readonly payload?: Record<string, unknown>;
  readonly bulkyActivity?: {
    readonly activityId: string;
    readonly kind: string;
    readonly summary: string;
    readonly stdoutFillChar: string;
    readonly stdoutLength: number;
  };
  readonly bulkyMessage?: {
    readonly messageId: string;
    readonly role: string;
    readonly textFillChar: string;
    readonly textLength: number;
  };
}

interface CommandReceiptFixture {
  readonly commandId: string;
  readonly aggregateKind: string;
  readonly aggregateId: string;
  readonly resultSequence: number;
  readonly status: string;
}

interface SpaceFixture {
  readonly spaceId: string;
  readonly name: string;
  readonly icon: string;
  readonly sortOrder: number;
}

interface ReleasedCheckpointFixture {
  readonly id: string;
  readonly label: string;
  readonly toMigrationInclusive: number;
  readonly timestamp: string;
  readonly spaces?: readonly SpaceFixture[];
  readonly projects: readonly ProjectFixture[];
  readonly threads: readonly ThreadFixture[];
  readonly messages: readonly MessageFixture[];
  readonly turns: readonly TurnFixture[];
  readonly activities: readonly ActivityFixture[];
  readonly pendingApprovals?: readonly PendingApprovalFixture[];
  readonly pendingInteractions?: readonly PendingInteractionFixture[];
  readonly automations?: readonly AutomationFixture[];
  readonly mates?: readonly MateFixture[];
  readonly orchestrationEvents: readonly OrchestrationEventFixture[];
  readonly commandReceipts?: readonly CommandReceiptFixture[];
}

const checkpoints = checkpointsFixture.checkpoints as readonly ReleasedCheckpointFixture[];
const canonicalTrackerPairs = migrationEntries.map(([id, name]): readonly [number, string] => [
  id,
  name,
]);

const tempDirectories: Array<string> = [];

afterEach(async () => {
  await Promise.all(
    tempDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

async function makeTempDbPath(prefix: string): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), `qooqi-${prefix}-`));
  tempDirectories.push(directory);
  return path.join(directory, "state.sqlite");
}

const runWithMemoryDb = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(NodeSqliteClient.layerMemory())));

const runWithFileDb = <A, E>(dbPath: string, effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath }))));

function buildEventPayloadJson(event: OrchestrationEventFixture, timestamp: string): string {
  if (event.bulkyActivity) {
    const { activityId, kind, summary, stdoutFillChar, stdoutLength } = event.bulkyActivity;
    const payload =
      kind === "turn.completed"
        ? {
            usage: { inputTokens: 420, outputTokens: 180 },
            rawTrace: stdoutFillChar.repeat(stdoutLength),
          }
        : {
            itemType: "command_execution",
            toolName: "shell",
            status: "completed",
            stdout: stdoutFillChar.repeat(stdoutLength),
          };
    return JSON.stringify({
      threadId: event.streamId,
      activity: {
        id: activityId,
        tone: "tool",
        kind,
        summary,
        payload,
        turnId: null,
        createdAt: timestamp,
      },
    });
  }

  if (event.bulkyMessage) {
    const { messageId, role, textFillChar, textLength } = event.bulkyMessage;
    return JSON.stringify({
      threadId: event.streamId,
      messageId,
      role,
      text: textFillChar.repeat(textLength),
      turnId: null,
      streaming: false,
      source: "native",
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  }

  return JSON.stringify(event.payload ?? {});
}

const seedCheckpointFixture = (sql: SqlClient.SqlClient, checkpoint: ReleasedCheckpointFixture) =>
  Effect.gen(function* () {
    const ts = checkpoint.timestamp;
    const version = checkpoint.toMigrationInclusive;

    for (const space of checkpoint.spaces ?? []) {
      yield* sql`
        INSERT INTO projection_spaces (
          space_id, name, icon, sort_order, created_at, updated_at, deleted_at
        ) VALUES (
          ${space.spaceId}, ${space.name}, ${space.icon}, ${space.sortOrder}, ${ts}, ${ts}, NULL
        )
      `;
    }

    for (const project of checkpoint.projects) {
      if (version < 16) {
        yield* sql`
          INSERT INTO projection_projects (
            project_id, kind, title, workspace_root, default_model, scripts_json, created_at, updated_at
          ) VALUES (
            ${project.projectId}, 'project', ${project.title}, ${project.workspaceRoot},
            ${project.legacyDefaultModel ?? null}, ${project.scriptsJson}, ${ts}, ${ts}
          )
        `;
      } else if (version >= 79) {
        yield* sql`
          INSERT INTO projection_projects (
            project_id, kind, title, workspace_root, default_model_selection_json, scripts_json,
            space_id, created_at, updated_at
          ) VALUES (
            ${project.projectId}, 'project', ${project.title}, ${project.workspaceRoot},
            ${project.modelSelection ? JSON.stringify(project.modelSelection) : null},
            ${project.scriptsJson}, ${project.spaceId ?? null}, ${ts}, ${ts}
          )
        `;
      } else {
        yield* sql`
          INSERT INTO projection_projects (
            project_id, kind, title, workspace_root, default_model_selection_json, scripts_json,
            created_at, updated_at
          ) VALUES (
            ${project.projectId}, 'project', ${project.title}, ${project.workspaceRoot},
            ${project.modelSelection ? JSON.stringify(project.modelSelection) : null},
            ${project.scriptsJson}, ${ts}, ${ts}
          )
        `;
      }
    }

    for (const thread of checkpoint.threads) {
      if (version < 16) {
        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, model, created_at, updated_at,
            runtime_mode, interaction_mode
          ) VALUES (
            ${thread.threadId}, ${thread.projectId}, ${thread.title},
            ${thread.legacyModel ?? "gpt-5.4"}, ${ts}, ${ts},
            ${thread.runtimeMode}, ${thread.interactionMode}
          )
        `;
      } else {
        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, model_selection_json, created_at, updated_at,
            runtime_mode, interaction_mode, env_mode
          ) VALUES (
            ${thread.threadId}, ${thread.projectId}, ${thread.title},
            ${thread.modelSelection ? JSON.stringify(thread.modelSelection) : null},
            ${ts}, ${ts}, ${thread.runtimeMode}, ${thread.interactionMode},
            ${thread.envMode ?? "local"}
          )
        `;
      }
    }

    for (const message of checkpoint.messages) {
      if (version >= 63 && message.sequence !== undefined) {
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, is_streaming, sequence, created_at, updated_at
          ) VALUES (
            ${message.messageId}, ${message.threadId}, ${message.turnId ?? null},
            ${message.role}, ${message.text}, 0, ${message.sequence}, ${ts}, ${ts}
          )
        `;
      } else {
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
          ) VALUES (
            ${message.messageId}, ${message.threadId}, ${message.turnId ?? null},
            ${message.role}, ${message.text}, 0, ${ts}, ${ts}
          )
        `;
      }
      if (version >= 100 && message.chunkTextJson !== undefined) {
        yield* sql`
          INSERT INTO message_text_chunks (
            thread_id, message_id, event_sequence, segment_sequence, text_json, updated_at
          ) VALUES (
            ${message.threadId}, ${message.messageId}, ${message.sequence ?? 1}, 0,
            ${message.chunkTextJson}, ${ts}
          )
        `;
      }
    }

    for (const turn of checkpoint.turns) {
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, checkpoint_turn_count, checkpoint_files_json
        ) VALUES (
          ${turn.threadId}, ${turn.turnId}, ${turn.pendingMessageId ?? null},
          ${turn.assistantMessageId ?? null}, ${turn.state}, ${ts},
          ${turn.checkpointTurnCount ?? null}, ${turn.checkpointFilesJson}
        )
      `;
    }

    for (const activity of checkpoint.activities) {
      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
        ) VALUES (
          ${activity.activityId}, ${activity.threadId}, ${activity.turnId ?? null},
          ${activity.tone}, ${activity.kind}, ${activity.summary},
          ${JSON.stringify(activity.payload)}, ${ts}
        )
      `;
    }

    for (const approval of checkpoint.pendingApprovals ?? []) {
      if (version >= 60 && approval.lifecycleGeneration !== undefined) {
        yield* sql`
          INSERT INTO projection_pending_approvals (
            request_id, thread_id, turn_id, status, decision, created_at, resolved_at,
            lifecycle_generation
          ) VALUES (
            ${approval.requestId}, ${approval.threadId}, ${approval.turnId ?? null},
            ${approval.status}, NULL, ${ts}, NULL, ${approval.lifecycleGeneration}
          )
        `;
      } else {
        yield* sql`
          INSERT INTO projection_pending_approvals (
            request_id, thread_id, turn_id, status, decision, created_at, resolved_at
          ) VALUES (
            ${approval.requestId}, ${approval.threadId}, ${approval.turnId ?? null},
            ${approval.status}, NULL, ${ts}, NULL
          )
        `;
      }
    }

    for (const interaction of checkpoint.pendingInteractions ?? []) {
      yield* sql`
        INSERT INTO projection_pending_interactions (
          interaction_kind, request_id, thread_id, turn_id, status, created_at
        ) VALUES (
          ${interaction.interactionKind}, ${interaction.requestId}, ${interaction.threadId},
          ${interaction.turnId ?? null}, ${interaction.status}, ${ts}
        )
      `;
    }

    for (const automation of checkpoint.automations ?? []) {
      yield* sql`
        INSERT INTO automation_definitions (
          automation_id, project_id, source_thread_id, name, prompt, schedule_json,
          enabled, next_run_at, model_selection_json, provider_options_json,
          runtime_mode, interaction_mode, worktree_mode, mode, target_thread_id,
          max_iterations, stop_on_error, minimum_interval_seconds, max_runtime_seconds,
          retry_policy_json, misfire_policy, acknowledged_risks_json, iteration_count,
          created_at, updated_at, archived_at
        ) VALUES (
          ${automation.automationId}, ${automation.projectId}, ${automation.sourceThreadId ?? null},
          ${automation.name}, ${automation.prompt}, ${automation.scheduleJson},
          1, ${ts}, ${automation.modelSelectionJson}, ${automation.providerOptionsJson ?? null},
          'full-access', 'default', 'shared', 'new-thread', NULL,
          10, 1, 60, 300,
          '{"type":"none"}', 'skip', '[]', 0,
          ${ts}, ${ts}, NULL
        )
      `;
      yield* sql`
        INSERT INTO automation_runs (
          run_id, automation_id, project_id, thread_id, turn_id, trigger_type, status,
          scheduled_for, permission_snapshot_json, created_at, updated_at
        ) VALUES (
          ${automation.run.runId}, ${automation.automationId}, ${automation.projectId},
          ${automation.run.threadId}, NULL, ${automation.run.triggerType}, ${automation.run.status},
          ${ts}, '{"runtimeMode":"full-access","interactionMode":"default","worktreeMode":"shared"}',
          ${ts}, ${ts}
        )
      `;
    }

    for (const mate of checkpoint.mates ?? []) {
      yield* sql`
        INSERT INTO mate_profiles (
          project_id, kind, role, mascot_shape, mascot_color, scope_json,
          autonomy, pinned_skills_json, pinned, revision, created_at, updated_at
        ) VALUES (
          ${mate.projectId}, ${mate.kind}, ${mate.role}, ${mate.mascotShape},
          ${mate.mascotColor}, '{}', 'ask', '[]', 0, 1, ${ts}, ${ts}
        )
      `;
    }

    for (const event of checkpoint.orchestrationEvents) {
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, command_id, causation_event_id, correlation_id,
          actor_kind, payload_json, metadata_json
        ) VALUES (
          ${event.eventId}, ${event.aggregateKind}, ${event.streamId}, ${event.streamVersion},
          ${event.eventType}, ${ts}, ${event.commandId}, NULL, NULL,
          ${event.actorKind}, ${buildEventPayloadJson(event, ts)}, '{}'
        )
      `;
    }

    for (const receipt of checkpoint.commandReceipts ?? []) {
      yield* sql`
        INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status
        ) VALUES (
          ${receipt.commandId}, ${receipt.aggregateKind}, ${receipt.aggregateId},
          ${ts}, ${receipt.resultSequence}, ${receipt.status}
        )
      `;
    }
  });

const assertCheckpointDataPreserved = (
  sql: SqlClient.SqlClient,
  checkpoint: ReleasedCheckpointFixture,
) =>
  Effect.gen(function* () {
    for (const space of checkpoint.spaces ?? []) {
      const rows = yield* sql<{ readonly spaceId: string; readonly name: string }>`
        SELECT space_id AS "spaceId", name
        FROM projection_spaces
        WHERE space_id = ${space.spaceId}
      `;
      expect(rows).toEqual([{ spaceId: space.spaceId, name: space.name }]);
    }

    for (const project of checkpoint.projects) {
      const rows = yield* sql<{
        readonly projectId: string;
        readonly title: string;
        readonly defaultModelSelectionJson: string | null;
      }>`
        SELECT
          project_id AS "projectId",
          title,
          default_model_selection_json AS "defaultModelSelectionJson"
        FROM projection_projects
        WHERE project_id = ${project.projectId}
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.title).toBe(project.title);
      if (project.expectedProvider && project.expectedModel) {
        const parsed = JSON.parse(rows[0]!.defaultModelSelectionJson ?? "null") as {
          readonly provider?: string;
          readonly model?: string;
        } | null;
        expect(parsed).toMatchObject({
          provider: project.expectedProvider,
          model: project.expectedModel,
        });
      }
    }

    for (const thread of checkpoint.threads) {
      const rows = yield* sql<{
        readonly threadId: string;
        readonly title: string;
        readonly modelSelectionJson: string | null;
      }>`
        SELECT
          thread_id AS "threadId",
          title,
          model_selection_json AS "modelSelectionJson"
        FROM projection_threads
        WHERE thread_id = ${thread.threadId}
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.title).toBe(thread.title);
      if (thread.expectedProvider && thread.expectedModel) {
        const parsed = JSON.parse(rows[0]!.modelSelectionJson ?? "null") as {
          readonly provider?: string;
          readonly model?: string;
        } | null;
        expect(parsed).toMatchObject({
          provider: thread.expectedProvider,
          model: thread.expectedModel,
        });
      }
    }

    for (const message of checkpoint.messages) {
      const rows = yield* sql<{
        readonly threadId: string;
        readonly messageId: string;
        readonly role: string;
        readonly text: string;
      }>`
        SELECT
          thread_id AS "threadId",
          message_id AS "messageId",
          role,
          text
        FROM projection_thread_messages
        WHERE thread_id = ${message.threadId} AND message_id = ${message.messageId}
      `;
      expect(rows).toEqual([
        {
          threadId: message.threadId,
          messageId: message.messageId,
          role: message.role,
          text: message.text,
        },
      ]);
      if (message.chunkTextJson !== undefined) {
        const chunks = yield* sql<{ readonly textJson: string }>`
          SELECT text_json AS "textJson"
          FROM message_text_chunks
          WHERE thread_id = ${message.threadId} AND message_id = ${message.messageId}
        `;
        expect(chunks).toEqual([{ textJson: message.chunkTextJson }]);
      }
    }

    for (const turn of checkpoint.turns) {
      const rows = yield* sql<{
        readonly turnId: string;
        readonly state: string;
        readonly checkpointFilesJson: string;
      }>`
        SELECT
          turn_id AS "turnId",
          state,
          checkpoint_files_json AS "checkpointFilesJson"
        FROM projection_turns
        WHERE thread_id = ${turn.threadId} AND turn_id = ${turn.turnId}
      `;
      expect(rows).toEqual([
        {
          turnId: turn.turnId,
          state: turn.state,
          checkpointFilesJson: turn.checkpointFilesJson,
        },
      ]);
    }

    for (const activity of checkpoint.activities) {
      const rows = yield* sql<{
        readonly activityId: string;
        readonly kind: string;
        readonly summary: string;
      }>`
        SELECT activity_id AS "activityId", kind, summary
        FROM projection_thread_activities
        WHERE activity_id = ${activity.activityId}
      `;
      expect(rows).toEqual([
        {
          activityId: activity.activityId,
          kind: activity.kind,
          summary: activity.summary,
        },
      ]);
    }

    // Legacy projection_pending_approvals are consolidated into projection_pending_interactions by migration 62.
    for (const approval of checkpoint.pendingApprovals ?? []) {
      const rows = yield* sql<{
        readonly interactionKind: string;
        readonly requestId: string;
        readonly status: string;
        readonly lifecycleGeneration: string | null;
      }>`
        SELECT
          interaction_kind AS "interactionKind",
          request_id AS "requestId",
          status,
          lifecycle_generation AS "lifecycleGeneration"
        FROM projection_pending_interactions
        WHERE thread_id = ${approval.threadId} AND request_id = ${approval.requestId}
      `;
      expect(rows).toEqual([
        {
          interactionKind: "approval",
          requestId: approval.requestId,
          status: approval.status,
          lifecycleGeneration: approval.lifecycleGeneration ?? null,
        },
      ]);
    }

    for (const interaction of checkpoint.pendingInteractions ?? []) {
      const rows = yield* sql<{
        readonly interactionKind: string;
        readonly requestId: string;
        readonly status: string;
      }>`
        SELECT
          interaction_kind AS "interactionKind",
          request_id AS "requestId",
          status
        FROM projection_pending_interactions
        WHERE thread_id = ${interaction.threadId} AND request_id = ${interaction.requestId}
      `;
      expect(rows).toEqual([
        {
          interactionKind: interaction.interactionKind,
          requestId: interaction.requestId,
          status: interaction.status,
        },
      ]);
    }

    for (const automation of checkpoint.automations ?? []) {
      const defs = yield* sql<{
        readonly automationId: string;
        readonly name: string;
        readonly providerOptionsJson: string | null;
      }>`
        SELECT
          automation_id AS "automationId",
          name,
          provider_options_json AS "providerOptionsJson"
        FROM automation_definitions
        WHERE automation_id = ${automation.automationId}
      `;
      expect(defs).toHaveLength(1);
      expect(defs[0]!.name).toBe(automation.name);
      // Migration 121 clears legacy provider_options_json on automation_definitions.
      expect(defs[0]!.providerOptionsJson).toBeNull();

      const runs = yield* sql<{ readonly runId: string; readonly status: string }>`
        SELECT run_id AS "runId", status
        FROM automation_runs
        WHERE run_id = ${automation.run.runId}
      `;
      expect(runs).toEqual([{ runId: automation.run.runId, status: automation.run.status }]);
    }

    for (const mate of checkpoint.mates ?? []) {
      const rows = yield* sql<{ readonly projectId: string; readonly role: string }>`
        SELECT project_id AS "projectId", role
        FROM mate_profiles
        WHERE project_id = ${mate.projectId}
      `;
      expect(rows).toEqual([{ projectId: mate.projectId, role: mate.role }]);
    }

    for (const event of checkpoint.orchestrationEvents) {
      const rows = yield* sql<{
        readonly eventId: string;
        readonly eventType: string;
        readonly payloadJson: string;
      }>`
        SELECT
          event_id AS "eventId",
          event_type AS "eventType",
          payload_json AS "payloadJson"
        FROM orchestration_events
        WHERE event_id = ${event.eventId}
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.eventType).toBe(event.eventType);

      const parsed = JSON.parse(rows[0]!.payloadJson) as Record<string, unknown>;
      if (event.eventId === "evt-m100-secret-1") {
        // Migration 123 scrubs opencode secrets while preserving serverUrl.
        const opencode = (
          parsed.providerOptions as {
            readonly opencode: {
              readonly serverUrl: string;
              readonly serverPassword?: unknown;
              readonly environment: Record<string, unknown>;
            };
          }
        ).opencode;
        expect(opencode.serverUrl).toBe("https://opencode.example.test");
        expect(opencode.serverPassword).toBeUndefined();
        expect(opencode.environment).toEqual({});
      }
      if (event.eventId === "evt-early-proj-1") {
        expect(parsed.defaultModelSelection).toEqual({
          provider: "claudeAgent",
          model: "claude-opus-4-6",
        });
      }
      if (event.eventId === "evt-early-thread-1") {
        expect(parsed.modelSelection).toEqual({
          provider: "codex",
          model: "gpt-5.4",
        });
      }
    }

    for (const receipt of checkpoint.commandReceipts ?? []) {
      const rows = yield* sql<{ readonly commandId: string; readonly status: string }>`
        SELECT command_id AS "commandId", status
        FROM orchestration_command_receipts
        WHERE command_id = ${receipt.commandId}
      `;
      expect(rows).toEqual([{ commandId: receipt.commandId, status: receipt.status }]);
    }
  });

const readSchemaSnapshot = (sql: SqlClient.SqlClient) =>
  sql<{ readonly type: string; readonly name: string; readonly sql: string | null }>`
    SELECT type, name, sql
    FROM sqlite_master
    WHERE name NOT LIKE 'sqlite_%'
    ORDER BY type, name
  `;

const assertIntegrityTrackerAndIdempotency = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const integrity = yield* sql<{ readonly integrity_check: string }>`PRAGMA integrity_check`;
    expect(integrity).toEqual([{ integrity_check: "ok" }]);

    const fkViolations = yield* sql<Record<string, unknown>>`PRAGMA foreign_key_check`;
    expect(fkViolations).toEqual([]);

    const tracker = yield* sql<{ readonly migration_id: number; readonly name: string }>`
      SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id ASC
    `;
    expect(tracker.map((row): readonly [number, string] => [row.migration_id, row.name])).toEqual(
      canonicalTrackerPairs,
    );

    const compactionIndex = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master
      WHERE type = 'index' AND name = ${ORCHESTRATION_EVENT_COMPACTION_INDEX_NAME}
    `;
    expect(compactionIndex).toEqual([{ name: ORCHESTRATION_EVENT_COMPACTION_INDEX_NAME }]);

    const swarmTables = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name IN ('swarms', 'swarm_tasks')
      ORDER BY name ASC
    `;
    expect(swarmTables).toEqual([{ name: "swarm_tasks" }, { name: "swarms" }]);

    const schemaBeforeRerun = yield* readSchemaSnapshot(sql);
    const rerun = yield* runMigrations();
    expect(rerun).toEqual([]);
    expect(yield* readSchemaSnapshot(sql)).toEqual(schemaBeforeRerun);

    // Verify replay safety from migration 54 onward (reconciled replay window).
    yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 54`;
    const replayed = yield* runMigrations();
    expect(replayed[0]?.[0]).toBe(54);
    expect(replayed[replayed.length - 1]?.[0]).toBe(LATEST_MIGRATION_ID);
    expect(yield* readSchemaSnapshot(sql)).toEqual(schemaBeforeRerun);

    expect(yield* sql<{ readonly integrity_check: string }>`PRAGMA integrity_check`).toEqual([
      { integrity_check: "ok" },
    ]);
    expect(yield* sql<Record<string, unknown>>`PRAGMA foreign_key_check`).toEqual([]);
  });

const advanceCompactionCursors = (sql: SqlClient.SqlClient, sequence: number, updatedAt: string) =>
  Effect.gen(function* () {
    for (const projector of REQUIRED_COMPACTION_PROJECTORS) {
      yield* sql`
        INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
        VALUES (${projector}, ${sequence}, ${updatedAt})
        ON CONFLICT (projector) DO UPDATE SET
          last_applied_sequence = excluded.last_applied_sequence,
          updated_at = excluded.updated_at
      `;
    }
    for (const consumer of [
      ...REQUIRED_GLOBAL_COMPACTION_CONSUMERS,
      "checkpoint-reactor.domain.v1",
    ]) {
      yield* sql`
        INSERT INTO orchestration_consumer_state (
          consumer_name, last_acked_sequence, created_at, updated_at
        ) VALUES (${consumer}, ${sequence}, ${updatedAt}, ${updatedAt})
        ON CONFLICT (consumer_name) DO UPDATE SET
          last_acked_sequence = excluded.last_acked_sequence,
          updated_at = excluded.updated_at
      `;
    }
  });

async function listMigrationBackups(dbPath: string): Promise<Array<string>> {
  const dir = migrationBackupDirectory(dbPath);
  const names = await fs.readdir(dir).catch((cause) => {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw cause;
  });
  return names
    .filter((name) => name.endsWith(".sqlite") || name.endsWith(".sqlite.gz"))
    .map((name) => path.join(dir, name));
}

describe("released-schema multi-hop persistence matrix", () => {
  it("tracks current HEAD (159) in the declarative checkpoint fixture", () => {
    expect(checkpointsFixture.targetHeadMigrationId).toBe(LATEST_MIGRATION_ID);
    expect(LATEST_MIGRATION_ID).toBe(159);
    expect(checkpoints.map((cp) => cp.toMigrationInclusive)).toEqual([15, 60, 100, 157, 158]);
  });

  for (const checkpoint of checkpoints) {
    it(`upgrades ${checkpoint.id} (migration ${checkpoint.toMigrationInclusive} -> ${LATEST_MIGRATION_ID}) with data preservation, integrity/FK checks, and replay safety`, async () => {
      await runWithMemoryDb(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA foreign_keys = ON`;

          yield* runMigrations({ toMigrationInclusive: checkpoint.toMigrationInclusive });
          yield* seedCheckpointFixture(sql, checkpoint);

          const upgraded = yield* runMigrations();
          expect(upgraded[0]?.[0]).toBe(checkpoint.toMigrationInclusive + 1);
          expect(upgraded[upgraded.length - 1]?.[0]).toBe(LATEST_MIGRATION_ID);
          expect(upgraded).toHaveLength(LATEST_MIGRATION_ID - checkpoint.toMigrationInclusive);

          yield* assertCheckpointDataPreserved(sql, checkpoint);
          yield* assertIntegrityTrackerAndIdempotency(sql);
          // Re-verify data survived the post-upgrade replay pass too.
          yield* assertCheckpointDataPreserved(sql, checkpoint);
        }),
      );
    });
  }

  it("chains multi-hop upgrades (0 -> 15 -> 60 -> 100 -> 157 -> 158 -> 159) and pairs cleanly with indexed + offline SqliteCompaction", async () => {
    const dbPath = await makeTempDbPath("released-multihop-compact");

    // Step 1: Chained multi-hop upgrade seeding each checkpoint at its own schema version.
    await runWithFileDb(
      dbPath,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys = ON`;

        for (const checkpoint of checkpoints) {
          yield* runMigrations({ toMigrationInclusive: checkpoint.toMigrationInclusive });
          yield* seedCheckpointFixture(sql, checkpoint);
        }

        const finalHop = yield* runMigrations();
        expect(finalHop.map(([id]) => id)).toEqual([LATEST_MIGRATION_ID]);

        for (const checkpoint of checkpoints) {
          yield* assertCheckpointDataPreserved(sql, checkpoint);
        }
        yield* assertIntegrityTrackerAndIdempotency(sql);

        // Step 2: Verify migration 158 partial index powers compactOrchestrationEvents without table scans.
        const selectQuery = buildSelectCompactableOrchestrationEventsQuery(sql, {
          afterSequence: 0,
          maxSequenceInclusive: 10_000,
          minPayloadBytes: 4096,
          limit: 100,
        });
        const [querySql, queryParams] = selectQuery.compile();
        const plan = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${querySql}`,
          queryParams,
        );
        const planText = plan.map((row) => row.detail).join("\n");
        expect(planText).toContain(ORCHESTRATION_EVENT_COMPACTION_INDEX_NAME);
        expect(planText).not.toContain("SCAN orchestration_events");
        expect(planText).not.toContain("USE TEMP B-TREE");

        // Advance all required projector/consumer cursors past the highest seeded sequence.
        const [maxRow] = yield* sql<{ readonly maxSeq: number }>`
          SELECT COALESCE(MAX(sequence), 0) AS "maxSeq" FROM orchestration_events
        `;
        const maxSeq = maxRow!.maxSeq;
        expect(maxSeq).toBeGreaterThanOrEqual(8);
        yield* advanceCompactionCursors(sql, maxSeq, "2026-12-10T00:00:00.000Z");

        const compactionResult = yield* compactOrchestrationEvents({
          retainRecentEvents: 0,
          olderThanIso: "2026-12-10T00:00:00.000Z",
          compactedAtIso: "2026-12-10T00:00:00.000Z",
        });
        // Three bulky compactable tool/command activities across checkpoints 15, 60, and 157.
        expect(compactionResult.compactedRows).toBe(3);
        expect(compactionResult.reclaimedBytes).toBeGreaterThan(15_000);
        expect(compactionResult.stoppedReason).toBe("completed");

        // Protected turn.completed and thread.message-sent rows remain untouched.
        const protectedRows = yield* sql<{
          readonly eventId: string;
          readonly payloadBytes: number;
        }>`
          SELECT event_id AS "eventId", length(payload_json) AS "payloadBytes"
          FROM orchestration_events
          WHERE event_id IN (
            'evt-m100-protected-turn-1',
            'evt-m157-protected-turn',
            'evt-m157-bulky-message'
          )
          ORDER BY event_id ASC
        `;
        expect(protectedRows).toHaveLength(3);
        for (const row of protectedRows) {
          expect(row.payloadBytes).toBeGreaterThan(5_000);
        }

        // Second compaction pass finds only the 2 protected bulky turn.completed rows and skips both.
        const secondPass = yield* compactOrchestrationEvents({
          retainRecentEvents: 0,
          olderThanIso: "2026-12-10T00:00:00.000Z",
          compactedAtIso: "2026-12-10T00:00:00.000Z",
        });
        expect(secondPass.compactedRows).toBe(0);
        expect(secondPass.reclaimedBytes).toBe(0);
        expect(secondPass.skippedRows).toBe(2);
        expect(secondPass.stoppedReason).toBe("completed");
      }),
    );

    // Step 3: Offline VACUUM INTO database file compaction after closing live SQLite connections.
    const compactStats = await Effect.runPromise(compactSqliteDatabase(dbPath));
    expect(compactStats.beforeBytes).toBeGreaterThan(0);
    expect(compactStats.afterBytes).toBeGreaterThan(0);

    // Step 4: Re-open compacted DB and verify all checkpoints + integrity + idempotency still hold.
    await runWithFileDb(
      dbPath,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys = ON`;
        for (const checkpoint of checkpoints) {
          yield* assertCheckpointDataPreserved(sql, checkpoint);
        }
        yield* assertIntegrityTrackerAndIdempotency(sql);
      }),
    );
  });

  it("pairs cleanly with MigrationBackup CoW snapshot path: failed mid-upgrade restores cleanly and then upgrades to HEAD", async () => {
    const dbPath = await makeTempDbPath("released-cow-restore");
    const preWave0 = checkpoints.find((cp) => cp.toMigrationInclusive === 157)!;

    // Seed checkpoint 157 on disk in WAL mode (matching production SQLite setup).
    await runWithFileDb(
      dbPath,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* sql`PRAGMA foreign_keys = ON`;
        yield* runMigrations({ toMigrationInclusive: 157 });
        yield* seedCheckpointFixture(sql, preWave0);
      }),
    );

    // Simulate a CoW-flagged snapshot copier and an interrupted upgrade that mutates live state before failing.
    let cowCopierCalls = 0;
    const cowCopier: MigrationSnapshotCopier = Object.assign(
      async (sourcePath: string, destinationPath: string) => {
        cowCopierCalls += 1;
        await fs.copyFile(sourcePath, destinationPath, fsConstants.COPYFILE_EXCL);
      },
      { cowReflink: true as const },
    );

    const failure = await runWithFileDb(
      dbPath,
      runWithPreMigrationBackup(
        dbPath,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE projection_projects SET title = 'CORRUPTED MID-UPGRADE' WHERE project_id = 'proj-m157-1'`;
          return yield* Effect.fail(new Error("simulated-migration-crash"));
        }),
        { snapshotCopier: cowCopier },
      ).pipe(Effect.flip),
    );
    expect(failure).toBeInstanceOf(Error);
    expect(cowCopierCalls).toBe(1);

    // CoW snapshot publishes an uncompressed `.sqlite` backup and leaves a fail-closed recovery marker.
    const backups = await listMigrationBackups(dbPath);
    expect(backups).toHaveLength(1);
    expect(backups[0]!.endsWith(".sqlite")).toBe(true);
    const inspectedBackup = await inspectSqliteMigrationBackup(backups[0]!);
    expect(inspectedBackup.migrationId).toBe(157);

    const recoveryBlock = await Effect.runPromise(
      requireNoPendingMigrationRecovery(dbPath).pipe(Effect.flip),
    );
    expect(recoveryBlock).toBeInstanceOf(MigrationRecoveryRequiredError);

    // Restore from the CoW snapshot and verify the live database reverted cleanly to checkpoint 157.
    await Effect.runPromise(restoreMarkedMigrationBackup(dbPath));
    await expect(fs.access(migrationRecoveryMarkerPath(dbPath))).rejects.toThrow();

    await runWithFileDb(
      dbPath,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys = ON`;

        const [project] = yield* sql<{ readonly title: string }>`
          SELECT title FROM projection_projects WHERE project_id = 'proj-m157-1'
        `;
        expect(project?.title).toBe("Pre-Wave-0 Project");

        const [maxMig] = yield* sql<{ readonly maxId: number }>`
          SELECT MAX(migration_id) AS "maxId" FROM effect_sql_migrations
        `;
        expect(maxMig?.maxId).toBe(157);

        // Clean upgrade to HEAD (159) now succeeds through MigrationBackup.
        const upgraded = yield* runWithPreMigrationBackup(dbPath, runMigrations(), {
          snapshotCopier: cowCopier,
        });
        expect(upgraded.map(([id]) => id)).toEqual([158, LATEST_MIGRATION_ID]);
        yield* assertCheckpointDataPreserved(sql, preWave0);
        yield* assertIntegrityTrackerAndIdempotency(sql);
      }),
    );
  });

  it("pairs cleanly with MigrationBackup fallback compressed VACUUM snapshot when CoW returns ENOTSUP, and restores cleanly from provenance", async () => {
    const dbPath = await makeTempDbPath("released-fallback-restore");
    const midLineage = checkpoints.find((cp) => cp.toMigrationInclusive === 100)!;

    // Seed checkpoint 100 on disk in WAL mode (matching production SQLite setup).
    await runWithFileDb(
      dbPath,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* sql`PRAGMA foreign_keys = ON`;
        yield* runMigrations({ toMigrationInclusive: 100 });
        yield* seedCheckpointFixture(sql, midLineage);
      }),
    );

    // Force ENOTSUP from the CoW copier so MigrationBackup takes the compressed VACUUM INTO fallback path.
    let unsupportedAttempts = 0;
    const unsupportedCowCopier: MigrationSnapshotCopier = Object.assign(
      async () => {
        unsupportedAttempts += 1;
        throw Object.assign(new Error("reflink unsupported on this filesystem"), {
          code: "ENOTSUP",
        });
      },
      { cowReflink: true as const },
    );

    await runWithFileDb(
      dbPath,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys = ON`;

        const upgraded = yield* runWithPreMigrationBackup(dbPath, runMigrations(), {
          snapshotCopier: unsupportedCowCopier,
        });
        expect(upgraded[0]?.[0]).toBe(101);
        expect(upgraded[upgraded.length - 1]?.[0]).toBe(LATEST_MIGRATION_ID);
        yield* assertCheckpointDataPreserved(sql, midLineage);
      }),
    );

    expect(unsupportedAttempts).toBe(1);
    const backups = await listMigrationBackups(dbPath);
    expect(backups).toHaveLength(1);
    expect(backups[0]!.endsWith(".sqlite.gz")).toBe(true);

    // Explicitly restore from completed provenance (decompresses .sqlite.gz back to checkpoint 100).
    await Effect.runPromise(restoreMarkedMigrationBackup(dbPath));

    await runWithFileDb(
      dbPath,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys = ON`;

        const [maxMig] = yield* sql<{ readonly maxId: number }>`
          SELECT MAX(migration_id) AS "maxId" FROM effect_sql_migrations
        `;
        expect(maxMig?.maxId).toBe(100);
        expect(yield* sql<{ readonly integrity_check: string }>`PRAGMA integrity_check`).toEqual([
          { integrity_check: "ok" },
        ]);
        expect(yield* sql<Record<string, unknown>>`PRAGMA foreign_key_check`).toEqual([]);

        // Re-upgrade from the restored checkpoint 100 to HEAD (159).
        const reUpgraded = yield* runMigrations();
        expect(reUpgraded[0]?.[0]).toBe(101);
        expect(reUpgraded[reUpgraded.length - 1]?.[0]).toBe(LATEST_MIGRATION_ID);
        yield* assertCheckpointDataPreserved(sql, midLineage);
        yield* assertIntegrityTrackerAndIdempotency(sql);
      }),
    );
  });
});
