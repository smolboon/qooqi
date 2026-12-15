import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  MessageId,
  ProjectId,
  ProviderItemId,
  RuntimeItemId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
  type ProviderRuntimeEvent,
} from "@qooqi/contracts";
import { Effect, Layer, ManagedRuntime } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { expect, it } from "vitest";

import { ServerConfig } from "./config.ts";
import { makeSqlitePersistenceLive } from "./persistence/Layers/Sqlite.ts";
import { ServerSettingsService } from "./serverSettings.ts";
import {
  compatibleAssistantText,
  isBatchableAssistantText,
} from "./provider/providerRuntimeTextBatch.ts";
import {
  projectProviderRuntimeActivities,
  providerActivityUpdateFingerprint,
} from "./orchestration/providerRuntimeActivityProjection.ts";
import {
  coalesceProviderRuntimeProgress,
  providerRuntimeProgressKey,
} from "./orchestration/providerRuntimeProgressCoalescing.ts";
import { fingerprintOrchestrationCommand } from "./orchestration/commandFingerprint.ts";
import { createEmptyReadModel, projectEvent } from "./orchestration/projector.ts";
import { ProjectionSnapshotQuery } from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import { OrchestrationProjectionSnapshotQueryLive as SnapshotBase } from "./orchestration/Layers/ProjectionSnapshotQuery.ts";

function benchSync(name: string, iterations: number, fn: () => void): number {
  const warmup = Math.min(200, Math.max(5, Math.floor(iterations / 10)));
  for (let i = 0; i < warmup; i += 1) fn();
  const t0 = performance.now();
  for (let i = 0; i < iterations; i += 1) fn();
  const ms = performance.now() - t0;
  console.log(
    `[BENCH] ${name.padEnd(54)} ${ms.toFixed(2).padStart(9)} ms  (${((ms / iterations) * 1000).toFixed(2).padStart(8)} us/op, ${Math.round(
      (iterations / ms) * 1000,
    )
      .toLocaleString()
      .padStart(11)} ops/s)`,
  );
  return ms;
}

async function benchAsync(
  name: string,
  samples: number,
  fn: () => Promise<unknown>,
): Promise<number> {
  await fn();
  const times: number[] = [];
  for (let i = 0; i < samples; i += 1) {
    const t0 = performance.now();
    await fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const med = times[Math.floor(times.length / 2)]!;
  console.log(
    `[SQL  ] ${name.padEnd(54)} median=${med.toFixed(2).padStart(7)} ms  min=${times[0]!.toFixed(2).padStart(7)} ms  max=${times.at(-1)!.toFixed(2).padStart(7)} ms`,
  );
  return med;
}

it.skipIf(!process.env.QOOQI_HOTPATH_BENCHMARK)(
  "measures hot-path CPU, allocation, and SQLite query latency",
  async () => {
    // 1. providerRuntimeTextBatch
    {
      const first: Extract<ProviderRuntimeEvent, { readonly type: "content.delta" }> = {
        type: "content.delta",
        eventId: EventId.makeUnsafe("evt-1"),
        provider: "claudeAgent",
        threadId: ThreadId.makeUnsafe("thread-1"),
        createdAt: "2026-10-01T12:00:00.000Z",
        turnId: TurnId.makeUnsafe("turn-1"),
        itemId: RuntimeItemId.makeUnsafe("item-1"),
        lifecycleGeneration: "gen-1",
        providerRefs: {
          providerThreadId: "p-thread-1",
          providerTurnId: "p-turn-1",
          providerItemId: ProviderItemId.makeUnsafe("p-item-1"),
        },
        raw: {
          source: "claude.sdk.message",
          method: "text_delta",
          payload: {},
        },
        payload: {
          streamKind: "assistant_text",
          delta: "Hello ",
          contentIndex: 0,
        },
      };
      const next: Extract<ProviderRuntimeEvent, { readonly type: "content.delta" }> = {
        ...first,
        eventId: EventId.makeUnsafe("evt-2"),
        createdAt: "2026-10-01T12:00:00.005Z",
        providerRefs: { ...first.providerRefs! },
        raw: { ...first.raw!, payload: {} },
        payload: { ...first.payload, delta: "world!" },
      };
      let acc = 0;
      benchSync("textBatch: isBatchableAssistantText", 200_000, () => {
        if (isBatchableAssistantText(next)) acc += 1;
      });
      benchSync("textBatch: compatibleAssistantText (match)", 200_000, () => {
        if (compatibleAssistantText(first, next)) acc += 1;
      });
      expect(acc).toBeGreaterThan(0);
    }

    // 2. providerRuntimeActivityProjection + coalescing
    {
      const smallToolEvent: ProviderRuntimeEvent = {
        type: "item.completed",
        eventId: EventId.makeUnsafe("evt-tool-1"),
        provider: "codex",
        threadId: ThreadId.makeUnsafe("thread-1"),
        createdAt: "2026-10-01T12:00:00.000Z",
        turnId: TurnId.makeUnsafe("turn-1"),
        itemId: RuntimeItemId.makeUnsafe("item-1"),
        payload: {
          itemType: "command_execution",
          status: "completed",
          title: "Run tests",
          detail: "vitest run",
          data: {
            item: {
              type: "command_execution",
              command: "bun run test",
              exitCode: 0,
              stdout: "All 42 tests passed.\n".repeat(20),
              stderr: "",
              files: ["a.ts", "b.ts", "c.ts"],
            },
          },
        },
      };
      const wideObject: Record<string, unknown> = {};
      for (let i = 0; i < 150; i += 1) {
        wideObject[`extraKey_${i}`] = `value_${i}_${"x".repeat(150)}`;
      }
      wideObject.command = "git status";
      wideObject.stdout = "line\n".repeat(4000);
      const hugeToolEvent: ProviderRuntimeEvent = {
        ...smallToolEvent,
        eventId: EventId.makeUnsafe("evt-tool-huge"),
        payload: {
          ...smallToolEvent.payload,
          data: wideObject,
        },
      };
      let activitySample: ReturnType<typeof projectProviderRuntimeActivities>[0] | undefined;
      benchSync("activityProj: small item.completed", 20_000, () => {
        activitySample = projectProviderRuntimeActivities(smallToolEvent, 42)[0];
      });
      benchSync("activityProj: huge (>16KB, 150 keys) item.completed", 500, () => {
        projectProviderRuntimeActivities(hugeToolEvent, 43);
      });
      benchSync("activityProj: providerActivityUpdateFingerprint", 20_000, () => {
        providerActivityUpdateFingerprint(activitySample!);
      });

      const page = Array.from({ length: 128 }, (_, i) => ({
        sequence: i + 1,
        event: {
          type: "tool.progress" as const,
          eventId: EventId.makeUnsafe(`ev-${i}`),
          provider: "claudeAgent" as const,
          createdAt: "2026-10-01T12:00:00.000Z",
          threadId: ThreadId.makeUnsafe(`thread-${i % 4}`),
          turnId: TurnId.makeUnsafe("turn-1"),
          payload: { toolUseId: `tool-${i % 8}`, toolName: "Bash", elapsedSeconds: i },
        } satisfies ProviderRuntimeEvent,
      }));
      benchSync("progressCoalescing: coalesce 128-event page", 10_000, () => {
        coalesceProviderRuntimeProgress(page);
      });
      benchSync("progressCoalescing: providerRuntimeProgressKey", 100_000, () => {
        providerRuntimeProgressKey(page[0]!.event);
      });
    }

    // 3. commandFingerprint
    {
      const deltaCmd: OrchestrationCommand = {
        type: "thread.message.assistant.delta",
        commandId: CommandId.makeUnsafe("cmd-1"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        messageId: MessageId.makeUnsafe("msg-1"),
        delta: "hello world token",
        turnId: TurnId.makeUnsafe("turn-1"),
        createdAt: "2026-10-01T12:00:00.000Z",
      };
      const activityCmd: OrchestrationCommand = {
        type: "thread.activity.append",
        commandId: CommandId.makeUnsafe("cmd-2"),
        threadId: ThreadId.makeUnsafe("thread-1"),
        activity: {
          id: EventId.makeUnsafe("act-1"),
          tone: "tool",
          kind: "tool.completed",
          summary: "Ran command",
          payload: {
            itemType: "command_execution",
            status: "completed",
            detail: "ls -la",
            data: { item: { type: "command_execution", aggregated_output: "x".repeat(2000) } },
          },
          turnId: TurnId.makeUnsafe("turn-1"),
          sequence: 123,
          createdAt: "2026-10-01T12:00:00.000Z",
        },
        createdAt: "2026-10-01T12:00:00.000Z",
      };
      benchSync("cmdFingerprint: assistant.delta (fast path)", 20_000, () => {
        fingerprintOrchestrationCommand(deltaCmd);
      });
      benchSync("cmdFingerprint: thread.activity.append", 5_000, () => {
        fingerprintOrchestrationCommand(activityCmd);
      });
    }

    // 4. projector.ts hot loops
    {
      let model = createEmptyReadModel("2026-10-01T12:00:00.000Z");
      model = Effect.runSync(
        projectEvent(model, {
          sequence: 1,
          eventId: EventId.makeUnsafe("e-proj"),
          aggregateKind: "project",
          aggregateId: ProjectId.makeUnsafe("p-1"),
          occurredAt: "2026-10-01T12:00:00.000Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId: ProjectId.makeUnsafe("p-1"),
            kind: "project",
            title: "P1",
            workspaceRoot: "/tmp/p1",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-10-01T12:00:00.000Z",
            updatedAt: "2026-10-01T12:00:00.000Z",
          },
        }),
      );
      for (let i = 0; i < 100; i += 1) {
        model = Effect.runSync(
          projectEvent(model, {
            sequence: i + 2,
            eventId: EventId.makeUnsafe(`e-t-${i}`),
            aggregateKind: "thread",
            aggregateId: ThreadId.makeUnsafe(`thread-${i}`),
            occurredAt: "2026-10-01T12:00:00.000Z",
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "thread.created",
            payload: {
              threadId: ThreadId.makeUnsafe(`thread-${i}`),
              projectId: ProjectId.makeUnsafe("p-1"),
              title: `Thread ${i}`,
              modelSelection: { provider: "codex", model: "gpt-5-codex" },
              runtimeMode: "approval-required",
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              branch: null,
              worktreePath: null,
              handoff: null,
              createdAt: "2026-10-01T12:00:00.000Z",
              updatedAt: "2026-10-01T12:00:00.000Z",
            },
          }),
        );
      }
      const targetThread = ThreadId.makeUnsafe("thread-99");
      let seq = 200;
      for (let i = 0; i < 200; i += 1) {
        model = Effect.runSync(
          projectEvent(model, {
            sequence: seq++,
            eventId: EventId.makeUnsafe(`e-m-${i}`),
            aggregateKind: "thread",
            aggregateId: targetThread,
            occurredAt: "2026-10-01T12:00:00.000Z",
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "thread.message-sent",
            payload: {
              threadId: targetThread,
              messageId: MessageId.makeUnsafe(`msg-${i}`),
              role: "assistant",
              text: "hello",
              turnId: TurnId.makeUnsafe("turn-1"),
              streaming: false,
              source: "native",
              createdAt: "2026-10-01T12:00:00.000Z",
              updatedAt: "2026-10-01T12:00:00.000Z",
            },
          }),
        );
      }
      for (let i = 0; i < 500; i += 1) {
        model = Effect.runSync(
          projectEvent(model, {
            sequence: seq++,
            eventId: EventId.makeUnsafe(`e-a-${i}`),
            aggregateKind: "thread",
            aggregateId: targetThread,
            occurredAt: "2026-10-01T12:00:00.000Z",
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "thread.activity-appended",
            payload: {
              threadId: targetThread,
              activity: {
                id: EventId.makeUnsafe(`act-${i}`),
                tone: "tool",
                kind: "tool.completed",
                summary: "Ran tool",
                payload: { itemType: "command_execution" },
                turnId: TurnId.makeUnsafe("turn-1"),
                sequence: i + 1,
                createdAt: "2026-10-01T12:00:00.000Z",
              },
            },
          }),
        );
      }

      let curModel = model;
      let dSeq = 10_000;
      benchSync("projector: thread.message-sent streaming delta", 20_000, () => {
        curModel = Effect.runSync(
          projectEvent(curModel, {
            sequence: dSeq++,
            eventId: EventId.makeUnsafe(`ed-${dSeq}`),
            aggregateKind: "thread",
            aggregateId: targetThread,
            occurredAt: "2026-10-01T12:00:01.000Z",
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "thread.message-sent",
            payload: {
              threadId: targetThread,
              messageId: MessageId.makeUnsafe("msg-stream"),
              role: "assistant",
              text: "tok ",
              turnId: TurnId.makeUnsafe("turn-2"),
              streaming: true,
              source: "native",
              createdAt: "2026-10-01T12:00:01.000Z",
              updatedAt: "2026-10-01T12:00:01.000Z",
            },
          }),
        );
      });

      curModel = model;
      let aSeq = 50_000;
      benchSync("projector: thread.activity-appended (500 existing)", 5_000, () => {
        curModel = Effect.runSync(
          projectEvent(curModel, {
            sequence: aSeq++,
            eventId: EventId.makeUnsafe(`ea-${aSeq}`),
            aggregateKind: "thread",
            aggregateId: targetThread,
            occurredAt: "2026-10-01T12:00:02.000Z",
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "thread.activity-appended",
            payload: {
              threadId: targetThread,
              activity: {
                id: EventId.makeUnsafe(`act-new-${aSeq}`),
                tone: "tool",
                kind: "tool.completed",
                summary: "Ran tool",
                payload: { itemType: "command_execution", detail: "ls" },
                turnId: TurnId.makeUnsafe("turn-2"),
                sequence: aSeq,
                createdAt: "2026-10-01T12:00:02.000Z",
              },
            },
          }),
        );
      });
    }

    // 5. SQLite ProjectionSnapshotQuery realistic benchmark
    const dir = await mkdtemp(join(tmpdir(), "qooqi-prof-sql-"));
    const dbPath = join(dir, "state.sqlite");
    const SnapshotLive = SnapshotBase.pipe(Layer.provide(ServerSettingsService.layerTest()));
    const runtime = ManagedRuntime.make(
      SnapshotLive.pipe(
        Layer.provideMerge(makeSqlitePersistenceLive(dbPath)),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), dir)),
        Layer.provideMerge(NodeServices.layer),
      ),
    );
    try {
      const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
      const query = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
      const now = "2026-10-15T12:00:00.000Z";

      await runtime.runPromise(
        sql.withTransaction(
          Effect.gen(function* () {
            for (let p = 0; p < 5; p += 1) {
              yield* sql`INSERT INTO projection_projects
                (project_id, title, workspace_root, scripts_json, created_at, updated_at)
                VALUES (${`proj-${p}`}, ${`Project ${p}`}, ${`/tmp/proj-${p}`}, '[]', ${now}, ${now})`;
            }
            for (let t = 0; t < 100; t += 1) {
              const tid = `thread-${String(t).padStart(3, "0")}`;
              yield* sql`INSERT INTO projection_threads
                (thread_id, project_id, title, model_selection_json, latest_turn_id, created_at, updated_at)
                VALUES (${tid}, ${`proj-${t % 5}`}, ${`Thread ${t}`}, '{"provider":"codex","model":"gpt-5-codex"}', ${`turn-${t}-4`}, ${now}, ${now})`;
              yield* sql`INSERT INTO projection_thread_sessions
                (thread_id, status, provider_name, runtime_mode, updated_at)
                VALUES (${tid}, 'idle', 'codex', 'approval-required', ${now})`;
              for (let turn = 0; turn < 5; turn += 1) {
                yield* sql`INSERT INTO projection_turns
                  (thread_id, turn_id, state, requested_at, started_at, completed_at, checkpoint_turn_count, checkpoint_ref, checkpoint_status, checkpoint_files_json)
                  VALUES (${tid}, ${`turn-${t}-${turn}`}, 'completed', ${now}, ${now}, ${now}, ${turn + 1}, ${`ref-${t}-${turn}`}, 'ready', '[{"path":"src/a.ts","kind":"modified","additions":10,"deletions":2}]')`;
              }
              const msgCount = t === 0 ? 150 : 20;
              const msgRows = Array.from({ length: msgCount }, (_, m) => ({
                id: `msg-${t}-${String(m).padStart(4, "0")}`,
                turnId: `turn-${t}-${m % 5}`,
                role: m % 2 === 0 ? "user" : "assistant",
                text: "Hello world response text. ".repeat(30),
                seq: m + 1,
              }));
              yield* sql`INSERT INTO projection_thread_messages
                (message_id, thread_id, turn_id, role, text, attachments_json, skills_json, mentions_json, is_streaming, source, sequence, created_at, updated_at)
                SELECT json_extract(value, '$.id'), ${tid}, json_extract(value, '$.turnId'),
                  json_extract(value, '$.role'), json_extract(value, '$.text'),
                  '[]', '[]', '[]', 0, 'native', json_extract(value, '$.seq'), ${now}, ${now}
                FROM json_each(${JSON.stringify(msgRows)})`;

              const actCount = t === 0 ? 5000 : 40;
              const actPayload = JSON.stringify({
                itemType: "command_execution",
                status: "completed",
                detail: "vitest run",
                data: { item: { type: "command_execution", aggregated_output: "x".repeat(1000) } },
              });
              const actRows = Array.from({ length: actCount }, (_, a) => ({
                id: `act-${t}-${String(a).padStart(5, "0")}`,
                turnId: `turn-${t}-${Math.floor(a / 200) % 5}`,
                tone: a % 50 < 2 ? "approval" : "tool",
                kind:
                  a % 50 === 0
                    ? "approval.requested"
                    : a % 50 === 1
                      ? "approval.resolved"
                      : a % 2 === 0
                        ? "tool.started"
                        : "tool.completed",
                summary: "Ran command",
                payload:
                  a % 50 < 2
                    ? JSON.stringify({
                        requestId: `req-${t}-${Math.floor(a / 50)}`,
                        requestKind: "command",
                      })
                    : actPayload,
                seq: a + 1,
              }));
              yield* sql`INSERT INTO projection_thread_activities
                (activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at)
                SELECT json_extract(value, '$.id'), ${tid}, json_extract(value, '$.turnId'),
                  json_extract(value, '$.tone'), json_extract(value, '$.kind'),
                  json_extract(value, '$.summary'), json_extract(value, '$.payload'),
                  json_extract(value, '$.seq'), ${now}
                FROM json_each(${JSON.stringify(actRows)})`;
            }
            yield* sql`INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
              VALUES ('projection.hot', 10000, ${now}), ('projection.thread-shell-summaries', 10000, ${now})`;
          }),
        ),
      );

      const heavyThread = ThreadId.makeUnsafe("thread-000");
      await benchAsync("getThreadDetailById (5000 acts, 150 msgs)", 7, () =>
        runtime.runPromise(query.getThreadDetailById(heavyThread)),
      );
      await benchAsync("getThreadDetailSnapshotById (5000 acts, 150 msgs)", 7, () =>
        runtime.runPromise(query.getThreadDetailSnapshotById(heavyThread)),
      );
      await benchAsync("getThreadDetailWithoutActivitiesById (150 msgs)", 7, () =>
        runtime.runPromise(query.getThreadDetailWithoutActivitiesById(heavyThread)),
      );
      await benchAsync("getShellSnapshot (100 threads, uncached, w/preview)", 7, async () => {
        await runtime.runPromise(query.invalidateShellSnapshotMemo!());
        await runtime.runPromise(query.getShellSnapshot({ includeLatestReplyPreview: true }));
      });
      await benchAsync("getCommandReadModel (100 threads)", 7, () =>
        runtime.runPromise(query.getCommandReadModel()),
      );
      await benchAsync("getSnapshot (100 threads, ~2150 msgs, ~9k acts)", 5, () =>
        runtime.runPromise(query.getSnapshot()),
      );

      const detail = await runtime.runPromise(query.getThreadDetailById(heavyThread));
      expect(detail._tag).toBe("Some");
    } finally {
      await runtime.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  },
  120_000,
);
