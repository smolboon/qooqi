import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  MessageId,
  OrchestrationCommand,
  ProjectId,
  ProviderInstanceId,
  RuntimeItemId,
  ThreadId,
  TurnId,
  type ProviderRuntimeEvent,
} from "@qooqi/contracts";
import { Effect, Layer, ManagedRuntime, Option, Schema } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Statement from "effect/unstable/sql/Statement";
import { describe, expect, it } from "vitest";

import { ServerConfig } from "./config.ts";
import { makeSqlitePersistenceLive } from "./persistence/Layers/Sqlite.ts";
import { ServerSettingsService } from "./serverSettings.ts";
import {
  compatibleAssistantText,
  isBatchableAssistantText,
} from "./provider/providerRuntimeTextBatch.ts";
import {
  FAST_DECODE_FALLBACK,
  tryDecodeProjectionCheckpointRowFast,
  tryDecodeProjectionLatestTurnRowFast,
  tryDecodeProjectionThreadActivityRowFast,
  tryDecodeProjectionThreadMessageRowFast,
  tryDecodeProjectionThreadSessionRowFast,
} from "./orchestration/Layers/projectionRowDecoders.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./orchestration/Layers/ProjectionSnapshotQuery.ts";
import { ProjectionSnapshotQuery } from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  projectProviderRuntimeActivities,
  providerActivityUpdateFingerprint,
  readableReasoningDetail,
} from "./orchestration/providerRuntimeActivityProjection.ts";
import {
  coalesceProviderRuntimeProgress,
  providerRuntimeProgressKey,
} from "./orchestration/providerRuntimeProgressCoalescing.ts";
import { fingerprintOrchestrationCommand } from "./orchestration/commandFingerprint.ts";
import { createEmptyReadModel, projectEvent } from "./orchestration/projector.ts";

const CREATED_AT = "2026-10-01T12:00:00.000Z";
const THREAD_ID = ThreadId.makeUnsafe("thread-perf-test");
const TURN_ID = TurnId.makeUnsafe("turn-perf-test");

function referenceCompatibleAssistantText(
  first: Extract<ProviderRuntimeEvent, { type: "content.delta" }>,
  next: Extract<ProviderRuntimeEvent, { type: "content.delta" }>,
): boolean {
  if (!isBatchableAssistantText(next) || first.eventId === next.eventId) {
    return false;
  }
  const { eventId: _fId, createdAt: _fAt, payload: fPayload, ...fRest } = first;
  const { eventId: _nId, createdAt: _nAt, payload: nPayload, ...nRest } = next;
  const { delta: _fDelta, ...fPayloadRest } = fPayload;
  const { delta: _nDelta, ...nPayloadRest } = nPayload;
  return isDeepStrictEqual(fRest, nRest) && isDeepStrictEqual(fPayloadRest, nPayloadRest);
}

function canonicalizeForTest(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeForTest);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).toSorted()) {
      if (record[key] !== undefined) out[key] = canonicalizeForTest(record[key]);
    }
    return out;
  }
  return value;
}

function referenceActivityAppendFingerprint(command: unknown): string {
  const decoded = Schema.decodeUnknownSync(OrchestrationCommand)(command);
  const { commandId: _commandId, ...intent } = decoded;
  const canonical = JSON.stringify(canonicalizeForTest({ version: 1, command: intent }));
  return createHash("sha256").update(canonical).digest("hex");
}

describe("perf hotpath optimizations — behavioral parity & query-plan guards", () => {
  describe("providerRuntimeTextBatch", () => {
    const baseDelta = (
      overrides: Record<string, unknown> = {},
    ): Extract<ProviderRuntimeEvent, { type: "content.delta" }> =>
      ({
        type: "content.delta",
        eventId: EventId.makeUnsafe("evt-1"),
        provider: "claudeAgent",
        createdAt: CREATED_AT,
        threadId: THREAD_ID,
        turnId: TURN_ID,
        itemId: RuntimeItemId.makeUnsafe("item-1"),
        providerRefs: { providerThreadId: "pt-1", providerTurnId: "pturn-1" },
        raw: {
          source: "claude.sdk.message",
          method: "stream_event",
          payload: {},
        },
        payload: { streamKind: "assistant_text", delta: "hello" },
        ...overrides,
      }) as Extract<ProviderRuntimeEvent, { type: "content.delta" }>;

    it("rejects non-batchable shapes and unknown keys in isBatchableAssistantText", () => {
      expect(isBatchableAssistantText(baseDelta())).toBe(true);
      expect(
        isBatchableAssistantText(
          baseDelta({
            raw: { source: "claude.sdk.message", payload: { nonEmpty: 1 } },
          }),
        ),
      ).toBe(false);
      expect(
        isBatchableAssistantText(
          baseDelta({ payload: { streamKind: "reasoning_text", delta: "hmm" } }),
        ),
      ).toBe(true);
      expect(
        compatibleAssistantText(
          baseDelta(),
          baseDelta({
            eventId: EventId.makeUnsafe("evt-reasoning"),
            payload: { streamKind: "reasoning_text", delta: "hmm" },
          }),
        ),
      ).toBe(false);
      expect(
        isBatchableAssistantText(
          baseDelta({ payload: { streamKind: "plan_text", delta: "plan" } }),
        ),
      ).toBe(false);
      expect(
        isBatchableAssistantText(baseDelta({ payload: { streamKind: "unknown", delta: "?" } })),
      ).toBe(false);
      expect(isBatchableAssistantText(baseDelta({ turnId: undefined }))).toBe(false);
      expect(isBatchableAssistantText(baseDelta({ extraTopKey: 1 }))).toBe(false);
      expect(
        isBatchableAssistantText(
          baseDelta({ payload: { streamKind: "assistant_text", delta: "x", extra: true } }),
        ),
      ).toBe(false);
      class CustomPayload {
        streamKind = "assistant_text";
        delta = "x";
      }
      // Class instance with only known own keys is batchable and matches via fallback
      // (identical to rest-destructuring + isDeepStrictEqual).
      expect(isBatchableAssistantText(baseDelta({ payload: new CustomPayload() }))).toBe(true);
      expect(
        compatibleAssistantText(
          baseDelta(),
          baseDelta({ eventId: EventId.makeUnsafe("evt-2"), payload: new CustomPayload() }),
        ),
      ).toBe(
        referenceCompatibleAssistantText(
          baseDelta(),
          baseDelta({ eventId: EventId.makeUnsafe("evt-2"), payload: new CustomPayload() }),
        ),
      );
    });

    it("matches isDeepStrictEqual across -0/+0, NaN, absent vs explicit undefined, prototypes, Dates, and extra keys", () => {
      const first = baseDelta();
      const nullProtoEmpty = Object.create(null) as Record<string, unknown>;
      const nullProtoRefs = Object.assign(Object.create(null) as Record<string, unknown>, {
        providerThreadId: "pt-1",
        providerTurnId: "pturn-1",
      });

      const pairs: Array<
        readonly [
          string,
          Extract<ProviderRuntimeEvent, { type: "content.delta" }>,
          Extract<ProviderRuntimeEvent, { type: "content.delta" }>,
        ]
      > = [
        ["identical stream", first, baseDelta({ eventId: EventId.makeUnsafe("evt-2") })],
        ["same eventId rejected", first, baseDelta({ eventId: EventId.makeUnsafe("evt-1") })],
        [
          "different turnId",
          first,
          baseDelta({
            eventId: EventId.makeUnsafe("evt-2"),
            turnId: TurnId.makeUnsafe("turn-other"),
          }),
        ],
        [
          "absent vs explicit undefined on event",
          baseDelta({ requestId: undefined }),
          baseDelta({ eventId: EventId.makeUnsafe("evt-2") }),
        ],
        [
          "absent vs explicit undefined in providerRefs",
          first,
          baseDelta({
            eventId: EventId.makeUnsafe("evt-2"),
            providerRefs: {
              providerThreadId: "pt-1",
              providerTurnId: "pturn-1",
              providerItemId: undefined,
            },
          }),
        ],
        [
          "absent vs explicit undefined in raw",
          first,
          baseDelta({
            eventId: EventId.makeUnsafe("evt-2"),
            raw: {
              source: "claude.sdk.message",
              method: "stream_event",
              messageType: undefined,
              payload: {},
            },
          }),
        ],
        [
          "-0 vs +0 in contentIndex",
          baseDelta({
            payload: { streamKind: "assistant_text", delta: "a", contentIndex: -0 },
          }),
          baseDelta({
            eventId: EventId.makeUnsafe("evt-2"),
            payload: { streamKind: "assistant_text", delta: "b", contentIndex: 0 },
          }),
        ],
        [
          "NaN vs NaN in summaryIndex",
          baseDelta({
            payload: { streamKind: "assistant_text", delta: "a", summaryIndex: Number.NaN },
          }),
          baseDelta({
            eventId: EventId.makeUnsafe("evt-2"),
            payload: { streamKind: "assistant_text", delta: "b", summaryIndex: Number.NaN },
          }),
        ],
        [
          "null-proto vs plain empty raw.payload",
          first,
          baseDelta({
            eventId: EventId.makeUnsafe("evt-2"),
            raw: {
              source: "claude.sdk.message",
              method: "stream_event",
              payload: nullProtoEmpty,
            },
          }),
        ],
        [
          "null-proto vs plain providerRefs",
          first,
          baseDelta({ eventId: EventId.makeUnsafe("evt-2"), providerRefs: nullProtoRefs }),
        ],
        [
          "null-proto vs null-proto matching raw.payload",
          baseDelta({
            raw: {
              source: "claude.sdk.message",
              method: "stream_event",
              payload: Object.create(null),
            },
          }),
          baseDelta({
            eventId: EventId.makeUnsafe("evt-2"),
            raw: { source: "claude.sdk.message", method: "stream_event", payload: nullProtoEmpty },
          }),
        ],
        [
          "Date vs plain object in raw.payload (non-batchable)",
          baseDelta({
            raw: { source: "claude.sdk.message", payload: new Date(0) },
          }),
          baseDelta({
            eventId: EventId.makeUnsafe("evt-2"),
            raw: { source: "claude.sdk.message", payload: {} },
          }),
        ],
        [
          "extra unknown key on first rejected",
          baseDelta({ customMeta: { k: 1 } }),
          baseDelta({ eventId: EventId.makeUnsafe("evt-2") }),
        ],
        [
          "extra unknown key on next rejected",
          first,
          baseDelta({ eventId: EventId.makeUnsafe("evt-2"), customMeta: { k: 1 } }),
        ],
      ];

      for (const [label, left, right] of pairs) {
        expect(compatibleAssistantText(left, right), label).toBe(
          referenceCompatibleAssistantText(left, right),
        );
      }
    });
  });

  describe("projectionRowDecoders fast-path parity & fallback", () => {
    it("decodes valid activity, message, session, latest-turn, and checkpoint rows and falls back on malformed inputs", () => {
      const validActivity = tryDecodeProjectionThreadActivityRowFast({
        activityId: "act-1",
        threadId: "thread-1",
        turnId: "turn-1",
        tone: "tool",
        kind: "tool.completed",
        summary: "Ran command",
        payload: JSON.stringify({ itemType: "command_execution", detail: "ok" }),
        sequence: 5,
        sequenceSource: "orchestration",
        createdAt: CREATED_AT,
      });
      expect(validActivity).not.toBe(FAST_DECODE_FALLBACK);
      expect(validActivity).toMatchObject({
        activityId: "act-1",
        sequence: 5,
        sequenceSource: "orchestration",
        payload: { itemType: "command_execution", detail: "ok" },
      });

      expect(
        tryDecodeProjectionThreadActivityRowFast({
          activityId: "act-1",
          threadId: "thread-1",
          turnId: null,
          tone: "bogus",
          kind: "tool.completed",
          summary: "Ran",
          payload: "{}",
          sequence: 1,
          createdAt: CREATED_AT,
        }),
      ).toBe(FAST_DECODE_FALLBACK);

      expect(
        tryDecodeProjectionThreadActivityRowFast({
          activityId: "act-1",
          threadId: "thread-1",
          turnId: null,
          tone: "info",
          kind: "k",
          summary: "s",
          payload: "{bad json",
          sequence: -1,
          createdAt: CREATED_AT,
        }),
      ).toBe(FAST_DECODE_FALLBACK);

      const validMessage = tryDecodeProjectionThreadMessageRowFast({
        messageId: "msg-1",
        threadId: "thread-1",
        turnId: "turn-1",
        role: "assistant",
        text: "hello",
        attachments: null,
        skills: "[]",
        mentions: null,
        dispatchMode: "steer",
        dispatchOrigin: null,
        startsNewTurn: 1,
        isStreaming: 0,
        source: "native",
        sequence: 12,
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
      });
      expect(validMessage).not.toBe(FAST_DECODE_FALLBACK);
      expect(validMessage).toMatchObject({
        messageId: "msg-1",
        isStreaming: 0,
        startsNewTurn: 1,
        dispatchMode: "steer",
        skills: [],
        sequence: 12,
      });

      expect(
        tryDecodeProjectionThreadMessageRowFast({
          messageId: "msg-1",
          threadId: "thread-1",
          turnId: null,
          role: "invalid_role",
          text: "hello",
          attachments: null,
          skills: null,
          mentions: null,
          isStreaming: 0,
          source: "native",
          sequence: null,
          createdAt: CREATED_AT,
          updatedAt: CREATED_AT,
        }),
      ).toBe(FAST_DECODE_FALLBACK);

      const validSession = tryDecodeProjectionThreadSessionRowFast({
        threadId: "thread-1",
        status: "running",
        providerName: "claudeAgent",
        providerInstanceId: null,
        runtimeMode: "full-access",
        activeTurnId: "turn-1",
        lastError: null,
        lastActivityAt: null,
        lastProgressAt: null,
        updatedAt: CREATED_AT,
      });
      expect(validSession).not.toBe(FAST_DECODE_FALLBACK);
      expect(
        tryDecodeProjectionThreadSessionRowFast({
          threadId: "thread-1",
          status: "bad-status",
          providerName: null,
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: CREATED_AT,
        }),
      ).toBe(FAST_DECODE_FALLBACK);

      const validLatestTurn = tryDecodeProjectionLatestTurnRowFast({
        threadId: "thread-1",
        turnId: "turn-1",
        state: "completed",
        requestedAt: CREATED_AT,
        startedAt: CREATED_AT,
        completedAt: CREATED_AT,
        assistantMessageId: "msg-1",
        userMessageId: "msg-0",
        sourceProposedPlanThreadId: null,
        sourceProposedPlanId: null,
      });
      expect(validLatestTurn).not.toBe(FAST_DECODE_FALLBACK);
      expect(
        tryDecodeProjectionLatestTurnRowFast({
          threadId: "thread-1",
          turnId: "turn-1",
          state: "unknown",
          requestedAt: CREATED_AT,
          startedAt: null,
          completedAt: null,
          assistantMessageId: null,
        }),
      ).toBe(FAST_DECODE_FALLBACK);

      const validCheckpoint = tryDecodeProjectionCheckpointRowFast({
        threadId: "thread-1",
        turnId: "turn-1",
        checkpointTurnCount: 1,
        checkpointRef: "refs/qooqi/cp/1",
        status: "ready",
        files: JSON.stringify([{ path: "a.ts", kind: "modified", additions: 2, deletions: 1 }]),
        assistantMessageId: "msg-1",
        completedAt: CREATED_AT,
      });
      expect(validCheckpoint).not.toBe(FAST_DECODE_FALLBACK);
      expect(
        tryDecodeProjectionCheckpointRowFast({
          threadId: "thread-1",
          turnId: "turn-1",
          checkpointTurnCount: -1,
          checkpointRef: "refs/qooqi/cp/0",
          status: "ready",
          files: "[]",
          assistantMessageId: null,
          completedAt: CREATED_AT,
        }),
      ).toBe(FAST_DECODE_FALLBACK);
    });
  });

  describe("ProjectionSnapshotQuery indexed query plans & window parity", () => {
    it("uses indexed (kind, thread_id) seeks and PK seeks in listThreadActivityRowsByThread and idx_projection_turns_thread_requested in listLatestTurnRows", async () => {
      const dir = await mkdtemp(join(tmpdir(), "qooqi-perf-plan-"));
      const dbPath = join(dir, "state.sqlite");
      const snapshotLayer = OrchestrationProjectionSnapshotQueryLive.pipe(
        Layer.provide(ServerSettingsService.layerTest()),
      );
      const runtime = ManagedRuntime.make(
        snapshotLayer.pipe(
          Layer.provideMerge(makeSqlitePersistenceLive(dbPath)),
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), dir)),
          Layer.provideMerge(NodeServices.layer),
        ),
      );

      try {
        const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
        const query = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
        const projectId = ProjectId.makeUnsafe("proj-plan");
        const threadId = ThreadId.makeUnsafe("thread-plan");

        await runtime.runPromise(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO projection_projects
                (project_id, title, workspace_root, scripts_json, created_at, updated_at)
                VALUES (${projectId}, 'Plan Proj', '/tmp/p', '[]', ${CREATED_AT}, ${CREATED_AT})`;
              yield* sql`INSERT INTO projection_threads
                (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
                 branch, worktree_path, created_at, updated_at)
                VALUES (${threadId}, ${projectId}, 'Plan Thread',
                  ${JSON.stringify({ provider: "claudeAgent", model: "claude-sonnet-4-6" })},
                  'full-access', ${DEFAULT_PROVIDER_INTERACTION_MODE}, NULL, NULL, ${CREATED_AT}, ${CREATED_AT})`;
              yield* sql`INSERT INTO projection_turns
                (thread_id, turn_id, pending_message_id, assistant_message_id, state,
                 requested_at, started_at, completed_at, checkpoint_turn_count, checkpoint_ref,
                 checkpoint_status, checkpoint_files_json)
                VALUES (${threadId}, 'turn-old', NULL, NULL, 'completed',
                  '2026-10-01T11:00:00.000Z', '2026-10-01T11:00:00.000Z', '2026-10-01T11:01:00.000Z',
                  1, 'refs/cp/1', 'ready', '[]'),
                (${threadId}, 'turn-new', NULL, NULL, 'completed',
                  '2026-10-01T12:00:00.000Z', '2026-10-01T12:00:00.000Z', '2026-10-01T12:01:00.000Z',
                  2, 'refs/cp/2', 'ready', '[]')`;

              // Populate >2000 activities spanning multiple turns + failure turn + task + singleton + unresolved approval
              const rows: Array<{
                id: string;
                turnId: string | null;
                tone: string;
                kind: string;
                summary: string;
                payload: string;
                seq: number;
              }> = [
                {
                  id: "act-failure-err",
                  turnId: "turn-old",
                  tone: "error",
                  kind: "runtime.error",
                  summary: "Error",
                  payload: JSON.stringify({ message: "boom" }),
                  seq: 1,
                },
                {
                  id: "act-task-start",
                  turnId: "turn-old",
                  tone: "info",
                  kind: "task.started",
                  summary: "Task started",
                  payload: JSON.stringify({ taskId: "task-1" }),
                  seq: 2,
                },
                {
                  id: "act-approval-open",
                  turnId: "turn-old",
                  tone: "approval",
                  kind: "approval.requested",
                  summary: "Needs approval",
                  payload: JSON.stringify({ requestId: "req-open", requestKind: "command" }),
                  seq: 3,
                },
                {
                  id: "act-singleton-tasks",
                  turnId: "turn-old",
                  tone: "info",
                  kind: "turn.tasks.updated",
                  summary: "Tasks updated",
                  payload: JSON.stringify({ tasks: [] }),
                  seq: 4,
                },
              ];
              for (let i = 5; i <= 2150; i += 1) {
                rows.push({
                  id: `act-${i}`,
                  turnId: i <= 150 ? "turn-cutoff" : `turn-r-${Math.floor(i / 25)}`,
                  tone: "tool",
                  kind: "tool.completed",
                  summary: "Tool",
                  payload: JSON.stringify({ itemType: "command_execution" }),
                  seq: i,
                });
              }
              yield* sql`INSERT INTO projection_thread_activities
                (activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at)
                SELECT json_extract(value, '$.id'), ${threadId}, json_extract(value, '$.turnId'),
                  json_extract(value, '$.tone'), json_extract(value, '$.kind'),
                  json_extract(value, '$.summary'), json_extract(value, '$.payload'),
                  json_extract(value, '$.seq'), ${CREATED_AT}
                FROM json_each(${JSON.stringify(rows)})`;
              yield* sql`INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
                VALUES ('projection.hot', 100, ${CREATED_AT}), ('projection.thread-shell-summaries', 100, ${CREATED_AT})`;
            }),
          ),
        );

        const activityPlans: string[] = [];
        const latestTurnPlans: string[] = [];

        const detailOption = await runtime.runPromise(
          query.getThreadDetailById(threadId).pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) =>
              Effect.gen(function* () {
                const [q, params] = statement.compile();
                if (q.includes("window_rows")) {
                  const plan = yield* sql
                    .unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${q}`, params)
                    .pipe(
                      Effect.provideService(Statement.CurrentTransformer, undefined),
                      Effect.orDie,
                    );
                  for (const row of plan) activityPlans.push(row.detail);
                }
                return statement;
              }),
            ),
          ),
        );

        await runtime.runPromise(
          query.getCommandReadModel().pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) =>
              Effect.gen(function* () {
                const [q, params] = statement.compile();
                if (q.includes("projection_turns") && q.includes("historyUpdatedAt")) {
                  const plan = yield* sql
                    .unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${q}`, params)
                    .pipe(
                      Effect.provideService(Statement.CurrentTransformer, undefined),
                      Effect.orDie,
                    );
                  for (const row of plan) latestTurnPlans.push(row.detail);
                }
                return statement;
              }),
            ),
          ),
        );

        expect(Option.isSome(detailOption)).toBe(true);
        const detail = Option.getOrThrow(detailOption);
        const ids = new Set(detail.activities.map((a) => a.id));
        // Retained beyond the 2000-row window: failure turn, task lifecycle, unresolved approval, latest singleton
        expect(ids.has(EventId.makeUnsafe("act-failure-err"))).toBe(true);
        expect(ids.has(EventId.makeUnsafe("act-task-start"))).toBe(true);
        expect(ids.has(EventId.makeUnsafe("act-approval-open"))).toBe(true);
        expect(ids.has(EventId.makeUnsafe("act-singleton-tasks"))).toBe(true);
        // Cutoff turn was split at the 2000-row boundary, so its remaining rows are dropped cleanly
        expect(ids.has(EventId.makeUnsafe("act-150"))).toBe(false);
        expect(ids.has(EventId.makeUnsafe("act-2150"))).toBe(true);

        // Query plan guards: special-kind CTEs use (kind, thread_id), outer join uses PK seeks,
        // and latest turns seek idx_projection_turns_thread_requested.
        expect(
          activityPlans.some((line) =>
            line.includes(
              "idx_projection_thread_activities_profile_token_activity (kind=? AND thread_id=?)",
            ),
          ),
        ).toBe(true);
        expect(
          activityPlans.some((line) =>
            line.includes(
              "SEARCH activity USING INDEX sqlite_autoindex_projection_thread_activities_1 (activity_id=?)",
            ),
          ),
        ).toBe(true);
        expect(
          latestTurnPlans.some((line) =>
            line.includes("idx_projection_turns_thread_requested (thread_id=?)"),
          ),
        ).toBe(true);
      } finally {
        await runtime.dispose();
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  describe("providerRuntimeActivityProjection & providerRuntimeProgressCoalescing", () => {
    it("preserves zero-copy safe payloads, cycle handling, key-ranking truncation with Object.prototype keys, and reasoning comments", () => {
      const safeData = { command: "echo hi", nested: { a: [1, true, null, "ok"] } };
      const [safeActivity] = projectProviderRuntimeActivities({
        type: "item.completed",
        eventId: EventId.makeUnsafe("act-safe"),
        provider: "claudeAgent",
        createdAt: CREATED_AT,
        threadId: THREAD_ID,
        turnId: TURN_ID,
        itemId: RuntimeItemId.makeUnsafe("item-safe"),
        payload: { itemType: "command_execution", status: "completed", data: safeData },
      });
      expect((safeActivity!.payload as { data: unknown }).data).toBe(safeData);

      // Deep cycle + bigint + non-finite number + explicit undefined
      const deep: Record<string, unknown> = { l1: { l2: { l3: {} } } };
      ((deep.l1 as Record<string, unknown>).l2 as Record<string, unknown>).l3 = {
        back: deep,
        big: 99n,
        nan: Number.NaN,
        omit: undefined,
        arr: [1, undefined, Number.POSITIVE_INFINITY],
      };
      const [exoticActivity] = projectProviderRuntimeActivities({
        type: "task.started",
        eventId: EventId.makeUnsafe("act-exotic"),
        provider: "claudeAgent",
        createdAt: CREATED_AT,
        threadId: THREAD_ID,
        turnId: TURN_ID,
        payload: {
          taskId: "task-exotic" as never,
          workflowAgentPlans: deep as never,
        },
      });
      expect(() =>
        Schema.decodeUnknownSync(OrchestrationCommand)({
          type: "thread.activity.append",
          commandId: CommandId.makeUnsafe("cmd-exotic"),
          threadId: THREAD_ID,
          activity: exoticActivity,
          createdAt: CREATED_AT,
        }),
      ).not.toThrow();

      // Oversized payload containing Object.prototype property names ("toString", "constructor")
      const wideData: Record<string, unknown> = {
        toString: "safe-value",
        constructor: "safe-ctor",
        command: "git status",
      };
      for (let i = 0; i < 120; i += 1) {
        wideData[`k_${i}`] = "v".repeat(200);
      }
      const [truncatedActivity] = projectProviderRuntimeActivities({
        type: "item.completed",
        eventId: EventId.makeUnsafe("act-wide"),
        provider: "codex",
        createdAt: CREATED_AT,
        threadId: THREAD_ID,
        turnId: TURN_ID,
        itemId: RuntimeItemId.makeUnsafe("item-wide"),
        payload: { itemType: "command_execution", status: "completed", data: wideData },
      });
      const truncatedData = (truncatedActivity!.payload as { data: Record<string, unknown> }).data;
      expect(truncatedData.__qooqiTruncated).toBe(true);
      expect(truncatedData.command).toBe("git status");

      // Shared alias fingerprint parity
      const shared = { x: 1 };
      const fp = providerActivityUpdateFingerprint({
        id: EventId.makeUnsafe("fp-1"),
        createdAt: CREATED_AT,
        tone: "info",
        kind: "tool.updated",
        summary: "Tool",
        turnId: null,
        payload: { a: shared, b: shared },
      });
      expect(fp).toContain("[Circular]");

      // readableReasoningDetail HTML comment fast path & comment stripping
      expect(readableReasoningDetail("plain reasoning")).toBe("plain reasoning");
      expect(readableReasoningDetail("<!-- encrypted -->")).toBeUndefined();
      expect(readableReasoningDetail("<!-- c --> visible")).toBe("<!-- c --> visible");
    });

    it("coalesces repeated progress events and handles scope-collision promotion & boundary resets", () => {
      const makeProgress = (
        id: string,
        overrides: Partial<ProviderRuntimeEvent> = {},
      ): { sequence: number; event: ProviderRuntimeEvent } => ({
        sequence: Number(id.replace(/\D/g, "")) || 1,
        event: {
          type: "tool.progress",
          eventId: EventId.makeUnsafe(id),
          provider: "claudeAgent",
          createdAt: CREATED_AT,
          threadId: THREAD_ID,
          turnId: TURN_ID,
          payload: { toolUseId: "same-tool", toolName: "Bash", elapsedSeconds: 1 },
          ...overrides,
        } as ProviderRuntimeEvent,
      });

      // Same identity ("same-tool") across two turns and two provider instances within one run:
      // verifies sentinel -1 fallback promotion AND subsequent coalescing within each scope!
      const page = [
        makeProgress("p-1", { turnId: TurnId.makeUnsafe("t1") }),
        makeProgress("p-2", { turnId: TurnId.makeUnsafe("t2") }),
        makeProgress("p-3", { turnId: TurnId.makeUnsafe("t1") }),
        makeProgress("p-4", {
          turnId: TurnId.makeUnsafe("t1"),
          providerInstanceId: ProviderInstanceId.makeUnsafe("inst-b"),
        }),
        makeProgress("p-5", { turnId: TurnId.makeUnsafe("t2") }),
        makeProgress("p-6", {
          turnId: TurnId.makeUnsafe("t1"),
          providerInstanceId: ProviderInstanceId.makeUnsafe("inst-b"),
        }),
        // Boundary closes run; fallback map must also clear!
        {
          sequence: 7,
          event: {
            type: "content.delta",
            eventId: EventId.makeUnsafe("boundary"),
            provider: "claudeAgent",
            createdAt: CREATED_AT,
            threadId: THREAD_ID,
            turnId: TurnId.makeUnsafe("t1"),
            payload: { streamKind: "assistant_text", delta: "hi" },
          } as ProviderRuntimeEvent,
        },
        makeProgress("p-8", { turnId: TurnId.makeUnsafe("t1") }),
      ];

      const survivors = coalesceProviderRuntimeProgress(page).map((r) => r.event.eventId);
      expect(survivors).toEqual(["p-3", "p-5", "p-6", "boundary", "p-8"]);

      // Also verify turn.diff.updated scope collision promotion
      const diffEvent = (id: string, provider: "codex" | "claudeAgent") => ({
        sequence: 1,
        event: {
          type: "turn.diff.updated",
          eventId: EventId.makeUnsafe(id),
          provider,
          createdAt: CREATED_AT,
          threadId: THREAD_ID,
          turnId: TURN_ID,
          payload: { unifiedDiff: id },
        } as ProviderRuntimeEvent,
      });
      const diffPage = [
        diffEvent("d-codex-1", "codex"),
        diffEvent("d-claude-1", "claudeAgent"),
        diffEvent("d-codex-2", "codex"),
        diffEvent("d-claude-2", "claudeAgent"),
      ];
      expect(coalesceProviderRuntimeProgress(diffPage).map((r) => r.event.eventId)).toEqual([
        "d-codex-2",
        "d-claude-2",
      ]);
      expect(providerRuntimeProgressKey(diffPage[0]!.event)).toBeDefined();
    });
  });

  describe("commandFingerprint & projector fast paths", () => {
    it("produces bit-for-bit identical SHA-256 fingerprints for thread.activity.append across all variants and rejects invalid inputs", () => {
      const variants: Array<Record<string, unknown>> = [
        {
          type: "thread.activity.append",
          commandId: CommandId.makeUnsafe("cmd-1"),
          threadId: THREAD_ID,
          createdAt: CREATED_AT,
          activity: {
            id: EventId.makeUnsafe("act-1"),
            tone: "tool",
            kind: "tool.completed",
            summary: "Ran tool",
            payload: { z: 1, a: [true, null, "x", { d: -0, b: 2 }] },
            turnId: TURN_ID,
            sequence: 7,
            createdAt: CREATED_AT,
          },
        },
        {
          type: "thread.activity.append",
          commandId: CommandId.makeUnsafe("cmd-2"),
          threadId: THREAD_ID,
          requireUnarchived: true,
          createdAt: CREATED_AT,
          activity: {
            id: EventId.makeUnsafe("act-2"),
            tone: "info",
            kind: "runtime.warning",
            summary: "Warning",
            payload: null,
            turnId: null,
            sequence: 0,
            sequenceSource: "orchestration",
            createdAt: CREATED_AT,
          },
        },
        {
          type: "thread.activity.append",
          commandId: CommandId.makeUnsafe("cmd-3"),
          threadId: THREAD_ID,
          requireUnarchived: false,
          createdAt: CREATED_AT,
          activity: {
            id: EventId.makeUnsafe("act-3"),
            tone: "error",
            kind: "runtime.error",
            summary: "Error",
            payload: "plain string payload",
            turnId: null,
            createdAt: CREATED_AT,
          },
        },
        // Untrimmed strings fall back to Schema.Trim
        {
          type: "thread.activity.append",
          commandId: "  cmd-trimmed  ",
          threadId: "  thread-trimmed  ",
          createdAt: CREATED_AT,
          activity: {
            id: "  act-trimmed  ",
            tone: "approval",
            kind: "  approval.requested  ",
            summary: "  Approve  ",
            payload: { ok: true },
            turnId: "  turn-trimmed  ",
            createdAt: CREATED_AT,
          },
        },
      ];

      for (const cmd of variants) {
        expect(fingerprintOrchestrationCommand(cmd as never).value).toBe(
          referenceActivityAppendFingerprint(cmd),
        );
      }

      // Invalid commands must still throw via Schema decode fallback
      expect(() =>
        fingerprintOrchestrationCommand({
          type: "thread.activity.append",
          commandId: "   ",
          threadId: THREAD_ID,
          createdAt: CREATED_AT,
          activity: {
            id: EventId.makeUnsafe("act-bad"),
            tone: "info",
            kind: "k",
            summary: "s",
            payload: {},
            turnId: null,
            createdAt: CREATED_AT,
          },
        } as never),
      ).toThrow();
    });

    it("preserves projector semantics for streaming deltas, activity cap/ordering, and Schema fallback on malformed or extra-key activities", () => {
      let model = createEmptyReadModel(CREATED_AT);
      model = Effect.runSync(
        projectEvent(model, {
          sequence: 1,
          eventId: EventId.makeUnsafe("ev-create"),
          aggregateKind: "thread",
          aggregateId: THREAD_ID,
          occurredAt: CREATED_AT,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "thread.created",
          payload: {
            threadId: THREAD_ID,
            projectId: ProjectId.makeUnsafe("proj-1"),
            title: "Test",
            modelSelection: { provider: "claudeAgent", model: "claude-sonnet-4-6" },
            runtimeMode: "full-access",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            branch: null,
            worktreePath: null,
            handoff: null,
            createdAt: CREATED_AT,
            updatedAt: CREATED_AT,
          },
        }),
      );

      // Streaming delta fast path across two deltas + new segment + completion
      model = Effect.runSync(
        projectEvent(model, {
          sequence: 2,
          eventId: EventId.makeUnsafe("ev-d1"),
          aggregateKind: "thread",
          aggregateId: THREAD_ID,
          occurredAt: CREATED_AT,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "thread.message-sent",
          payload: {
            threadId: THREAD_ID,
            messageId: MessageId.makeUnsafe("m-1"),
            role: "assistant",
            text: "Hello ",
            turnId: TURN_ID,
            streaming: true,
            source: "native",
            createdAt: CREATED_AT,
            updatedAt: CREATED_AT,
          },
        }),
      );
      model = Effect.runSync(
        projectEvent(model, {
          sequence: 3,
          eventId: EventId.makeUnsafe("ev-d2"),
          aggregateKind: "thread",
          aggregateId: THREAD_ID,
          occurredAt: CREATED_AT,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "thread.message-sent",
          payload: {
            threadId: THREAD_ID,
            messageId: MessageId.makeUnsafe("m-1"),
            role: "assistant",
            text: "world",
            turnId: TURN_ID,
            streaming: true,
            source: "native",
            createdAt: CREATED_AT,
            updatedAt: "2026-10-01T12:00:01.000Z",
          },
        }),
      );
      expect(model.threads[0]!.messages[0]!.text).toBe("Hello world");
      expect(model.threads[0]!.messages[0]!.textSegments).toEqual([
        {
          sequence: 2,
          startedAt: CREATED_AT,
          endedAt: "2026-10-01T12:00:01.000Z",
          text: "Hello world",
        },
      ]);

      // Activity with extra unknown key falls back to Schema decode which strips unknown keys
      model = Effect.runSync(
        projectEvent(model, {
          sequence: 4,
          eventId: EventId.makeUnsafe("ev-act-extra"),
          aggregateKind: "thread",
          aggregateId: THREAD_ID,
          occurredAt: CREATED_AT,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "thread.activity-appended",
          payload: {
            threadId: THREAD_ID,
            activity: {
              id: EventId.makeUnsafe("act-extra"),
              tone: "info",
              kind: "runtime.warning",
              summary: "Warn",
              payload: {},
              turnId: null,
              sequence: 10,
              createdAt: CREATED_AT,
              unknownExtraField: "must-be-stripped",
            } as never,
          },
        }),
      );
      expect(model.threads[0]!.activities[0]).not.toHaveProperty("unknownExtraField");

      // Invalid activity still fails with OrchestrationProjectorDecodeError via fallback
      const badExit = Effect.runSyncExit(
        projectEvent(model, {
          sequence: 5,
          eventId: EventId.makeUnsafe("ev-act-bad"),
          aggregateKind: "thread",
          aggregateId: THREAD_ID,
          occurredAt: CREATED_AT,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "thread.activity-appended",
          payload: {
            threadId: THREAD_ID,
            activity: {
              id: EventId.makeUnsafe("act-bad"),
              tone: "not-a-tone" as never,
              kind: "k",
              summary: "s",
              payload: {},
              turnId: null,
              createdAt: CREATED_AT,
            },
          },
        }),
      );
      expect(badExit._tag).toBe("Failure");
    });
  });
});
