import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationReadModel,
} from "@qooqi/contracts";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Stream } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { PersistenceSqlError } from "../persistence/Errors.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { OrchestrationEventStore } from "../persistence/Services/OrchestrationEventStore.ts";
import {
  DEFAULT_QUICK_CHECK_INTERVAL_MS,
  DEFAULT_WAL_WATERMARK_BYTES,
  resolveSqliteMaintenancePolicy,
  runSqliteMaintenancePass,
} from "../persistence/SqliteMaintenance.ts";
import { withSqliteTransientWriteRetry } from "../persistence/SqliteTransientRetry.ts";
import { decideOrchestrationCommand } from "./decider.ts";
import { createEmptyReadModel, projectEvent } from "./projector.ts";

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function nextInt(rng: () => number, minInclusive: number, maxInclusive: number): number {
  return minInclusive + Math.floor(rng() * (maxInclusive - minInclusive + 1));
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[nextInt(rng, 0, items.length - 1)]!;
}

interface ThreadSimState {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  archived: boolean;
  activeMessageId: MessageId | null;
  turnActive: boolean;
}

const makeInMemoryEventStoreLayer = () =>
  OrchestrationEventStoreLive.pipe(Layer.provideMerge(SqlitePersistenceMemory));

function runSeededScenario(options: {
  readonly seed: number;
  readonly steps: number;
  readonly faultRate: number;
  readonly onMidpoint?: (sql: SqlClient.SqlClient) => Effect.Effect<void, unknown>;
}) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* OrchestrationEventStore;
    const rng = createMulberry32(options.seed);
    const baseEpochMs = Date.UTC(2026, 6, 1, 0, 0, 0) + options.seed * 60_000;
    let tick = 0;
    const nextIso = () => {
      tick += 1;
      return new Date(baseEpochMs + tick * 1_000).toISOString();
    };

    const initialIso = nextIso();
    let liveModel = createEmptyReadModel(initialIso);
    const projects: ProjectId[] = [];
    const threads: ThreadSimState[] = [];
    let commandCounter = 0;
    let injectedBusyFailures = 0;
    let transientRetryCount = 0;

    const nextCmdId = () => {
      commandCounter += 1;
      return CommandId.makeUnsafe(`dst-s${options.seed}-c${commandCounter}`);
    };

    const appendWithFaults = (event: Omit<OrchestrationEvent, "sequence">) => {
      let remainingFaults = rng() < options.faultRate ? nextInt(rng, 1, 2) : 0;
      return withSqliteTransientWriteRetry(
        Effect.suspend(() => {
          if (remainingFaults > 0) {
            remainingFaults -= 1;
            injectedBusyFailures += 1;
            return Effect.fail(
              new PersistenceSqlError({
                operation: "DST.append",
                detail: "SQLITE_BUSY: database is locked (DST injected)",
                cause: Object.assign(new Error("database is locked"), {
                  errcode: 5,
                  code: "SQLITE_BUSY",
                }),
              }),
            );
          }
          return store.append(event);
        }),
        {
          delaysMs: [0, 0, 0],
          onRetry: () => {
            transientRetryCount += 1;
          },
        },
      );
    };

    const applyCommand = (command: OrchestrationCommand) =>
      Effect.gen(function* () {
        const decided = yield* decideOrchestrationCommand({ command, readModel: liveModel });
        const emitted = Array.isArray(decided) ? decided : [decided];
        for (const event of emitted) {
          const persisted = yield* appendWithFaults(event);
          liveModel = yield* projectEvent(liveModel, persisted);
        }
        return emitted.length;
      });

    const projectCount = nextInt(rng, 1, 2);
    for (let index = 0; index < projectCount; index += 1) {
      const projectId = ProjectId.makeUnsafe(`dst-proj-${options.seed}-${index}`);
      yield* applyCommand({
        type: "project.create",
        commandId: nextCmdId(),
        projectId,
        title: `Project ${index}`,
        workspaceRoot: `/tmp/dst-${options.seed}/proj-${index}`,
        defaultModelSelection: null,
        createdAt: nextIso(),
      });
      projects.push(projectId);
    }

    const threadCount = nextInt(rng, 2, 4);
    for (let index = 0; index < threadCount; index += 1) {
      const projectId = pick(rng, projects);
      const threadId = ThreadId.makeUnsafe(`dst-thread-${options.seed}-${index}`);
      yield* applyCommand({
        type: "thread.create",
        commandId: nextCmdId(),
        threadId,
        projectId,
        title: `Thread ${index}`,
        modelSelection: { provider: "codex", model: "gpt-5-codex" },
        interactionMode: "default",
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt: nextIso(),
      });
      threads.push({
        id: threadId,
        projectId,
        archived: false,
        activeMessageId: null,
        turnActive: false,
      });
    }

    const midpointStep = Math.max(1, Math.floor(options.steps / 2));
    let snapshotCutSequence = 0;
    let snapshotCutModel: OrchestrationReadModel | null = null;

    for (let step = 0; step < options.steps; step += 1) {
      if (step === midpointStep) {
        snapshotCutSequence = liveModel.snapshotSequence;
        snapshotCutModel = structuredClone(liveModel);
        if (options.onMidpoint) {
          yield* options.onMidpoint(sql);
        }
      }

      const thread = pick(rng, threads);
      const roll = rng();

      if (thread.archived) {
        yield* applyCommand({
          type: "thread.unarchive",
          commandId: nextCmdId(),
          threadId: thread.id,
        });
        thread.archived = false;
        continue;
      }

      if (roll < 0.22) {
        const messageId = MessageId.makeUnsafe(`dst-user-${options.seed}-${step}`);
        yield* applyCommand({
          type: "thread.turn.start",
          commandId: nextCmdId(),
          threadId: thread.id,
          message: {
            messageId,
            role: "user",
            text: `Prompt step ${step} seed ${options.seed}`,
            attachments: [],
          },
          interactionMode: "default",
          runtimeMode: "full-access",
          createdAt: nextIso(),
        });
        thread.turnActive = true;
        thread.activeMessageId = MessageId.makeUnsafe(`dst-asst-${options.seed}-${step}`);
      } else if (roll < 0.48 && thread.activeMessageId !== null) {
        yield* applyCommand({
          type: "thread.message.assistant.delta",
          commandId: nextCmdId(),
          threadId: thread.id,
          messageId: thread.activeMessageId,
          delta: `chunk-${step} `,
          createdAt: nextIso(),
        });
      } else if (roll < 0.64 && thread.activeMessageId !== null) {
        yield* applyCommand({
          type: "thread.message.assistant.complete",
          commandId: nextCmdId(),
          threadId: thread.id,
          messageId: thread.activeMessageId,
          createdAt: nextIso(),
        });
        thread.activeMessageId = null;
        thread.turnActive = false;
      } else if (roll < 0.8) {
        yield* applyCommand({
          type: "thread.activity.append",
          commandId: nextCmdId(),
          threadId: thread.id,
          activity: {
            id: EventId.makeUnsafe(`dst-act-${options.seed}-${step}`),
            tone: "tool",
            kind: "tool.completed",
            summary: `Tool step ${step}`,
            payload: { step, seed: options.seed },
            turnId: null,
            createdAt: nextIso(),
          },
          createdAt: nextIso(),
        });
      } else if (roll < 0.88 && thread.turnActive) {
        yield* applyCommand({
          type: "thread.turn.interrupt",
          commandId: nextCmdId(),
          threadId: thread.id,
          createdAt: nextIso(),
        });
        thread.turnActive = false;
      } else if (roll < 0.94 && !thread.turnActive) {
        yield* applyCommand({
          type: "thread.archive",
          commandId: nextCmdId(),
          threadId: thread.id,
        });
        thread.archived = true;
      } else {
        yield* applyCommand({
          type: "thread.meta.update",
          commandId: nextCmdId(),
          threadId: thread.id,
          title: `Thread ${thread.id} v${step}`,
        });
      }
    }

    const allEvents = yield* Stream.runCollect(store.readAll()).pipe(
      Effect.map((chunk) => Array.from(chunk)),
    );

    assert.isAbove(allEvents.length, 0);
    assert.equal(allEvents.length, liveModel.snapshotSequence);
    for (let index = 0; index < allEvents.length; index += 1) {
      assert.equal(
        allEvents[index]!.sequence,
        index + 1,
        `seed=${options.seed}: sequence must stay strictly monotonic`,
      );
    }

    // Full fold from empty read model must match live model.
    let fullFold = createEmptyReadModel(initialIso);
    for (const event of allEvents) {
      fullFold = yield* projectEvent(fullFold, event);
    }
    assert.deepStrictEqual(fullFold, liveModel);

    // Snapshot(k) + delta replay[k..N] must deeply equal full fold.
    assert.isNotNull(snapshotCutModel);
    let replayedFromSnapshot = snapshotCutModel!;
    for (const event of allEvents.filter((entry) => entry.sequence > snapshotCutSequence)) {
      replayedFromSnapshot = yield* projectEvent(replayedFromSnapshot, event);
    }
    assert.deepStrictEqual(replayedFromSnapshot, fullFold);

    // SQLite integrity and foreign-key invariants must hold after fault-injected retries.
    const integrity = yield* sql<{ readonly integrity_check: string }>`PRAGMA integrity_check`;
    assert.deepStrictEqual(integrity, [{ integrity_check: "ok" }]);
    const fkViolations = yield* sql<Record<string, unknown>>`PRAGMA foreign_key_check`;
    assert.deepStrictEqual(fkViolations, []);

    return {
      eventCount: allEvents.length,
      injectedBusyFailures,
      transientRetryCount,
    };
  });
}

describe("Orchestration Deterministic Simulation Testing (DST)", () => {
  it.effect(
    "preserves sequence continuity, snapshot+delta replay equivalence, and SQLite integrity across 50 fault-injected seeds",
    () =>
      Effect.gen(function* () {
        const singleSeed = process.env.QOOQI_DST_SEED ? Number(process.env.QOOQI_DST_SEED) : null;
        const seeds =
          singleSeed !== null && Number.isInteger(singleSeed)
            ? [singleSeed]
            : Array.from({ length: 50 }, (_, index) => 1000 + index);

        let totalEvents = 0;
        let totalRetries = 0;

        for (const seed of seeds) {
          const outcome = yield* runSeededScenario({
            seed,
            steps: 24,
            faultRate: 0.2,
          }).pipe(Effect.provide(makeInMemoryEventStoreLayer()));
          totalEvents += outcome.eventCount;
          totalRetries += outcome.transientRetryCount;
          assert.equal(outcome.transientRetryCount, outcome.injectedBusyFailures);
        }

        assert.isAbove(totalEvents, seeds.length * 10);
        assert.isAbove(totalRetries, 0);
      }),
  );

  it.effect(
    "preserves on-disk WAL integrity and replay equivalence across mid-stream SqliteMaintenance passes",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.promise(() =>
          fs.mkdtemp(path.join(os.tmpdir(), "qooqi-orch-dst-disk-")),
        );
        const dbPath = path.join(tempDir, "state.sqlite");

        try {
          let maintenanceRan = false;
          const diskLayer = OrchestrationEventStoreLive.pipe(
            Layer.provideMerge(
              Layer.effectDiscard(
                Effect.gen(function* () {
                  const sql = yield* SqlClient.SqlClient;
                  yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
                  yield* sql`PRAGMA journal_mode = WAL;`;
                  yield* sql`PRAGMA foreign_keys = ON;`;
                  yield* runMigrations();
                }),
              ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath }))),
            ),
          );

          const outcome = yield* runSeededScenario({
            seed: 4242,
            steps: 30,
            faultRate: 0.25,
            onMidpoint: (sql) =>
              Effect.gen(function* () {
                const { report } = yield* runSqliteMaintenancePass(
                  sql,
                  dbPath,
                  { lastOptimizeAtMs: 0, lastQuickCheckAtMs: 0 },
                  {
                    policy: resolveSqliteMaintenancePolicy({}),
                    nowMs: () => DEFAULT_QUICK_CHECK_INTERVAL_MS + 10_000,
                    readWalBytes: async () => DEFAULT_WAL_WATERMARK_BYTES + 4096,
                    readDiskAvailableBytes: async () => 10 * 1024 * 1024 * 1024,
                  },
                );
                assert.isTrue(report.checkpointedWal);
                assert.isTrue(report.ranOptimize);
                assert.isTrue(report.ranQuickCheck);
                assert.equal(report.quickCheckOk, true);
                maintenanceRan = true;
              }),
          }).pipe(Effect.provide(diskLayer));

          assert.isTrue(maintenanceRan);
          assert.isAbove(outcome.eventCount, 20);
        } finally {
          yield* Effect.promise(() => fs.rm(tempDir, { recursive: true, force: true }));
        }
      }),
  );
});
