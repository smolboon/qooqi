import { CommandId, EventId, MessageId, ThreadId } from "@qooqi/contracts";
import { assert, it } from "@effect/vitest";
import { Effect, Layer, Schema, Stream } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  ORCHESTRATION_EVENT_COMPACTION_INDEX_NAME,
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
    yield* sql`
      INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
      VALUES ('projection.hot', ${sequence}, ${updatedAt})
      ON CONFLICT (projector) DO UPDATE SET
        last_applied_sequence = excluded.last_applied_sequence,
        updated_at = excluded.updated_at
    `;
    yield* sql`
      UPDATE orchestration_consumer_state
      SET last_acked_sequence = ${sequence}, updated_at = ${updatedAt}
    `;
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
  "compacts bulky diagnostic/tool payloads in place while preserving protected events, sequence continuity, and OrchestrationEventStore replay",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* OrchestrationEventStore;
      const threadId = ThreadId.makeUnsafe("thread-compact-1");
      const oldTime = "2026-01-01T00:00:00.000Z";
      const recentTime = "2026-12-10T00:00:00.000Z";

      // 1. Bulky compactable tool output (old)
      const bulkyTool = yield* appendActivity(store, {
        threadId,
        id: "act-tool-1",
        kind: "tool.completed",
        occurredAt: oldTime,
        summary: "Ran test suite",
        payload: {
          itemType: "command_execution",
          toolName: "shell",
          stdout: "x".repeat(12_000),
        },
      });

      // 2. Bulky protected activity (turn.completed — carries token usage; MUST NOT be compacted!)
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

      // 3. Bulky protected approval activity (MUST NOT be compacted!)
      const protectedApproval = yield* appendActivity(store, {
        threadId,
        id: "act-protected-approval",
        kind: "approval.requested",
        occurredAt: oldTime,
        summary: "Approval requested",
        payload: {
          requestId: "req-1",
          detail: "a".repeat(10_000),
        },
      });

      // 4. Bulky non-activity event (thread.message-sent — MUST NOT be compacted!)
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

      // 5. Bulky compactable command output (recent — excluded by olderThanIso)
      const recentBulky = yield* appendActivity(store, {
        threadId,
        id: "act-recent-cmd",
        kind: "command.output",
        occurredAt: recentTime,
        payload: { stdout: "r".repeat(12_000) },
      });

      // 6. Small activity (< 4096 bytes — never even enters partial index)
      const smallActivity = yield* appendActivity(store, {
        threadId,
        id: "act-small",
        kind: "tool.started",
        occurredAt: oldTime,
        payload: { toolName: "read_file" },
      });

      const highWaterBefore = yield* store.getHighWaterSequence();
      yield* advanceAllCursors(sql, highWaterBefore, recentTime);

      const firstPass = yield* compactOrchestrationEvents({
        retainRecentEvents: 0,
        olderThanIso: "2026-06-01T00:00:00.000Z",
        compactedAtIso: "2026-12-13T00:00:00.000Z",
      });

      assert.equal(firstPass.compactedRows, 1);
      assert.equal(firstPass.skippedRows, 3); // protectedTurn, protectedApproval, recentBulky
      assert.isAbove(firstPass.reclaimedBytes, 11_000);
      assert.equal(firstPass.stoppedReason, "completed");
      assert.isFalse(firstPass.hasMore);

      // Sequence continuity & row count preserved (zero rows deleted).
      assert.equal(yield* store.getHighWaterSequence(), highWaterBefore);
      const replayed = yield* Stream.runCollect(store.readAll()).pipe(
        Effect.map((chunk) => Array.from(chunk)),
      );
      assert.equal(replayed.length, 6);
      assert.deepStrictEqual(
        replayed.map((e) => e.sequence),
        [
          bulkyTool.sequence,
          protectedTurn.sequence,
          protectedApproval.sequence,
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
        });
      }

      // Protected rows and messages remain completely unchanged.
      const replayedTurn = replayed[1]!;
      assert.equal(replayedTurn.type, "thread.activity-appended");
      if (replayedTurn.type === "thread.activity-appended") {
        assert.deepStrictEqual(
          (replayedTurn.payload.activity.payload as { usage: unknown }).usage,
          { inputTokens: 1234, outputTokens: 567 },
        );
      }
      const replayedMessage = replayed[3]!;
      assert.equal(replayedMessage.type, "thread.message-sent");
      if (replayedMessage.type === "thread.message-sent") {
        assert.equal(replayedMessage.payload.text.length, 12_000);
      }

      // Re-running compaction is idempotent and does not re-scan the already-compacted row
      // because shrinking below 4096 bytes removed it from `idx_orch_events_activity_compaction`.
      const secondPass = yield* compactOrchestrationEvents({
        retainRecentEvents: 0,
        olderThanIso: "2026-06-01T00:00:00.000Z",
      });
      assert.equal(secondPass.compactedRows, 0);
      assert.equal(secondPass.reclaimedBytes, 0);
      assert.equal(secondPass.scannedRows, 3); // Only the 3 still-bulky skipped rows remain in the partial index.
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
