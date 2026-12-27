import { CommandId, EventId, MessageId, ThreadId } from "@qooqi/contracts";
import { assert, it } from "@effect/vitest";
import { Effect, Layer, Schema, Stream } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  ORCHESTRATION_EVENT_COMPACTION_INDEX_NAME,
  REQUIRED_COMPACTION_PROJECTORS,
  REQUIRED_GLOBAL_COMPACTION_CONSUMERS,
  buildSelectCompactableOrchestrationEventsQuery,
  compactOrchestrationEvents,
} from "./SqliteCompaction.ts";
import {
  OrchestrationEventStoreLive,
  buildReadEventRowsFromSequenceQuery,
} from "./Layers/OrchestrationEventStore.ts";
import { OrchestrationEventStore } from "./Services/OrchestrationEventStore.ts";
import { runMigrations } from "./Migrations.ts";
import Migration0158 from "./Migrations/158_OrchestrationEventCompactionIndex.ts";
import * as NodeSqliteClient from "./NodeSqliteClient.ts";

const makeFreshLayer = () =>
  OrchestrationEventStoreLive.pipe(
    Layer.provideMerge(
      Layer.effectDiscard(runMigrations()).pipe(Layer.provideMerge(NodeSqliteClient.layerMemory())),
    ),
  );

const appendActivity = (
  store: typeof OrchestrationEventStore.Service,
  input: {
    readonly threadId: ThreadId;
    readonly id: string;
    readonly kind: string;
    readonly occurredAt: string;
    readonly payload: Schema.Json;
    readonly summary?: string;
  },
) =>
  store.append({
    type: "thread.activity-appended",
    eventId: EventId.makeUnsafe(`evt-${input.id}`),
    aggregateKind: "thread",
    aggregateId: input.threadId,
    occurredAt: input.occurredAt,
    commandId: CommandId.makeUnsafe(`cmd-${input.id}`),
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      threadId: input.threadId,
      activity: {
        id: EventId.makeUnsafe(input.id),
        tone: "tool",
        kind: input.kind,
        summary: input.summary ?? `Summary for ${input.id}`,
        payload: input.payload,
        turnId: null,
        createdAt: input.occurredAt,
      },
    },
  });

const advanceAllCursors = (sql: SqlClient.SqlClient, sequence: number, updatedAt: string) =>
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
        INSERT INTO orchestration_consumer_state (consumer_name, last_acked_sequence, created_at, updated_at)
        VALUES (${consumer}, ${sequence}, ${updatedAt}, ${updatedAt})
        ON CONFLICT (consumer_name) DO UPDATE SET
          last_acked_sequence = excluded.last_acked_sequence,
          updated_at = excluded.updated_at
      `;
    }
  });

it.effect(
  "uses the partial compaction index without scanning or temp b-tree sorting and leaves replay query plans intact",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      // Confirm migration 158 is idempotent / replay-safe.
      yield* Migration0158;

      const compactionQuery = buildSelectCompactableOrchestrationEventsQuery(sql, {
        afterSequence: 0,
        maxSequenceInclusive: 10_000,
        minPayloadBytes: 4096,
        limit: 100,
      });
      const [compactionSql, compactionParams] = compactionQuery.compile();
      const compactionPlan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${compactionSql}`,
        compactionParams,
      );
      const compactionPlanText = compactionPlan.map((row) => row.detail).join("\n");
      assert.include(compactionPlanText, ORCHESTRATION_EVENT_COMPACTION_INDEX_NAME);
      assert.notInclude(compactionPlanText, "SCAN orchestration_events");
      assert.notInclude(compactionPlanText, "USE TEMP B-TREE");

      // Larger caller threshold still uses the partial index.
      const higherThresholdQuery = buildSelectCompactableOrchestrationEventsQuery(sql, {
        afterSequence: 5,
        maxSequenceInclusive: 10_000,
        minPayloadBytes: 16_384,
        limit: 50,
      });
      const [higherSql, higherParams] = higherThresholdQuery.compile();
      const higherPlan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${higherSql}`,
        higherParams,
      );
      assert.include(
        higherPlan.map((row) => row.detail).join("\n"),
        ORCHESTRATION_EVENT_COMPACTION_INDEX_NAME,
      );

      // Existing projector replay query stays strictly on primary key sequence range scan.
      const replayQuery = buildReadEventRowsFromSequenceQuery(sql, {
        sequenceExclusive: 0,
        throughSequenceInclusive: 10_000,
        limit: 500,
        filterEnabled: true,
        includeBoundaryEvent: true,
        excludeStreamingReplies: false,
        eventTypes: ["thread.activity-appended"],
        activityKinds: ["approval.requested"],
      });
      const [replaySql, replayParams] = replayQuery.compile();
      const replayPlan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${replaySql}`,
        replayParams,
      );
      const replayPlanText = replayPlan.map((row) => row.detail).join("\n");
      assert.notInclude(replayPlanText, ORCHESTRATION_EVENT_COMPACTION_INDEX_NAME);
      assert.notInclude(replayPlanText, "USE TEMP B-TREE");
    }).pipe(Effect.provide(makeFreshLayer())),
);

it.effect(
  "compacts bulky diagnostic/tool payloads in place while preserving Studio/Mate artifacts, protected kinds, sequence continuity, and OrchestrationEventStore replay",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* OrchestrationEventStore;
      const threadId = ThreadId.makeUnsafe("thread-compact-1");
      const oldTime = "2026-01-01T00:00:00.000Z";
      // Equivalent to 2026-06-01T02:00:00.000Z — tests timezone-aware Date.parse comparison!
      const recentWithOffset = "2026-05-31T21:00:00.000-05:00";

      // 1. Bulky compactable tool output (old) with failed status preserved in tombstone
      const bulkyTool = yield* appendActivity(store, {
        threadId,
        id: "act-tool-1",
        kind: "tool.completed",
        occurredAt: oldTime,
        summary: "Ran test suite",
        payload: {
          itemType: "command_execution",
          toolName: "shell",
          status: "failed",
          stdout: "x".repeat(12_000),
        },
      });

      // 2. Bulky Studio file_change tool.completed (MUST NOT be compacted!)
      const fileChangeTool = yield* appendActivity(store, {
        threadId,
        id: "act-file-change",
        kind: "tool.completed",
        occurredAt: oldTime,
        summary: "Edited files",
        payload: {
          itemType: "file_change",
          changedFiles: ["src/index.ts"],
          detail: "f".repeat(10_000),
        },
      });

      // 3. Bulky Studio image_generation tool.completed (MUST NOT be compacted!)
      const imageGenTool = yield* appendActivity(store, {
        threadId,
        id: "act-image-gen",
        kind: "tool.completed",
        occurredAt: oldTime,
        summary: "Generated image",
        payload: {
          itemType: "image_generation",
          data: { generatedImage: { relativePath: "images/a.png" }, raw: "i".repeat(10_000) },
        },
      });

      // 4. Bulky protected activity (turn.completed — carries token usage; MUST NOT be compacted!)
      const protectedTurn = yield* appendActivity(store, {
        threadId,
        id: "act-protected-turn",
        kind: "turn.completed",
        occurredAt: oldTime,
        summary: "Turn completed",
        payload: {
          usage: { inputTokens: 1234, outputTokens: 567 },
          rawDetail: "u".repeat(10_000),
        },
      });

      // 5. Bulky protected Mates/checkpoint/Studio activity (MUST NOT be compacted even if requested)
      const protectedMatesCard = yield* appendActivity(store, {
        threadId,
        id: "act-mates-card",
        kind: "mates.card",
        occurredAt: oldTime,
        summary: "Mate card",
        payload: { cardBody: "c".repeat(10_000) },
      });

      // 6. Bulky non-activity event (thread.message-sent — MUST NOT be compacted!)
      const messageEvent = yield* store.append({
        type: "thread.message-sent",
        eventId: EventId.makeUnsafe("evt-bulky-message"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: oldTime,
        commandId: CommandId.makeUnsafe("cmd-bulky-message"),
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          threadId,
          messageId: MessageId.makeUnsafe("msg-bulky-1"),
          role: "assistant",
          text: "m".repeat(12_000),
          turnId: null,
          streaming: false,
          source: "native",
          createdAt: oldTime,
          updatedAt: oldTime,
        },
      });

      // 7. Bulky compactable command output with timezone offset AFTER olderThanIso in UTC
      const recentBulky = yield* appendActivity(store, {
        threadId,
        id: "act-recent-cmd",
        kind: "command.output",
        occurredAt: recentWithOffset,
        payload: { stdout: "r".repeat(12_000) },
      });

      // 8. Small activity (< 4096 bytes — never even enters partial index)
      const smallActivity = yield* appendActivity(store, {
        threadId,
        id: "act-small",
        kind: "tool.started",
        occurredAt: oldTime,
        payload: { toolName: "read_file" },
      });

      const highWaterBefore = yield* store.getHighWaterSequence();
      yield* advanceAllCursors(sql, highWaterBefore, "2026-12-10T00:00:00.000Z");

      // Invalid olderThanIso fails closed cleanly.
      const invalidDateResult = yield* compactOrchestrationEvents({
        retainRecentEvents: 0,
        olderThanIso: "not-a-valid-date",
      });
      assert.equal(invalidDateResult.compactedRows, 0);
      assert.equal(invalidDateResult.stoppedReason, "nothing-eligible");

      const firstPass = yield* compactOrchestrationEvents({
        retainRecentEvents: 0,
        olderThanIso: "2026-06-01T00:00:00.000Z",
        compactedAtIso: "2026-12-13T00:00:00.000Z",
        compactableActivityKinds: ["tool.completed", "command.output", "mates.card"],
      });

      assert.equal(firstPass.compactedRows, 1);
      // Skipped: fileChangeTool, imageGenTool, protectedTurn, protectedMatesCard, recentBulky
      assert.equal(firstPass.skippedRows, 5);
      assert.isAbove(firstPass.reclaimedBytes, 11_000);
      assert.equal(firstPass.stoppedReason, "completed");
      assert.isFalse(firstPass.hasMore);

      // Sequence continuity & row count preserved (zero rows deleted).
      assert.equal(yield* store.getHighWaterSequence(), highWaterBefore);
      const replayed = yield* Stream.runCollect(store.readAll()).pipe(
        Effect.map((chunk) => Array.from(chunk)),
      );
      assert.equal(replayed.length, 8);
      assert.deepStrictEqual(
        replayed.map((e) => e.sequence),
        [
          bulkyTool.sequence,
          fileChangeTool.sequence,
          imageGenTool.sequence,
          protectedTurn.sequence,
          protectedMatesCard.sequence,
          messageEvent.sequence,
          recentBulky.sequence,
          smallActivity.sequence,
        ],
      );

      // Compacted row decodes cleanly through OrchestrationEvent schema with tombstone & metadata intact.
      const compactedEvent = replayed[0]!;
      assert.equal(compactedEvent.type, "thread.activity-appended");
      if (compactedEvent.type === "thread.activity-appended") {
        assert.equal(compactedEvent.payload.activity.id, EventId.makeUnsafe("act-tool-1"));
        assert.equal(compactedEvent.payload.activity.kind, "tool.completed");
        assert.equal(compactedEvent.payload.activity.summary, "Ran test suite");
        assert.deepStrictEqual(compactedEvent.payload.activity.payload, {
          _compacted: true,
          compactedAt: "2026-12-13T00:00:00.000Z",
          originalBytes: (compactedEvent.payload.activity.payload as { originalBytes: number })
            .originalBytes,
          itemType: "command_execution",
          toolName: "shell",
          status: "failed",
        });
      }

      // Studio file_change and image_generation completions stayed completely uncompacted.
      const replayedFileChange = replayed[1]!;
      assert.equal(replayedFileChange.type, "thread.activity-appended");
      if (replayedFileChange.type === "thread.activity-appended") {
        assert.deepStrictEqual(
          (replayedFileChange.payload.activity.payload as { changedFiles: string[] }).changedFiles,
          ["src/index.ts"],
        );
      }
      const replayedImageGen = replayed[2]!;
      assert.equal(replayedImageGen.type, "thread.activity-appended");
      if (replayedImageGen.type === "thread.activity-appended") {
        assert.deepStrictEqual(
          (
            replayedImageGen.payload.activity.payload as {
              data: { generatedImage: { relativePath: string } };
            }
          ).data.generatedImage,
          { relativePath: "images/a.png" },
        );
      }

      // Re-running compaction is idempotent and does not re-scan the already-compacted row.
      const secondPass = yield* compactOrchestrationEvents({
        retainRecentEvents: 0,
        olderThanIso: "2026-06-01T00:00:00.000Z",
      });
      assert.equal(secondPass.compactedRows, 0);
      assert.equal(secondPass.reclaimedBytes, 0);
      assert.equal(secondPass.scannedRows, 5);
    }).pipe(Effect.provide(makeFreshLayer())),
);

it.effect(
  "fails closed on empty/incomplete projection_state, ignores static/per-thread CheckpointReactor rows at 0, and skips malformed JSON",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* OrchestrationEventStore;
      const threadId = ThreadId.makeUnsafe("thread-compact-fences");
      const ts = "2026-01-01T00:00:00.000Z";

      const bulky = yield* appendActivity(store, {
        threadId,
        id: "fence-bulky-1",
        kind: "runtime.diagnostic",
        occurredAt: ts,
        payload: { dump: "q".repeat(8_000) },
      });

      // Insert a raw malformed JSON activity row to ensure compaction safely skips it without crashing.
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, command_id, causation_event_id, correlation_id,
          actor_kind, payload_json, metadata_json
        ) VALUES (
          'evt-malformed-json', 'thread', ${threadId}, 99, 'thread.activity-appended',
          ${ts}, NULL, NULL, NULL,
          'provider', ${`{not-valid-json:${"x".repeat(5_000)}`}, '{}'
        )
      `;

      const highWater = yield* store.getHighWaterSequence();

      // 1. Empty projection_state MUST fail closed (safeMaxSequence === 0).
      yield* sql`DELETE FROM projection_state`;
      const emptyProjection = yield* compactOrchestrationEvents({ retainRecentEvents: 0 });
      assert.equal(emptyProjection.safeMaxSequence, 0);
      assert.equal(emptyProjection.compactedRows, 0);
      assert.equal(emptyProjection.stoppedReason, "nothing-eligible");

      // 2. Incomplete projection_state missing `projection.thread-activities` MUST fail closed.
      yield* advanceAllCursors(sql, highWater, ts);
      yield* sql`DELETE FROM projection_state WHERE projector = 'projection.thread-activities'`;
      const missingProjector = yield* compactOrchestrationEvents({ retainRecentEvents: 0 });
      assert.equal(missingProjector.safeMaxSequence, 0);
      assert.equal(missingProjector.compactedRows, 0);

      // 3. Missing required `provider-command-reactor.v1` consumer MUST fail closed.
      yield* advanceAllCursors(sql, highWater, ts);
      yield* sql`DELETE FROM orchestration_consumer_state WHERE consumer_name = 'provider-command-reactor.v1'`;
      const missingConsumer = yield* compactOrchestrationEvents({ retainRecentEvents: 0 });
      assert.equal(missingConsumer.safeMaxSequence, 0);
      assert.equal(missingConsumer.compactedRows, 0);

      // 4. Realistic CheckpointReactor immutable 0-valued rows and idle per-thread consumer rows
      //    MUST NOT pin safeMaxSequence at 0 once global consumers and all projectors have advanced.
      yield* advanceAllCursors(sql, highWater, ts);
      for (const staticConsumer of [
        "checkpoint-reactor.runtime-outcomes.v1",
        "checkpoint-reactor.runtime-adoption.v1",
        "checkpoint-reactor.domain-adoption.v1",
        "checkpoint-reactor.domain-recovery.v1",
        'provider-command-reactor.thread-processed.v1:"idle-thread"',
      ]) {
        yield* sql`
          INSERT INTO orchestration_consumer_state (consumer_name, last_acked_sequence, created_at, updated_at)
          VALUES (${staticConsumer}, 0, ${ts}, ${ts})
          ON CONFLICT (consumer_name) DO UPDATE SET last_acked_sequence = 0
        `;
      }

      const result = yield* compactOrchestrationEvents({ retainRecentEvents: 0 });
      assert.equal(result.safeMaxSequence, highWater);
      assert.equal(result.compactedRows, 1);
      assert.equal(result.skippedRows, 1); // malformed JSON row safely skipped
      assert.equal(result.stoppedReason, "completed");

      const [compactedRow] = yield* sql<{ readonly payloadJson: string }>`
        SELECT payload_json AS "payloadJson"
        FROM orchestration_events WHERE sequence = ${bulky.sequence}
      `;
      assert.include(compactedRow!.payloadJson, '"_compacted":true');
    }).pipe(Effect.provide(makeFreshLayer())),
);

it.effect(
  "respects maxRowsPerChunk, maxDurationMs, cursor fences, retainRecentEvents, and resumable cursor pagination",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* OrchestrationEventStore;
      const threadId = ThreadId.makeUnsafe("thread-compact-chunked");
      const ts = "2026-01-01T00:00:00.000Z";

      const sequences: Array<number> = [];
      for (let i = 1; i <= 10; i += 1) {
        const ev = yield* appendActivity(store, {
          threadId,
          id: `chunk-act-${i}`,
          kind: "runtime.diagnostic",
          occurredAt: ts,
          payload: { dump: "d".repeat(8_000) },
        });
        sequences.push(ev.sequence);
      }

      // Cursor fence at sequence 7 keeps sequences 8..10 untouched even if retainRecentEvents is 0.
      yield* advanceAllCursors(sql, sequences[6]!, ts);

      // Deterministic synthetic clock: advances 60ms on each call so maxDurationMs=50 stops after 1 chunk.
      let clock = 0;
      const pass1 = yield* compactOrchestrationEvents({
        maxRowsPerChunk: 3,
        maxDurationMs: 50,
        retainRecentEvents: 0,
        nowMs: () => {
          const current = clock;
          clock += 60;
          return current;
        },
      });
      assert.equal(pass1.chunksProcessed, 1);
      assert.equal(pass1.scannedRows, 3);
      assert.equal(pass1.compactedRows, 3);
      assert.equal(pass1.safeMaxSequence, sequences[6]);
      assert.equal(pass1.lastScannedSequence, sequences[2]);
      assert.equal(pass1.stoppedReason, "duration-budget");
      assert.isTrue(pass1.hasMore);

      // Resume from pass1.lastScannedSequence with chunk limit 1.
      const pass2 = yield* compactOrchestrationEvents({
        maxRowsPerChunk: 3,
        maxChunks: 1,
        maxDurationMs: 10_000,
        retainRecentEvents: 0,
        startAfterSequence: pass1.lastScannedSequence,
      });
      assert.equal(pass2.chunksProcessed, 1);
      assert.equal(pass2.compactedRows, 3);
      assert.equal(pass2.lastScannedSequence, sequences[5]);
      assert.isTrue(pass2.hasMore);

      // Final pass finishes sequence 7 and leaves 8..10 untouched (behind projection_state fence).
      const pass3 = yield* compactOrchestrationEvents({
        maxRowsPerChunk: 3,
        maxDurationMs: 10_000,
        retainRecentEvents: 0,
        startAfterSequence: pass2.lastScannedSequence,
      });
      assert.equal(pass3.compactedRows, 1);
      assert.equal(pass3.stoppedReason, "completed");
      assert.isFalse(pass3.hasMore);

      // Verify sequences 8..10 stayed uncompacted, and retainRecentEvents=2 protects 9..10 even after cursor catches up.
      yield* advanceAllCursors(sql, sequences[9]!, ts);
      const pass4 = yield* compactOrchestrationEvents({
        maxRowsPerChunk: 10,
        retainRecentEvents: 2,
      });
      assert.equal(pass4.safeMaxSequence, sequences[7]);
      assert.equal(pass4.compactedRows, 1); // Only sequence 8 compacted; 9 and 10 retained.
      assert.equal(pass4.stoppedReason, "completed");

      // Verify all 10 events still decode cleanly.
      const allEvents = yield* Stream.runCollect(store.readAll()).pipe(
        Effect.map((chunk) => Array.from(chunk)),
      );
      assert.equal(allEvents.length, 10);
    }).pipe(Effect.provide(makeFreshLayer())),
);
