// FILE: ReleasedSchemaMatrix.test.ts
// Purpose: Verifies clean multi-hop schema upgrades across historical released
//          migration milestones (fresh -> latest, 25 -> latest, 50 -> latest,
//          100 -> latest, 140 -> latest, latest-1 -> latest, and a chained
//          multi-hop upgrade through every milestone) with zero data loss,
//          SQLite integrity/FK verification, and idempotent re-runs.
// Layer: SQLite migration matrix test

import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { LATEST_MIGRATION_ID, migrationEntries, runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";

const canonicalTrackerPairs = migrationEntries.map(([id, name]): readonly [number, string] => [
  id,
  name,
]);

const readSchemaSnapshot = (sql: SqlClient.SqlClient) =>
  sql<{
    readonly type: string;
    readonly name: string;
    readonly sql: string | null;
  }>`
    SELECT type, name, sql
    FROM sqlite_master
    WHERE name NOT LIKE 'sqlite_%'
    ORDER BY type, name
  `;

const assertDatabaseHealthyAndIdempotent = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const integrity = yield* sql<{ readonly integrity_check: string }>`PRAGMA integrity_check`;
    assert.deepStrictEqual(integrity, [{ integrity_check: "ok" }]);

    const fkViolations = yield* sql<Record<string, unknown>>`PRAGMA foreign_key_check`;
    assert.deepStrictEqual(fkViolations, []);

    const tracker = yield* sql<{ readonly migration_id: number; readonly name: string }>`
      SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id ASC
    `;
    assert.deepStrictEqual(
      tracker.map((row): readonly [number, string] => [row.migration_id, row.name]),
      canonicalTrackerPairs,
    );

    const schemaBeforeRerun = yield* readSchemaSnapshot(sql);
    const rerunExecuted = yield* runMigrations();
    assert.deepStrictEqual(rerunExecuted, []);
    assert.deepStrictEqual(yield* readSchemaSnapshot(sql), schemaBeforeRerun);

    const integrityAfterRerun = yield* sql<{ readonly integrity_check: string }>`
      PRAGMA integrity_check
    `;
    assert.deepStrictEqual(integrityAfterRerun, [{ integrity_check: "ok" }]);
    assert.deepStrictEqual(yield* sql<Record<string, unknown>>`PRAGMA foreign_key_check`, []);
  });

const seedMilestone25 = (sql: SqlClient.SqlClient, tag: string) =>
  Effect.gen(function* () {
    const ts = "2026-03-01T10:00:00.000Z";
    yield* sql`
      INSERT INTO projection_projects (
        project_id, title, workspace_root, scripts_json, created_at, updated_at
      ) VALUES (
        ${`proj-${tag}`}, ${`Project ${tag}`}, ${`/workspace/${tag}`}, '[]', ${ts}, ${ts}
      )
    `;
    yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, created_at, updated_at,
        runtime_mode, interaction_mode, env_mode
      ) VALUES (
        ${`thread-${tag}`}, ${`proj-${tag}`}, ${`Thread ${tag}`}, ${ts}, ${ts},
        'full-access', 'default', 'local'
      )
    `;
    yield* sql`
      INSERT INTO projection_thread_messages (
        message_id, thread_id, role, text, is_streaming, created_at, updated_at
      ) VALUES (
        ${`msg-${tag}`}, ${`thread-${tag}`}, 'user', ${`Message body ${tag}`}, 0, ${ts}, ${ts}
      )
    `;
    yield* sql`
      INSERT INTO projection_thread_activities (
        activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
      ) VALUES (
        ${`act-${tag}`}, ${`thread-${tag}`}, NULL, 'info', 'runtime.info',
        ${`Activity ${tag}`}, '{"ok":true}', ${ts}
      )
    `;
    yield* sql`
      INSERT INTO projection_turns (
        thread_id, turn_id, state, requested_at, checkpoint_files_json
      ) VALUES (
        ${`thread-${tag}`}, ${`turn-${tag}`}, 'completed', ${ts}, '[]'
      )
    `;
    yield* sql`
      INSERT INTO projection_pending_approvals (
        request_id, thread_id, turn_id, status, decision, created_at, resolved_at
      ) VALUES (
        ${`req-${tag}`}, ${`thread-${tag}`}, ${`turn-${tag}`}, 'pending', NULL, ${ts}, NULL
      )
    `;
    yield* sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, command_id, causation_event_id, correlation_id,
        actor_kind, payload_json, metadata_json
      ) VALUES (
        ${`evt-${tag}`}, 'thread', ${`thread-${tag}`}, 0, 'thread.created',
        ${ts}, ${`cmd-${tag}`}, NULL, NULL,
        'client',
        ${JSON.stringify({ threadId: `thread-${tag}`, projectId: `proj-${tag}`, title: `Thread ${tag}` })},
        '{}'
      )
    `;
    yield* sql`
      INSERT INTO orchestration_command_receipts (
        command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status
      ) VALUES (
        ${`cmd-${tag}`}, 'thread', ${`thread-${tag}`}, ${ts}, 1, 'accepted'
      )
    `;
    yield* sql`
      INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
      VALUES (${`projector.${tag}`}, 1, ${ts})
    `;
  });

const assertMilestone25Preserved = (sql: SqlClient.SqlClient, tag: string) =>
  Effect.gen(function* () {
    const projects = yield* sql<{ readonly projectId: string; readonly title: string }>`
      SELECT project_id AS "projectId", title FROM projection_projects WHERE project_id = ${`proj-${tag}`}
    `;
    assert.deepStrictEqual(projects, [{ projectId: `proj-${tag}`, title: `Project ${tag}` }]);

    const threads = yield* sql<{ readonly threadId: string; readonly title: string }>`
      SELECT thread_id AS "threadId", title FROM projection_threads WHERE thread_id = ${`thread-${tag}`}
    `;
    assert.deepStrictEqual(threads, [{ threadId: `thread-${tag}`, title: `Thread ${tag}` }]);

    const messages = yield* sql<{ readonly messageId: string; readonly text: string }>`
      SELECT message_id AS "messageId", text FROM projection_thread_messages
      WHERE thread_id = ${`thread-${tag}`} AND message_id = ${`msg-${tag}`}
    `;
    assert.deepStrictEqual(messages, [{ messageId: `msg-${tag}`, text: `Message body ${tag}` }]);

    const activities = yield* sql<{ readonly activityId: string; readonly summary: string }>`
      SELECT activity_id AS "activityId", summary FROM projection_thread_activities
      WHERE activity_id = ${`act-${tag}`}
    `;
    assert.deepStrictEqual(activities, [{ activityId: `act-${tag}`, summary: `Activity ${tag}` }]);

    const turns = yield* sql<{ readonly turnId: string; readonly state: string }>`
      SELECT turn_id AS "turnId", state FROM projection_turns
      WHERE thread_id = ${`thread-${tag}`} AND turn_id = ${`turn-${tag}`}
    `;
    assert.deepStrictEqual(turns, [{ turnId: `turn-${tag}`, state: "completed" }]);

    // Migration 62 consolidates projection_pending_approvals into projection_pending_interactions.
    const interactions = yield* sql<{
      readonly interactionKind: string;
      readonly requestId: string;
      readonly status: string;
    }>`
      SELECT interaction_kind AS "interactionKind", request_id AS "requestId", status
      FROM projection_pending_interactions
      WHERE thread_id = ${`thread-${tag}`} AND request_id = ${`req-${tag}`}
    `;
    assert.deepStrictEqual(interactions, [
      { interactionKind: "approval", requestId: `req-${tag}`, status: "pending" },
    ]);

    const events = yield* sql<{ readonly eventId: string; readonly eventType: string }>`
      SELECT event_id AS "eventId", event_type AS "eventType"
      FROM orchestration_events WHERE event_id = ${`evt-${tag}`}
    `;
    assert.deepStrictEqual(events, [{ eventId: `evt-${tag}`, eventType: "thread.created" }]);

    const receipts = yield* sql<{ readonly commandId: string; readonly status: string }>`
      SELECT command_id AS "commandId", status FROM orchestration_command_receipts
      WHERE command_id = ${`cmd-${tag}`}
    `;
    assert.deepStrictEqual(receipts, [{ commandId: `cmd-${tag}`, status: "accepted" }]);
  });

const seedMilestone50 = (sql: SqlClient.SqlClient, tag: string) =>
  Effect.gen(function* () {
    const ts = "2026-05-01T10:00:00.000Z";
    yield* sql`
      INSERT INTO projection_projects (
        project_id, kind, title, workspace_root, scripts_json, created_at, updated_at
      ) VALUES (
        ${`proj-${tag}`}, 'project', ${`Project ${tag}`}, ${`/workspace/${tag}`}, '[]', ${ts}, ${ts}
      )
    `;
    yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, created_at, updated_at,
        runtime_mode, interaction_mode, env_mode
      ) VALUES (
        ${`thread-${tag}`}, ${`proj-${tag}`}, ${`Thread ${tag}`}, ${ts}, ${ts},
        'full-access', 'default', 'local'
      )
    `;
    yield* sql`
      INSERT INTO automation_definitions (
        automation_id, project_id, source_thread_id, name, prompt, schedule_json,
        enabled, next_run_at, model_selection_json, provider_options_json,
        runtime_mode, interaction_mode, worktree_mode, mode, target_thread_id,
        max_iterations, stop_on_error, minimum_interval_seconds, max_runtime_seconds,
        retry_policy_json, misfire_policy, acknowledged_risks_json, iteration_count,
        created_at, updated_at, archived_at
      ) VALUES (
        ${`auto-${tag}`}, ${`proj-${tag}`}, ${`thread-${tag}`}, ${`Auto ${tag}`},
        'Check health', '{"type":"interval","intervalSeconds":3600}',
        1, ${ts}, '{"provider":"codex","model":"gpt-5.4"}', NULL,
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
        ${`run-${tag}`}, ${`auto-${tag}`}, ${`proj-${tag}`}, ${`thread-${tag}`}, NULL,
        'manual', 'succeeded', ${ts},
        '{"runtimeMode":"full-access","interactionMode":"default","worktreeMode":"shared"}',
        ${ts}, ${ts}
      )
    `;
  });

const assertMilestone50Preserved = (sql: SqlClient.SqlClient, tag: string) =>
  Effect.gen(function* () {
    const defs = yield* sql<{ readonly automationId: string; readonly name: string }>`
      SELECT automation_id AS "automationId", name FROM automation_definitions
      WHERE automation_id = ${`auto-${tag}`}
    `;
    assert.deepStrictEqual(defs, [{ automationId: `auto-${tag}`, name: `Auto ${tag}` }]);

    const runs = yield* sql<{ readonly runId: string; readonly status: string }>`
      SELECT run_id AS "runId", status FROM automation_runs WHERE run_id = ${`run-${tag}`}
    `;
    assert.deepStrictEqual(runs, [{ runId: `run-${tag}`, status: "succeeded" }]);
  });

const seedMilestone100 = (sql: SqlClient.SqlClient, tag: string) =>
  Effect.gen(function* () {
    const ts = "2026-08-01T10:00:00.000Z";
    yield* sql`
      INSERT INTO projection_spaces (
        space_id, name, icon, sort_order, created_at, updated_at, deleted_at
      ) VALUES (
        ${`space-${tag}`}, ${`Space ${tag}`}, 'folder', 0, ${ts}, ${ts}, NULL
      )
    `;
    yield* sql`
      INSERT INTO projection_projects (
        project_id, kind, title, workspace_root, scripts_json, space_id, created_at, updated_at
      ) VALUES (
        ${`proj-${tag}`}, 'project', ${`Project ${tag}`}, ${`/workspace/${tag}`}, '[]',
        ${`space-${tag}`}, ${ts}, ${ts}
      )
    `;
    yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, created_at, updated_at,
        runtime_mode, interaction_mode, env_mode
      ) VALUES (
        ${`thread-${tag}`}, ${`proj-${tag}`}, ${`Thread ${tag}`}, ${ts}, ${ts},
        'full-access', 'default', 'local'
      )
    `;
    yield* sql`
      INSERT INTO projection_thread_messages (
        message_id, thread_id, role, text, is_streaming, sequence, created_at, updated_at
      ) VALUES (
        ${`msg-${tag}`}, ${`thread-${tag}`}, 'assistant', 'streamed text', 0, 100, ${ts}, ${ts}
      )
    `;
    yield* sql`
      INSERT INTO message_text_chunks (
        thread_id, message_id, event_sequence, segment_sequence, text_json, updated_at
      ) VALUES (
        ${`thread-${tag}`}, ${`msg-${tag}`}, 100, 0, '"streamed text"', ${ts}
      )
    `;
    yield* sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, command_id, causation_event_id, correlation_id,
        actor_kind, payload_json, metadata_json
      ) VALUES (
        ${`evt-secret-${tag}`}, 'thread', ${`thread-${tag}`}, 0, 'thread.turn-start-requested',
        ${ts}, ${`cmd-secret-${tag}`}, NULL, NULL,
        'client',
        ${JSON.stringify({
          threadId: `thread-${tag}`,
          messageId: `msg-${tag}`,
          providerOptions: {
            opencode: {
              serverUrl: "https://opencode.example.test",
              serverPassword: "legacy-secret-password",
              environment: { API_KEY: "legacy-secret-key" },
            },
          },
        })},
        '{}'
      )
    `;
  });

const assertMilestone100Preserved = (sql: SqlClient.SqlClient, tag: string) =>
  Effect.gen(function* () {
    const spaces = yield* sql<{ readonly spaceId: string; readonly name: string }>`
      SELECT space_id AS "spaceId", name FROM projection_spaces WHERE space_id = ${`space-${tag}`}
    `;
    assert.deepStrictEqual(spaces, [{ spaceId: `space-${tag}`, name: `Space ${tag}` }]);

    const chunks = yield* sql<{ readonly textJson: string }>`
      SELECT text_json AS "textJson" FROM message_text_chunks
      WHERE thread_id = ${`thread-${tag}`} AND message_id = ${`msg-${tag}`}
    `;
    assert.deepStrictEqual(chunks, [{ textJson: '"streamed text"' }]);

    // Migration 123 preserves the event row while scrubbing sensitive provider secrets.
    const [secretEvent] = yield* sql<{ readonly payloadJson: string }>`
      SELECT payload_json AS "payloadJson"
      FROM orchestration_events WHERE event_id = ${`evt-secret-${tag}`}
    `;
    assert.isDefined(secretEvent);
    const parsed = JSON.parse(secretEvent!.payloadJson) as {
      readonly providerOptions: {
        readonly opencode: {
          readonly serverUrl: string;
          readonly serverPassword?: unknown;
          readonly environment: Record<string, unknown>;
        };
      };
    };
    assert.strictEqual(parsed.providerOptions.opencode.serverUrl, "https://opencode.example.test");
    assert.isUndefined(parsed.providerOptions.opencode.serverPassword);
    assert.deepStrictEqual(parsed.providerOptions.opencode.environment, {});
  });

const seedMilestone140 = (sql: SqlClient.SqlClient, tag: string) =>
  Effect.gen(function* () {
    const ts = "2026-10-15T10:00:00.000Z";
    yield* sql`
      INSERT INTO todos (
        todo_id, title, notes, priority, created_at, updated_at
      ) VALUES (
        ${`todo-${tag}`}, ${`Todo ${tag}`}, 'Preserve across 140->latest', 'high', ${ts}, ${ts}
      )
    `;
  });

const assertMilestone140Preserved = (sql: SqlClient.SqlClient, tag: string) =>
  Effect.gen(function* () {
    const todos = yield* sql<{
      readonly todoId: string;
      readonly title: string;
      readonly priority: string;
    }>`
      SELECT todo_id AS "todoId", title, priority FROM todos WHERE todo_id = ${`todo-${tag}`}
    `;
    assert.deepStrictEqual(todos, [
      { todoId: `todo-${tag}`, title: `Todo ${tag}`, priority: "high" },
    ]);
  });

const seedLatestMinusOne = (sql: SqlClient.SqlClient, tag: string) =>
  Effect.gen(function* () {
    const ts = "2026-12-01T10:00:00.000Z";
    yield* sql`
      INSERT INTO mate_profiles (
        project_id, kind, role, mascot_shape, mascot_color, scope_json,
        autonomy, pinned_skills_json, pinned, revision, created_at, updated_at
      ) VALUES (
        ${`mate-${tag}`}, 'mate', 'Research assistant', 'circle', '#336699', '{}',
        'ask', '[]', 0, 1, ${ts}, ${ts}
      )
    `;
    yield* sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, command_id, causation_event_id, correlation_id,
        actor_kind, payload_json, metadata_json
      ) VALUES (
        ${`evt-bulky-${tag}`}, 'thread', ${`thread-mate-${tag}`}, 0, 'thread.activity-appended',
        ${ts}, ${`cmd-bulky-${tag}`}, NULL, NULL,
        'provider',
        ${JSON.stringify({
          threadId: `thread-mate-${tag}`,
          activity: {
            id: `act-bulky-${tag}`,
            tone: "tool",
            kind: "tool.completed",
            summary: "Bulky output",
            payload: { stdout: "z".repeat(6000) },
            turnId: null,
            createdAt: ts,
          },
        })},
        '{}'
      )
    `;
  });

const assertLatestMinusOnePreserved = (sql: SqlClient.SqlClient, tag: string) =>
  Effect.gen(function* () {
    const mates = yield* sql<{ readonly projectId: string; readonly role: string }>`
      SELECT project_id AS "projectId", role FROM mate_profiles WHERE project_id = ${`mate-${tag}`}
    `;
    assert.deepStrictEqual(mates, [{ projectId: `mate-${tag}`, role: "Research assistant" }]);

    const events = yield* sql<{ readonly eventId: string }>`
      SELECT event_id AS "eventId" FROM orchestration_events WHERE event_id = ${`evt-bulky-${tag}`}
    `;
    assert.deepStrictEqual(events, [{ eventId: `evt-bulky-${tag}` }]);
  });

it.effect("upgrades cleanly from a fresh database (0 -> latest)", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON`;

    const executed = yield* runMigrations();
    assert.deepStrictEqual(executed, canonicalTrackerPairs);
    yield* assertDatabaseHealthyAndIdempotent(sql);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("upgrades cleanly from milestone 25 -> latest with zero data loss", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON`;

    yield* runMigrations({ toMigrationInclusive: 25 });
    yield* seedMilestone25(sql, "m25");

    const upgraded = yield* runMigrations();
    assert.strictEqual(upgraded[0]?.[0], 26);
    assert.strictEqual(upgraded[upgraded.length - 1]?.[0], LATEST_MIGRATION_ID);

    yield* assertMilestone25Preserved(sql, "m25");
    yield* assertDatabaseHealthyAndIdempotent(sql);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("upgrades cleanly from milestone 50 -> latest with zero data loss", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON`;

    yield* runMigrations({ toMigrationInclusive: 50 });
    yield* seedMilestone50(sql, "m50");

    const upgraded = yield* runMigrations();
    assert.strictEqual(upgraded[0]?.[0], 51);
    assert.strictEqual(upgraded[upgraded.length - 1]?.[0], LATEST_MIGRATION_ID);

    yield* assertMilestone50Preserved(sql, "m50");
    yield* assertDatabaseHealthyAndIdempotent(sql);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("upgrades cleanly from milestone 100 -> latest with zero data loss", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON`;

    yield* runMigrations({ toMigrationInclusive: 100 });
    yield* seedMilestone100(sql, "m100");

    const upgraded = yield* runMigrations();
    assert.strictEqual(upgraded[0]?.[0], 101);
    assert.strictEqual(upgraded[upgraded.length - 1]?.[0], LATEST_MIGRATION_ID);

    yield* assertMilestone100Preserved(sql, "m100");
    yield* assertDatabaseHealthyAndIdempotent(sql);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("upgrades cleanly from milestone 140 -> latest with zero data loss", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON`;

    yield* runMigrations({ toMigrationInclusive: 140 });
    yield* seedMilestone140(sql, "m140");

    const upgraded = yield* runMigrations();
    assert.strictEqual(upgraded[0]?.[0], 141);
    assert.strictEqual(upgraded[upgraded.length - 1]?.[0], LATEST_MIGRATION_ID);

    yield* assertMilestone140Preserved(sql, "m140");
    yield* assertDatabaseHealthyAndIdempotent(sql);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("upgrades cleanly from latest-1 -> latest with zero data loss", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON`;

    const previousId = LATEST_MIGRATION_ID - 1;
    yield* runMigrations({ toMigrationInclusive: previousId });
    yield* seedLatestMinusOne(sql, "prev");

    const upgraded = yield* runMigrations();
    assert.deepStrictEqual(
      upgraded.map(([id]) => id),
      [LATEST_MIGRATION_ID],
    );

    yield* assertLatestMinusOnePreserved(sql, "prev");
    yield* assertDatabaseHealthyAndIdempotent(sql);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect(
  "survives a chained multi-hop upgrade (0 -> 25 -> 50 -> 100 -> 140 -> latest-1 -> latest) preserving data seeded at every checkpoint",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA foreign_keys = ON`;

      yield* runMigrations({ toMigrationInclusive: 25 });
      yield* seedMilestone25(sql, "hop25");

      yield* runMigrations({ toMigrationInclusive: 50 });
      yield* seedMilestone50(sql, "hop50");

      yield* runMigrations({ toMigrationInclusive: 100 });
      yield* seedMilestone100(sql, "hop100");

      yield* runMigrations({ toMigrationInclusive: 140 });
      yield* seedMilestone140(sql, "hop140");

      yield* runMigrations({ toMigrationInclusive: LATEST_MIGRATION_ID - 1 });
      yield* seedLatestMinusOne(sql, "hopPrev");

      const finalHop = yield* runMigrations();
      assert.deepStrictEqual(
        finalHop.map(([id]) => id),
        [LATEST_MIGRATION_ID],
      );

      yield* assertMilestone25Preserved(sql, "hop25");
      yield* assertMilestone50Preserved(sql, "hop50");
      yield* assertMilestone100Preserved(sql, "hop100");
      yield* assertMilestone140Preserved(sql, "hop140");
      yield* assertLatestMinusOnePreserved(sql, "hopPrev");
      yield* assertDatabaseHealthyAndIdempotent(sql);
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
