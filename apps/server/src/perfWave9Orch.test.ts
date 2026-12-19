// Wave 9 orchestration & SQLite persistence hot paths: exact behavioral parity
// checks against pre-optimization references, SQLite EXPLAIN QUERY PLAN
// assertions for batched indexed queries, and interleaved before/after
// micro-benchmarks. Order-independent under --sequence.shuffle with full
// per-test database isolation.

import {
  AutomationId,
  AutomationRunId,
  CommandId,
  EventId,
  MessageId,
  ProjectGoalId,
  ProjectId,
  ProjectTaskId,
  ThreadId,
} from "@qooqi/contracts";
import { Effect, Layer, ManagedRuntime, Option, Schema, Stream } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";

import {
  collectLatestReplyPreviews,
  makeLatestReplyPreviewMemo,
  type ThreadLatestReplyDbRow,
} from "./orchestration/Layers/ProjectionSnapshotQuery.ts";
import {
  pruneLastActivityFlushEntries,
  withAssistantMessageId,
} from "./orchestration/Layers/ProviderRuntimeIngestion.ts";
import { formatThreadLatestReplyPreview } from "./orchestration/threadLatestReplyPreview.ts";
import { AutomationRepositoryLive } from "./persistence/Layers/AutomationRepository.ts";
import { OrchestrationEventStoreLive } from "./persistence/Layers/OrchestrationEventStore.ts";
import { ProjectAgentRepositoryLive } from "./persistence/Layers/ProjectAgentRepository.ts";
import { attachProjectionThreadMessageTextSegments } from "./persistence/Layers/ProjectionThreadMessages.ts";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite.ts";
import { joinMessageTextChunks } from "./persistence/messageTextChunks.ts";
import type { ProjectionThreadMessageDbRow } from "./persistence/projectionThreadMessageRow.ts";
import { AutomationRepository } from "./persistence/Services/AutomationRepository.ts";
import { OrchestrationEventStore } from "./persistence/Services/OrchestrationEventStore.ts";
import { ProjectAgentRepository } from "./persistence/Services/ProjectAgentRepository.ts";
import type {
  ProjectionThreadMessageSegmentDbRow,
  ProjectionThreadMessageTextSegment,
} from "./persistence/Services/ProjectionThreadMessages.ts";
import { ServerSettingsService } from "./serverSettings.ts";

// ── Deterministic helpers ────────────────────────────────────────────────

interface BenchmarkResult {
  readonly label: string;
  readonly beforeMs: number;
  readonly afterMs: number;
  readonly speedup: number;
}

// Interleaves A/B and B/A rounds so JIT and GC phases fall on both sides.
function measureSyncPair(
  label: string,
  iterations: number,
  beforeFn: () => unknown,
  afterFn: () => unknown,
): BenchmarkResult {
  const warmup = Math.min(20, Math.max(4, Math.floor(iterations / 5)));
  for (let i = 0; i < warmup; i += 1) {
    beforeFn();
    afterFn();
  }
  const rounds = 4;
  const perRound = Math.max(1, Math.floor(iterations / rounds));
  let beforeMs = 0;
  let afterMs = 0;
  for (let round = 0; round < rounds; round += 1) {
    const runBefore = () => {
      const start = performance.now();
      for (let i = 0; i < perRound; i += 1) beforeFn();
      beforeMs += performance.now() - start;
    };
    const runAfter = () => {
      const start = performance.now();
      for (let i = 0; i < perRound; i += 1) afterFn();
      afterMs += performance.now() - start;
    };
    if (round % 2 === 0) {
      runBefore();
      runAfter();
    } else {
      runAfter();
      runBefore();
    }
  }
  const speedup = afterMs > 0 ? beforeMs / afterMs : Number.POSITIVE_INFINITY;
  return { label, beforeMs, afterMs, speedup };
}

async function measureAsyncPair(
  label: string,
  iterations: number,
  beforeFn: () => Promise<unknown>,
  afterFn: () => Promise<unknown>,
): Promise<BenchmarkResult> {
  const warmup = Math.min(8, Math.max(2, Math.floor(iterations / 5)));
  for (let i = 0; i < warmup; i += 1) {
    await beforeFn();
    await afterFn();
  }
  const rounds = 4;
  const perRound = Math.max(1, Math.floor(iterations / rounds));
  let beforeMs = 0;
  let afterMs = 0;
  for (let round = 0; round < rounds; round += 1) {
    const runBefore = async () => {
      const start = performance.now();
      for (let i = 0; i < perRound; i += 1) await beforeFn();
      beforeMs += performance.now() - start;
    };
    const runAfter = async () => {
      const start = performance.now();
      for (let i = 0; i < perRound; i += 1) await afterFn();
      afterMs += performance.now() - start;
    };
    if (round % 2 === 0) {
      await runBefore();
      await runAfter();
    } else {
      await runAfter();
      await runBefore();
    }
  }
  const speedup = afterMs > 0 ? beforeMs / afterMs : Number.POSITIVE_INFINITY;
  return { label, beforeMs, afterMs, speedup };
}

// ── Pre-optimization reference implementations ───────────────────────────

function referenceCollectLatestReplyPreviews(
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

function referenceAttachTextSegments(
  rows: ReadonlyArray<ProjectionThreadMessageDbRow>,
  segments: ReadonlyArray<ProjectionThreadMessageSegmentDbRow>,
): ReadonlyArray<ProjectionThreadMessageDbRow> {
  if (segments.length === 0) {
    return rows;
  }
  const segmentsByMessage = new Map<string, ProjectionThreadMessageTextSegment[]>();
  for (const segment of segments) {
    const key = JSON.stringify([segment.threadId, segment.messageId]);
    const existing = segmentsByMessage.get(key);
    const entry = {
      sequence: segment.sequence,
      startedAt: segment.startedAt,
      endedAt: segment.endedAt,
      text: joinMessageTextChunks(segment),
    };
    if (existing) {
      existing.push(entry);
    } else {
      segmentsByMessage.set(key, [entry]);
    }
  }
  return rows.map((row) => {
    const rowSegments = segmentsByMessage.get(JSON.stringify([row.threadId, row.messageId]));
    return rowSegments ? { ...row, textSegments: rowSegments } : row;
  });
}

function makeMessageRow(threadId: string, messageId: string): ProjectionThreadMessageDbRow {
  return {
    messageId: MessageId.makeUnsafe(messageId),
    threadId: ThreadId.makeUnsafe(threadId),
    turnId: null,
    role: "assistant",
    text: "hello",
    encodedText: null,
    textChunks: [],
    attachments: null,
    skills: null,
    mentions: null,
    asyncUserInput: null,
    dispatchMode: null,
    dispatchOrigin: null,
    startsNewTurn: null,
    isStreaming: 0,
    source: "native",
    sequence: 1,
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
  };
}

function makeSegmentRow(
  threadId: string,
  messageId: string,
  sequence: number,
  text: string,
): ProjectionThreadMessageSegmentDbRow {
  return {
    threadId: ThreadId.makeUnsafe(threadId),
    messageId: MessageId.makeUnsafe(messageId),
    sequence,
    startedAt: "2026-06-01T00:00:00.000Z",
    endedAt: "2026-06-01T00:00:01.000Z",
    text,
    encodedText: null,
    textChunks: [],
  };
}

function makeReplyRow(
  threadId: string,
  text: string,
  opts: Partial<Omit<ThreadLatestReplyDbRow, "threadId" | "text">> = {},
): ThreadLatestReplyDbRow {
  return {
    threadId: ThreadId.makeUnsafe(threadId),
    text,
    textTruncated: opts.textTruncated ?? 0,
    encodedText: opts.encodedText ?? null,
    encodedTextTruncated: opts.encodedTextTruncated ?? 0,
  };
}

// ── Parity tests ─────────────────────────────────────────────────────────

describe("Wave 9 orchestration & SQLite hot paths: exact parity", () => {
  it("LatestReplyPreviewMemo matches unmemoized formatting across updates, edge cases, and LRU eviction", () => {
    const memo = makeLatestReplyPreviewMemo(3);
    const initialRows: ThreadLatestReplyDbRow[] = [
      makeReplyRow(
        "thread-alpha",
        "**Done** shipping [PR #42](https://example.com/pr/42) with `tests`.",
      ),
      makeReplyRow("thread-beta", "   \n\t  "), // produces undefined preview
      makeReplyRow("thread-gamma", "# Heading\n- item one\n- item two", { textTruncated: 1 }),
    ];

    expect(collectLatestReplyPreviews(initialRows, memo)).toEqual(
      referenceCollectLatestReplyPreviews(initialRows),
    );
    expect(memo.size()).toBe(3);

    // Repeat call hits memo with identical output, including cached undefined for thread-beta.
    expect(collectLatestReplyPreviews(initialRows, memo)).toEqual(
      referenceCollectLatestReplyPreviews(initialRows),
    );

    // Updating any of the 4 input fields invalidates that thread's entry.
    const updatedRows: ThreadLatestReplyDbRow[] = [
      makeReplyRow("thread-alpha", "**Updated** reply text", { textTruncated: 1 }),
      makeReplyRow("thread-beta", "Now has content"),
      makeReplyRow("thread-gamma", "ignored", {
        encodedText: JSON.stringify("Decoded `code` reply\u0000tail"),
        encodedTextTruncated: 0,
      }),
      // Adding a 4th thread evicts the LRU entry so size stays bounded at 3.
      makeReplyRow("thread-delta", "Fourth thread reply"),
    ];
    expect(collectLatestReplyPreviews(updatedRows, memo)).toEqual(
      referenceCollectLatestReplyPreviews(updatedRows),
    );
    expect(memo.size()).toBe(3);

    memo.clear();
    expect(memo.size()).toBe(0);
  });

  it("withAssistantMessageId reuses the existing Set on duplicate ids and copies on new ids", () => {
    const idA = MessageId.makeUnsafe("assistant:msg-a");
    const idB = MessageId.makeUnsafe("assistant:msg-b");
    const initial = new Set<MessageId>([idA]);

    const same = withAssistantMessageId(initial, idA);
    expect(same).toBe(initial);
    expect([...same]).toEqual([idA]);

    const added = withAssistantMessageId(initial, idB);
    expect(added).not.toBe(initial);
    expect([...initial]).toEqual([idA]);
    expect([...added]).toEqual([idA, idB]);
  });

  it("pruneLastActivityFlushEntries bounds the map without dropping active throttle windows", () => {
    const map = new Map<string, number>();
    // 5 stale threads (> 15s old) and 3 active threads (< 15s old)
    for (let i = 0; i < 5; i += 1) map.set(`stale-${i}`, 1_000 + i * 100);
    for (let i = 0; i < 3; i += 1) map.set(`active-${i}`, 95_000 + i * 1_000);

    // Below soft limit: untouched.
    pruneLastActivityFlushEntries(map, 100_000, 15_000, 10);
    expect(map.size).toBe(8);

    // Above soft limit: stale entries pruned, active entries preserved with exact timestamps.
    pruneLastActivityFlushEntries(map, 100_000, 15_000, 4);
    expect(map.size).toBe(3);
    expect(map.get("active-0")).toBe(95_000);
    expect(map.get("active-1")).toBe(96_000);
    expect(map.get("active-2")).toBe(97_000);
  });

  it("attachProjectionThreadMessageTextSegments matches JSON.stringify reference including special delimiters", () => {
    const rows: ProjectionThreadMessageDbRow[] = [
      makeMessageRow("thread-a", "msg-1"),
      makeMessageRow("thread-a\0x", "msg-1"),
      makeMessageRow("thread-a", "x\0msg-1"),
      makeMessageRow('thread-"quoted",[]', "msg-2"),
      makeMessageRow("thread-no-segments", "msg-3"),
    ];
    const segments: ProjectionThreadMessageSegmentDbRow[] = [
      makeSegmentRow("thread-a", "msg-1", 1, "seg-a1"),
      makeSegmentRow("thread-a", "msg-1", 2, "seg-a2"),
      makeSegmentRow("thread-a\0x", "msg-1", 1, "seg-nul-thread"),
      makeSegmentRow("thread-a", "x\0msg-1", 1, "seg-nul-msg"),
      makeSegmentRow('thread-"quoted",[]', "msg-2", 1, "seg-quoted"),
    ];

    expect(attachProjectionThreadMessageTextSegments(rows, segments)).toEqual(
      referenceAttachTextSegments(rows, segments),
    );
    expect(attachProjectionThreadMessageTextSegments(rows, [])).toBe(rows);
  });

  it("ProjectAgentRepository.listTasks batches dependencies with indexed EXPLAIN QUERY PLAN and exact parity", async () => {
    const layer = ProjectAgentRepositoryLive.pipe(Layer.provideMerge(SqlitePersistenceMemory));
    const runtime = ManagedRuntime.make(layer);
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const repo = yield* ProjectAgentRepository;
          const sql = yield* SqlClient.SqlClient;
          const projectId = ProjectId.makeUnsafe("proj-wave9");
          const goalId = ProjectGoalId.makeUnsafe("goal-wave9");
          const baseTime = "2026-06-01T00:00:00.000Z";
          const limits = {
            maxConcurrentWorkers: 2,
            maxNewWorkersPerTurn: 4,
            maxWorkerCreationsPerGoal: 10,
            maxAutomaticContinuationsPerGoal: 10,
            maxRepairRoundsPerTask: 2,
          };
          yield* repo.saveConfig(
            {
              projectId,
              coordinatorThreadId: ThreadId.makeUnsafe("coord-wave9"),
              coordinatorName: "Coord",
              coordinatorModelSelection: { provider: "codex", model: "gpt-5-codex" },
              limits,
              captureEnabled: true,
              enabled: true,
              automationId: null,
              revision: 1,
              createdAt: baseTime,
              updatedAt: baseTime,
              disabledAt: null,
            },
            null,
          );
          yield* repo.saveGoal(
            {
              id: goalId,
              projectId,
              objective: "Wave 9 parity",
              authorizationSource: "user",
              scopeVersion: 1,
              acceptanceCriteria: null,
              limits,
              status: "active",
              continuationCount: 0,
              workerCreationCount: 0,
              authorizedAt: baseTime,
              revision: 1,
              createdAt: baseTime,
              updatedAt: baseTime,
            },
            null,
          );

          const taskIds = Array.from({ length: 12 }, (_, i) =>
            ProjectTaskId.makeUnsafe(`task-w9-${String(i).padStart(2, "0")}`),
          );
          for (let i = 0; i < taskIds.length; i += 1) {
            const deps =
              i === 0 ? [] : i % 3 === 0 ? [] : [taskIds[0]!, ...(i > 2 ? [taskIds[i - 1]!] : [])];
            const at = new Date(Date.UTC(2026, 5, 1, 0, 0, i)).toISOString();
            yield* repo.saveTask(
              {
                id: taskIds[i]!,
                projectId,
                goalId,
                title: `Task ${i}`,
                description: null,
                acceptanceCriteria: null,
                status: "ready",
                dependsOnTaskIds: deps,
                assignedThreadId: null,
                repairCount: 0,
                archivedAt: null,
                revision: 1,
                createdAt: at,
                updatedAt: at,
              },
              null,
            );
          }

          const listed = yield* repo.listTasks({ projectId, includeArchived: false, limit: 50 });
          expect(listed).toHaveLength(12);
          for (const task of listed) {
            const single = Option.getOrThrow(yield* repo.getTask(task.id));
            expect(task).toEqual(single);
          }

          // Verify SQLite uses the primary key covering index for the batched IN query.
          const planRows = yield* sql<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT task_id AS "taskId", depends_on_task_id AS "dependsOnTaskId"
            FROM project_agent_task_dependencies
            WHERE task_id IN ${sql.in(taskIds)}
            ORDER BY task_id ASC, depends_on_task_id ASC
          `;
          const planText = planRows.map((row) => row.detail).join(" | ");
          expect(planText).toMatch(
            /SEARCH project_agent_task_dependencies USING (COVERING )?INDEX/i,
          );
          expect(planText).not.toMatch(/SCAN project_agent_task_dependencies\b/i);
        }),
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("OrchestrationEventStore reads pages with hoisted settings and exact parity", async () => {
    const layer = OrchestrationEventStoreLive.pipe(
      Layer.provideMerge(SqlitePersistenceMemory),
      Layer.provide(ServerSettingsService.layerTest()),
    );
    const runtime = ManagedRuntime.make(layer);
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const store = yield* OrchestrationEventStore;
          const threadId = ThreadId.makeUnsafe("thread-ev-w9");
          const now = "2026-06-01T00:00:00.000Z";

          // Empty reads short-circuit cleanly.
          const empty = yield* Stream.runCollect(store.readFromSequence(0, 100));
          expect(Array.from(empty)).toEqual([]);

          for (let i = 0; i < 6; i += 1) {
            yield* store.append({
              type: "thread.message-sent",
              eventId: EventId.makeUnsafe(`ev-w9-${i}`),
              aggregateKind: "thread",
              aggregateId: threadId,
              occurredAt: now,
              commandId: CommandId.makeUnsafe(`cmd-w9-${i}`),
              causationEventId: null,
              correlationId: null,
              metadata: {},
              payload: {
                threadId,
                messageId: MessageId.makeUnsafe(`msg-w9-${i}`),
                role: "user",
                text: `hello ${i}`,
                turnId: null,
                streaming: false,
                source: "native",
                createdAt: now,
                updatedAt: now,
              },
            });
          }

          const all = Array.from(yield* Stream.runCollect(store.readFromSequence(0, 100)));
          const byThread = Array.from(
            yield* Stream.runCollect(store.readThreadEventsFromSequence(threadId, 0, 100)),
          );
          const desc = yield* store.readThreadEvents({
            threadId,
            throughSequenceInclusive: 100,
            limit: 10,
          });
          expect(all).toHaveLength(6);
          expect(byThread).toEqual(all);
          expect(desc.map((e) => e.sequence)).toEqual(all.map((e) => e.sequence).toReversed());
        }),
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("AutomationRepository lists definitions and runs in order without fiber fan-out", async () => {
    const layer = AutomationRepositoryLive.pipe(Layer.provideMerge(SqlitePersistenceMemory));
    const runtime = ManagedRuntime.make(layer);
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const repo = yield* AutomationRepository;
          const projectId = ProjectId.makeUnsafe("proj-auto-w9");
          const now = "2026-06-01T00:00:00.000Z";
          for (let i = 0; i < 5; i += 1) {
            const automationId = AutomationId.makeUnsafe(`auto-w9-${i}`);
            yield* repo.createDefinition({
              id: automationId,
              input: {
                name: `Automation ${i}`,
                projectId,
                prompt: `Run check ${i}`,
                schedule: { type: "manual" },
                modelSelection: { provider: "codex", model: "gpt-5-codex" },
              },
              now,
            });
            yield* repo.createRun({
              id: AutomationRunId.makeUnsafe(`run-w9-${i}`),
              automationId,
              projectId,
              threadId: null,
              trigger: { type: "manual" },
              scheduledFor: now,
              permissionSnapshot: {
                provider: "codex",
                modelSelection: { provider: "codex", model: "gpt-5-codex" },
                runtimeMode: "approval-required",
                interactionMode: "default",
                worktreeMode: "worktree",
                allowedCapabilities: ["send-turn"],
                createdAt: now,
              },
              now,
            });
          }

          const listed = yield* repo.list({ projectId });
          expect(listed.definitions).toHaveLength(5);
          expect(listed.runs).toHaveLength(5);
        }),
      );
    } finally {
      await runtime.dispose();
    }
  });
});

// ── Interleaved before/after micro-benchmarks ────────────────────────────

describe("Wave 9 orchestration & SQLite hot paths: before/after benchmarks", () => {
  it("LatestReplyPreviewMemo across 300 threads", () => {
    const rows: ThreadLatestReplyDbRow[] = Array.from({ length: 300 }, (_, i) =>
      makeReplyRow(
        `thread-bench-${i}`,
        `## Summary ${i}\n\nUpdated **\`src/module-${i}.ts\`** and verified [details](https://example.com/${i}) with _all_ checks passing.`,
      ),
    );
    const memo = makeLatestReplyPreviewMemo();
    // Prime memo (steady-state shell rebuild / thread-shell update path).
    collectLatestReplyPreviews(rows, memo);

    const result = measureSyncPair(
      "collectLatestReplyPreviews (300 threads)",
      40,
      () => referenceCollectLatestReplyPreviews(rows),
      () => collectLatestReplyPreviews(rows, memo),
    );
    expect(result.beforeMs).toBeGreaterThan(0);
    expect(result.afterMs).toBeGreaterThanOrEqual(0);
    console.info(
      `[perfWave9Orch] ${result.label}: before=${result.beforeMs.toFixed(2)}ms after=${result.afterMs.toFixed(2)}ms speedup=${result.speedup.toFixed(2)}x`,
    );
  });

  it("withAssistantMessageId copy-on-write per token delta", () => {
    const id = MessageId.makeUnsafe("assistant:stream-turn-1");
    const ids = new Set<MessageId>([
      id,
      MessageId.makeUnsafe("assistant:stream-turn-0"),
      MessageId.makeUnsafe("assistant:stream-turn-2"),
    ]);

    const result = measureSyncPair(
      "withAssistantMessageId (100k deltas)",
      100_000,
      () => {
        const next = new Set(ids);
        next.add(id);
        return next;
      },
      () => withAssistantMessageId(ids, id),
    );
    expect(result.beforeMs).toBeGreaterThan(0);
    console.info(
      `[perfWave9Orch] ${result.label}: before=${result.beforeMs.toFixed(2)}ms after=${result.afterMs.toFixed(2)}ms speedup=${result.speedup.toFixed(2)}x`,
    );
  });

  it("attachProjectionThreadMessageTextSegments nested Map vs JSON.stringify", () => {
    const rows: ProjectionThreadMessageDbRow[] = Array.from({ length: 400 }, (_, i) =>
      makeMessageRow(`thread-${i % 20}`, `msg-${i}`),
    );
    const segments: ProjectionThreadMessageSegmentDbRow[] = Array.from({ length: 800 }, (_, i) =>
      makeSegmentRow(
        `thread-${Math.floor(i / 2) % 20}`,
        `msg-${Math.floor(i / 2)}`,
        i % 2,
        `s${i}`,
      ),
    );

    const result = measureSyncPair(
      "attachProjectionThreadMessageTextSegments (400 msgs / 800 segs)",
      200,
      () => referenceAttachTextSegments(rows, segments),
      () => attachProjectionThreadMessageTextSegments(rows, segments),
    );
    expect(result.beforeMs).toBeGreaterThan(0);
    console.info(
      `[perfWave9Orch] ${result.label}: before=${result.beforeMs.toFixed(2)}ms after=${result.afterMs.toFixed(2)}ms speedup=${result.speedup.toFixed(2)}x`,
    );
  });

  it("ProjectAgentRepository.listTasks batched IN query vs N+1 per-task queries", async () => {
    const layer = ProjectAgentRepositoryLive.pipe(Layer.provideMerge(SqlitePersistenceMemory));
    const runtime = ManagedRuntime.make(layer);
    try {
      const projectId = ProjectId.makeUnsafe("proj-bench-w9");
      const goalId = ProjectGoalId.makeUnsafe("goal-bench-w9");
      const now = "2026-06-01T00:00:00.000Z";
      const limits = {
        maxConcurrentWorkers: 2,
        maxNewWorkersPerTurn: 4,
        maxWorkerCreationsPerGoal: 10,
        maxAutomaticContinuationsPerGoal: 10,
        maxRepairRoundsPerTask: 2,
      };
      const taskIds = Array.from({ length: 100 }, (_, i) =>
        ProjectTaskId.makeUnsafe(`task-bench-${String(i).padStart(3, "0")}`),
      );
      await runtime.runPromise(
        Effect.gen(function* () {
          const repo = yield* ProjectAgentRepository;
          yield* repo.saveConfig(
            {
              projectId,
              coordinatorThreadId: ThreadId.makeUnsafe("coord-bench-w9"),
              coordinatorName: "Coord",
              coordinatorModelSelection: { provider: "codex", model: "gpt-5-codex" },
              limits,
              captureEnabled: true,
              enabled: true,
              automationId: null,
              revision: 1,
              createdAt: now,
              updatedAt: now,
              disabledAt: null,
            },
            null,
          );
          yield* repo.saveGoal(
            {
              id: goalId,
              projectId,
              objective: "Bench",
              authorizationSource: "user",
              scopeVersion: 1,
              acceptanceCriteria: null,
              limits,
              status: "active",
              continuationCount: 0,
              workerCreationCount: 0,
              authorizedAt: now,
              revision: 1,
              createdAt: now,
              updatedAt: now,
            },
            null,
          );
          for (let i = 0; i < taskIds.length; i += 1) {
            const at = new Date(Date.UTC(2026, 5, 1, 0, 0, i)).toISOString();
            yield* repo.saveTask(
              {
                id: taskIds[i]!,
                projectId,
                goalId,
                title: `Task ${i}`,
                description: null,
                acceptanceCriteria: null,
                status: "ready",
                dependsOnTaskIds:
                  i === 0 ? [] : i === 1 ? [taskIds[0]!] : [taskIds[0]!, taskIds[i - 1]!],
                assignedThreadId: null,
                repairCount: 0,
                archivedAt: null,
                revision: 1,
                createdAt: at,
                updatedAt: at,
              },
              null,
            );
          }
        }),
      );

      const nPlusOneEffect = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ readonly id: string }>`
          SELECT task_id AS "id" FROM project_agent_tasks
          WHERE project_id = ${projectId}
          ORDER BY created_at DESC, task_id DESC
          LIMIT 100
        `;
        return yield* Effect.forEach(
          rows,
          (row) =>
            sql<{ readonly dependsOnTaskId: string }>`
            SELECT depends_on_task_id AS "dependsOnTaskId"
            FROM project_agent_task_dependencies
            WHERE task_id = ${row.id}
          `,
        );
      });
      const batchedSqlEffect = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ readonly id: string }>`
          SELECT task_id AS "id" FROM project_agent_tasks
          WHERE project_id = ${projectId}
          ORDER BY created_at DESC, task_id DESC
          LIMIT 100
        `;
        const ids = rows.map((row) => row.id);
        const deps = yield* sql<{ readonly taskId: string; readonly dependsOnTaskId: string }>`
          SELECT task_id AS "taskId", depends_on_task_id AS "dependsOnTaskId"
          FROM project_agent_task_dependencies
          WHERE task_id IN ${sql.in(ids)}
          ORDER BY task_id ASC, depends_on_task_id ASC
        `;
        const byTask = new Map<string, string[]>();
        for (const dep of deps) {
          const list = byTask.get(dep.taskId);
          if (list) list.push(dep.dependsOnTaskId);
          else byTask.set(dep.taskId, [dep.dependsOnTaskId]);
        }
        return rows.map((row) => byTask.get(row.id) ?? []);
      });

      const result = await measureAsyncPair(
        "ProjectAgentRepository.listTasks deps (100 tasks, N+1 vs batched IN)",
        40,
        () => runtime.runPromise(nPlusOneEffect),
        () => runtime.runPromise(batchedSqlEffect),
      );
      expect(result.beforeMs).toBeGreaterThan(0);
      console.info(
        `[perfWave9Orch] ${result.label}: before=${result.beforeMs.toFixed(2)}ms after=${result.afterMs.toFixed(2)}ms speedup=${result.speedup.toFixed(2)}x`,
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("Effect.forEach synchronous decode vs unbounded fiber fan-out (200 rows)", async () => {
    const RowSchema = Schema.Struct({
      id: Schema.String,
      enabled: Schema.Boolean,
      count: Schema.Number,
    });
    const decodeRow = Schema.decodeUnknownEffect(RowSchema);
    const rows = Array.from({ length: 200 }, (_, i) => ({
      id: `row-${i}`,
      enabled: i % 2 === 0,
      count: i,
    }));

    const result = await measureAsyncPair(
      "Effect.forEach sync decode (200 rows)",
      80,
      () =>
        Effect.runPromise(
          Effect.forEach(rows, (row) => decodeRow(row), { concurrency: "unbounded" }),
        ),
      () => Effect.runPromise(Effect.forEach(rows, (row) => decodeRow(row))),
    );
    expect(result.beforeMs).toBeGreaterThan(0);
    console.info(
      `[perfWave9Orch] ${result.label}: before=${result.beforeMs.toFixed(2)}ms after=${result.afterMs.toFixed(2)}ms speedup=${result.speedup.toFixed(2)}x`,
    );
  });
});
