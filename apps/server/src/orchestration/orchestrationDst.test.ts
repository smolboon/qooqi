import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as zlib from "node:zlib";

import {
  CommandId,
  EventId,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationReadModel,
} from "@qooqi/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Layer, Option, Stream } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { PersistenceSqlError } from "../persistence/Errors.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import {
  makeSqlitePersistenceLive,
  SqlitePersistenceMemory,
} from "../persistence/Layers/Sqlite.ts";
import {
  FAILED_MIGRATION_BUNDLE_RETENTION,
  MIGRATION_BACKUP_RETENTION,
  TRACKER_REPAIR_SNAPSHOT_RETENTION,
  compressSettledMigrationBackups,
  createMigrationBackup,
  inspectCompletedMigrationBackupForSchemaTooNew,
  inspectSqliteMigrationBackup,
  migrationBackupDirectory,
  migrationBackupProvenancePath,
  migrationRecoveryMarkerPath,
  pruneMigrationBackups,
  restoreMarkedMigrationBackup,
} from "../persistence/MigrationBackup.ts";
import { LATEST_MIGRATION_ID, runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { OrchestrationCommandReceiptRepository } from "../persistence/Services/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStore } from "../persistence/Services/OrchestrationEventStore.ts";
import {
  REQUIRED_COMPACTION_PROJECTORS,
  REQUIRED_GLOBAL_COMPACTION_CONSUMERS,
} from "../persistence/SqliteCompaction.ts";
import {
  DEFAULT_EVENT_COMPACTION_INTERVAL_MS,
  DEFAULT_QUICK_CHECK_INTERVAL_MS,
  DEFAULT_WAL_WATERMARK_BYTES,
  type SqliteMaintenanceState,
  resolveSqliteMaintenancePolicy,
  runSqliteMaintenancePass,
  runSqliteShutdownMaintenance,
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
      initialIso,
      liveModel,
    };
  });
}

function dstDeterministicUuidV4(slot: number): string {
  return `00000000-0000-4000-8000-${Math.trunc(slot).toString(16).padStart(12, "0")}`;
}

function dstCompactTimestamp(epochMs: number): string {
  return new Date(epochMs).toISOString().replaceAll(/[-:.]/gu, "");
}

function corruptSqliteBtreePayload(validBytes: Buffer): Buffer {
  assert.isAtLeast(validBytes.byteLength, 100);
  const rawPageSize = validBytes.readUInt16BE(16);
  const pageSize = rawPageSize === 1 ? 65_536 : rawPageSize;
  assert.isAbove(pageSize, 0);
  assert.isAtLeast(validBytes.byteLength, pageSize * 3);
  assert.equal(validBytes.byteLength % pageSize, 0);
  const pageCount = validBytes.byteLength / pageSize;
  const corrupted = Buffer.from(validBytes);
  let targetPageOffset = (pageCount - 1) * pageSize;
  for (let pageIndex = pageCount - 1; pageIndex >= 2; pageIndex -= 1) {
    const offset = pageIndex * pageSize;
    const pageType = corrupted[offset];
    const cellCount = corrupted.readUInt16BE(offset + 3);
    if ((pageType === 0x0a || pageType === 0x0d) && cellCount >= 5) {
      targetPageOffset = offset;
      break;
    }
  }
  corrupted.fill(0xff, targetPageOffset + 16, targetPageOffset + 128);
  return corrupted;
}

async function verifyBackupSnapshotIntegrity(
  backupPath: string,
  scratchDir: string,
  expectedEventCount: number,
): Promise<void> {
  const isGzip = backupPath.endsWith(".gz");
  const scratchPath = isGzip
    ? path.join(scratchDir, `.verify-${path.basename(backupPath, ".gz")}`)
    : backupPath;
  if (isGzip) {
    const compressedBytes = await fs.readFile(backupPath);
    await fs.writeFile(scratchPath, zlib.gunzipSync(compressedBytes), { mode: 0o600 });
  }
  try {
    const inspection = await inspectSqliteMigrationBackup(scratchPath);
    assert.equal(inspection.lineage, "canonical");
    assert.equal(inspection.migrationId, LATEST_MIGRATION_ID);

    const db = new DatabaseSync(scratchPath, { readOnly: true });
    try {
      const integrity = db.prepare("PRAGMA integrity_check").all() as Array<{
        readonly integrity_check: string;
      }>;
      assert.deepStrictEqual(integrity, [{ integrity_check: "ok" }]);
      const row = db.prepare("SELECT COUNT(*) AS count FROM orchestration_events").get() as
        | { readonly count: number }
        | undefined;
      assert.equal(row?.count, expectedEventCount);
    } finally {
      db.close();
    }
  } finally {
    if (isGzip) {
      await fs.rm(scratchPath, { force: true });
    }
  }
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

  it.effect(
    "preserves receipt idempotency, protected artifacts, and replay equivalence across live online compaction inside SqliteMaintenance",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.promise(() =>
          fs.mkdtemp(path.join(os.tmpdir(), "qooqi-orch-dst-compact-")),
        );
        const dbPath = path.join(tempDir, "state.sqlite");

        try {
          const sqliteBase = Layer.effectDiscard(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
              yield* sql`PRAGMA journal_mode = WAL;`;
              yield* sql`PRAGMA foreign_keys = ON;`;
              yield* runMigrations();
            }),
          ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath })));

          const fullLayer = Layer.mergeAll(
            OrchestrationEventStoreLive,
            OrchestrationCommandReceiptRepositoryLive,
          ).pipe(Layer.provideMerge(sqliteBase));

          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const store = yield* OrchestrationEventStore;
            const receipts = yield* OrchestrationCommandReceiptRepository;

            const oldTime = "2026-01-10T00:00:00.000Z";
            const postCompactionTime = "2026-06-15T12:00:00.000Z";
            const maintenanceNowMs = Date.parse("2026-06-15T00:00:00.000Z");

            let model = createEmptyReadModel(oldTime);
            const projectId = ProjectId.makeUnsafe("dst-compact-proj");
            const threadId = ThreadId.makeUnsafe("dst-compact-thread");

            const dispatchWithReceipt = (command: OrchestrationCommand) =>
              Effect.gen(function* () {
                const decided = yield* decideOrchestrationCommand({ command, readModel: model });
                const emitted = Array.isArray(decided) ? decided : [decided];
                let lastSeq = model.snapshotSequence;
                for (const ev of emitted) {
                  const persisted = yield* store.append(ev);
                  model = yield* projectEvent(model, persisted);
                  lastSeq = persisted.sequence;
                }
                const firstInsert = yield* receipts.insert({
                  commandId: command.commandId,
                  aggregateKind: emitted[0]!.aggregateKind,
                  aggregateId: emitted[0]!.aggregateId,
                  acceptedAt: oldTime,
                  resultSequence: NonNegativeInt.makeUnsafe(lastSeq),
                  status: "accepted",
                  error: null,
                  fingerprintVersion: PositiveInt.makeUnsafe(1),
                  commandFingerprint: "a".repeat(64),
                });
                assert.isTrue(firstInsert);
                // Replaying the same commandId must be rejected idempotently and return the original receipt.
                const duplicateInsert = yield* receipts.insert({
                  commandId: command.commandId,
                  aggregateKind: emitted[0]!.aggregateKind,
                  aggregateId: emitted[0]!.aggregateId,
                  acceptedAt: oldTime,
                  resultSequence: NonNegativeInt.makeUnsafe(lastSeq),
                  status: "accepted",
                  error: null,
                  fingerprintVersion: PositiveInt.makeUnsafe(1),
                  commandFingerprint: "a".repeat(64),
                });
                assert.isFalse(duplicateInsert);
                const lookedUp = yield* receipts.getByCommandId({ commandId: command.commandId });
                assert.isTrue(Option.isSome(lookedUp));
                assert.equal(Option.getOrThrow(lookedUp).resultSequence, lastSeq);
              });

            yield* dispatchWithReceipt({
              type: "project.create",
              commandId: CommandId.makeUnsafe("dst-c-proj"),
              projectId,
              title: "Compaction Project",
              workspaceRoot: "/tmp/dst-compact",
              defaultModelSelection: null,
              createdAt: oldTime,
            });
            yield* dispatchWithReceipt({
              type: "thread.create",
              commandId: CommandId.makeUnsafe("dst-c-thread"),
              threadId,
              projectId,
              title: "Compaction Thread",
              modelSelection: { provider: "codex", model: "gpt-5-codex" },
              interactionMode: "default",
              runtimeMode: "full-access",
              branch: null,
              worktreePath: null,
              createdAt: oldTime,
            });

            // Append 6 bulky diagnostic tool outputs (compactable) + 2 protected bulky artifacts.
            for (let index = 0; index < 6; index += 1) {
              yield* dispatchWithReceipt({
                type: "thread.activity.append",
                commandId: CommandId.makeUnsafe(`dst-c-bulky-${index}`),
                threadId,
                activity: {
                  id: EventId.makeUnsafe(`dst-c-act-bulky-${index}`),
                  tone: "tool",
                  kind: "tool.completed",
                  summary: `Shell diagnostic ${index}`,
                  payload: {
                    itemType: "command_execution",
                    toolName: "shell",
                    stdout: "z".repeat(8_000),
                  },
                  turnId: null,
                  createdAt: oldTime,
                },
                createdAt: oldTime,
              });
            }

            yield* dispatchWithReceipt({
              type: "thread.activity.append",
              commandId: CommandId.makeUnsafe("dst-c-file-change"),
              threadId,
              activity: {
                id: EventId.makeUnsafe("dst-c-act-file-change"),
                tone: "tool",
                kind: "tool.completed",
                summary: "Edited files",
                payload: {
                  itemType: "file_change",
                  changedFiles: ["src/main.ts"],
                  diff: "d".repeat(8_000),
                },
                turnId: null,
                createdAt: oldTime,
              },
              createdAt: oldTime,
            });

            yield* dispatchWithReceipt({
              type: "thread.activity.append",
              commandId: CommandId.makeUnsafe("dst-c-turn-completed"),
              threadId,
              activity: {
                id: EventId.makeUnsafe("dst-c-act-turn-completed"),
                tone: "info",
                kind: "turn.completed",
                summary: "Turn completed",
                payload: {
                  usage: { inputTokens: 500, outputTokens: 250 },
                  detail: "u".repeat(8_000),
                },
                turnId: null,
                createdAt: oldTime,
              },
              createdAt: oldTime,
            });

            // Advance all required projector and global consumer cursors so compaction opens safely.
            const highWaterBefore = yield* store.getHighWaterSequence();
            for (const projector of REQUIRED_COMPACTION_PROJECTORS) {
              yield* sql`
                INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
                VALUES (${projector}, ${highWaterBefore}, ${oldTime})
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
                VALUES (${consumer}, ${highWaterBefore}, ${oldTime}, ${oldTime})
                ON CONFLICT (consumer_name) DO UPDATE SET
                  last_acked_sequence = excluded.last_acked_sequence,
                  updated_at = excluded.updated_at
              `;
            }

            const { report } = yield* runSqliteMaintenancePass(
              sql,
              dbPath,
              {
                lastOptimizeAtMs: 0,
                lastQuickCheckAtMs: 0,
                lastEventCompactionAtMs:
                  maintenanceNowMs - DEFAULT_EVENT_COMPACTION_INTERVAL_MS - 1,
              },
              {
                policy: resolveSqliteMaintenancePolicy({}),
                nowMs: () => maintenanceNowMs,
                readWalBytes: async () => 0,
                readDiskAvailableBytes: async () => 20 * 1024 * 1024 * 1024,
                eventCompactionRetainRecentOverride: 0,
              },
            );

            assert.isTrue(report.ranEventCompaction);
            assert.equal(report.compactedEventRows, 6);
            assert.isAbove(report.compactedEventBytes, 45_000);
            assert.isTrue(report.checkpointedWal);
            assert.equal(report.quickCheckOk, true);

            // Continue writing fresh post-compaction commands and verify full replay from compacted journal.
            yield* dispatchWithReceipt({
              type: "thread.meta.update",
              commandId: CommandId.makeUnsafe("dst-c-post-rename"),
              threadId,
              title: "Post-compaction title",
            });

            const replayedEvents = yield* Stream.runCollect(store.readAll()).pipe(
              Effect.map((chunk) => Array.from(chunk)),
            );
            assert.equal(replayedEvents.length, highWaterBefore + 1);
            for (let index = 0; index < replayedEvents.length; index += 1) {
              assert.equal(replayedEvents[index]!.sequence, index + 1);
            }

            let replayedModel = createEmptyReadModel(postCompactionTime);
            for (const event of replayedEvents) {
              replayedModel = yield* projectEvent(replayedModel, event);
            }
            const replayedThread = replayedModel.threads.find((t) => t.id === threadId)!;
            assert.equal(replayedThread.title, "Post-compaction title");

            // Protected Studio file_change and turn.completed payloads stayed 100% intact.
            const fileChangeActivity = replayedThread.activities.find(
              (a) => a.id === EventId.makeUnsafe("dst-c-act-file-change"),
            )!;
            assert.deepStrictEqual(
              (fileChangeActivity.payload as { changedFiles: string[] }).changedFiles,
              ["src/main.ts"],
            );
            const turnCompletedActivity = replayedThread.activities.find(
              (a) => a.id === EventId.makeUnsafe("dst-c-act-turn-completed"),
            )!;
            assert.deepStrictEqual(
              (
                turnCompletedActivity.payload as {
                  usage: { inputTokens: number; outputTokens: number };
                }
              ).usage,
              { inputTokens: 500, outputTokens: 250 },
            );

            // Compacted diagnostic activities carry valid tombstones.
            const compactedDiag = replayedThread.activities.find(
              (a) => a.id === EventId.makeUnsafe("dst-c-act-bulky-0"),
            )!;
            assert.equal((compactedDiag.payload as { _compacted?: boolean })._compacted, true);

            const integrity = yield* sql<{
              readonly integrity_check: string;
            }>`PRAGMA integrity_check`;
            assert.deepStrictEqual(integrity, [{ integrity_check: "ok" }]);
            const fkViolations = yield* sql<Record<string, unknown>>`PRAGMA foreign_key_check`;
            assert.deepStrictEqual(fkViolations, []);
          }).pipe(Effect.provide(fullLayer));
        } finally {
          yield* Effect.promise(() => fs.rm(tempDir, { recursive: true, force: true }));
        }
      }),
  );

  it.effect(
    "preserves monotonic sequences and SQLite WAL integrity under 4-fiber concurrent writes with live maintenance and shutdown optimize",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.promise(() =>
          fs.mkdtemp(path.join(os.tmpdir(), "qooqi-orch-dst-concurrent-")),
        );
        const dbPath = path.join(tempDir, "state.sqlite");

        try {
          const diskLayer = OrchestrationEventStoreLive.pipe(
            Layer.provideMerge(
              Layer.effectDiscard(
                Effect.gen(function* () {
                  const sql = yield* SqlClient.SqlClient;
                  yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
                  yield* sql`PRAGMA journal_mode = WAL;`;
                  yield* sql`PRAGMA busy_timeout = 5000;`;
                  yield* sql`PRAGMA foreign_keys = ON;`;
                  yield* runMigrations();
                }),
              ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath }))),
            ),
          );

          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const store = yield* OrchestrationEventStore;
            const baseIso = "2026-07-01T00:00:00.000Z";
            const projectId = ProjectId.makeUnsafe("dst-conc-proj");
            const workerCount = 4;
            const eventsPerWorker = 20;
            let model = createEmptyReadModel(baseIso);

            const applySequential = (command: OrchestrationCommand) =>
              Effect.gen(function* () {
                const decided = yield* decideOrchestrationCommand({ command, readModel: model });
                const emitted = Array.isArray(decided) ? decided : [decided];
                for (const event of emitted) {
                  const persisted = yield* store.append(event);
                  model = yield* projectEvent(model, persisted);
                }
              });

            yield* applySequential({
              type: "project.create",
              commandId: CommandId.makeUnsafe("dst-conc-proj-cmd"),
              projectId,
              title: "Concurrent Project",
              workspaceRoot: "/tmp/dst-conc",
              defaultModelSelection: null,
              createdAt: baseIso,
            });

            const threadIds: ThreadId[] = [];
            for (let worker = 0; worker < workerCount; worker += 1) {
              const threadId = ThreadId.makeUnsafe(`dst-conc-thread-${worker}`);
              threadIds.push(threadId);
              yield* applySequential({
                type: "thread.create",
                commandId: CommandId.makeUnsafe(`dst-conc-thread-cmd-${worker}`),
                threadId,
                projectId,
                title: `Concurrent Thread ${worker}`,
                modelSelection: { provider: "codex", model: "gpt-5-codex" },
                interactionMode: "default",
                runtimeMode: "full-access",
                branch: null,
                worktreePath: null,
                createdAt: baseIso,
              });
            }

            const baseReadModel = structuredClone(model);
            let maintenancePasses = 0;

            const writerFibers = threadIds.map((threadId, workerIndex) =>
              Effect.gen(function* () {
                const rng = createMulberry32(9000 + workerIndex);
                for (let step = 0; step < eventsPerWorker; step += 1) {
                  const occurredAt = new Date(
                    Date.parse(baseIso) + (workerIndex * 100 + step + 1) * 1_000,
                  ).toISOString();
                  const decided = yield* decideOrchestrationCommand({
                    command: {
                      type: "thread.activity.append",
                      commandId: CommandId.makeUnsafe(`dst-conc-cmd-${workerIndex}-${step}`),
                      threadId,
                      activity: {
                        id: EventId.makeUnsafe(`dst-conc-act-${workerIndex}-${step}`),
                        tone: "tool",
                        kind: "tool.completed",
                        summary: `Worker ${workerIndex} step ${step}`,
                        payload: { workerIndex, step },
                        turnId: null,
                        createdAt: occurredAt,
                      },
                      createdAt: occurredAt,
                    },
                    readModel: baseReadModel,
                  });
                  const emitted = Array.isArray(decided) ? decided : [decided];
                  for (const event of emitted) {
                    yield* withSqliteTransientWriteRetry(store.append(event), {
                      delaysMs: [1, 2, 5, 10],
                    });
                  }
                  if (rng() < 0.7) {
                    yield* Effect.yieldNow;
                  }
                }
              }),
            );

            const maintenanceFiber = Effect.gen(function* () {
              const policy = resolveSqliteMaintenancePolicy({});
              let state: SqliteMaintenanceState = { lastOptimizeAtMs: 0, lastQuickCheckAtMs: 0 };
              for (let pass = 0; pass < 2; pass += 1) {
                yield* Effect.yieldNow;
                const { report, nextState } = yield* runSqliteMaintenancePass(sql, dbPath, state, {
                  policy,
                  nowMs: () => DEFAULT_QUICK_CHECK_INTERVAL_MS + (pass + 1) * 10_000,
                  readWalBytes: async () => DEFAULT_WAL_WATERMARK_BYTES + 1024,
                  readDiskAvailableBytes: async () => 10 * 1024 * 1024 * 1024,
                });
                assert.isTrue(report.checkpointedWal);
                if (report.ranQuickCheck) {
                  assert.equal(report.quickCheckOk, true);
                }
                state = nextState;
                maintenancePasses += 1;
              }
            });

            yield* Effect.all([...writerFibers, maintenanceFiber], { concurrency: "unbounded" });
            assert.equal(maintenancePasses, 2);

            const shutdownReport = yield* runSqliteShutdownMaintenance(sql);
            assert.isTrue(shutdownReport.ranOptimize);
            assert.isTrue(shutdownReport.checkpointedWal);

            const allEvents = yield* Stream.runCollect(store.readAll()).pipe(
              Effect.map((chunk) => Array.from(chunk)),
            );
            const expectedTotal = 1 + workerCount + workerCount * eventsPerWorker;
            assert.equal(allEvents.length, expectedTotal);
            for (let index = 0; index < allEvents.length; index += 1) {
              assert.equal(allEvents[index]!.sequence, index + 1);
            }

            let replayed = createEmptyReadModel(baseIso);
            for (const event of allEvents) {
              replayed = yield* projectEvent(replayed, event);
            }
            for (let worker = 0; worker < workerCount; worker += 1) {
              const thread = replayed.threads.find((entry) => entry.id === threadIds[worker])!;
              assert.equal(thread.activities.length, eventsPerWorker);
              const distinctIds = new Set(thread.activities.map((activity) => activity.id));
              assert.equal(distinctIds.size, eventsPerWorker);
            }

            const integrity = yield* sql<{
              readonly integrity_check: string;
            }>`PRAGMA integrity_check`;
            assert.deepStrictEqual(integrity, [{ integrity_check: "ok" }]);
            const fkViolations = yield* sql<Record<string, unknown>>`PRAGMA foreign_key_check`;
            assert.deepStrictEqual(fkViolations, []);
          }).pipe(Effect.provide(diskLayer));
        } finally {
          yield* Effect.promise(() => fs.rm(tempDir, { recursive: true, force: true }));
        }
      }),
  );

  it.effect(
    "skips WAL truncation safely under active readers (behind head and at head) and truncates once readers release",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.promise(() =>
          fs.mkdtemp(path.join(os.tmpdir(), "qooqi-orch-dst-wal-reader-")),
        );
        const dbPath = path.join(tempDir, "state.sqlite");

        try {
          const diskLayer = OrchestrationEventStoreLive.pipe(
            Layer.provideMerge(
              Layer.effectDiscard(
                Effect.gen(function* () {
                  const sql = yield* SqlClient.SqlClient;
                  yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
                  yield* sql`PRAGMA journal_mode = WAL;`;
                  yield* sql`PRAGMA journal_size_limit = 16777216;`;
                  yield* sql`PRAGMA wal_autocheckpoint = 0;`;
                  yield* sql`PRAGMA busy_timeout = 100;`;
                  yield* sql`PRAGMA foreign_keys = ON;`;
                  yield* runMigrations();
                }),
              ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath }))),
            ),
          );

          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const store = yield* OrchestrationEventStore;
            const baseIso = "2026-07-02T00:00:00.000Z";
            const projectId = ProjectId.makeUnsafe("dst-wal-proj");
            const threadId = ThreadId.makeUnsafe("dst-wal-thread");
            let model = createEmptyReadModel(baseIso);

            const apply = (command: OrchestrationCommand) =>
              Effect.gen(function* () {
                const decided = yield* decideOrchestrationCommand({ command, readModel: model });
                const emitted = Array.isArray(decided) ? decided : [decided];
                for (const event of emitted) {
                  const persisted = yield* store.append(event);
                  model = yield* projectEvent(model, persisted);
                }
              });

            yield* apply({
              type: "project.create",
              commandId: CommandId.makeUnsafe("dst-wal-proj-cmd"),
              projectId,
              title: "WAL Reader Project",
              workspaceRoot: "/tmp/dst-wal",
              defaultModelSelection: null,
              createdAt: baseIso,
            });
            yield* apply({
              type: "thread.create",
              commandId: CommandId.makeUnsafe("dst-wal-thread-cmd"),
              threadId,
              projectId,
              title: "WAL Reader Thread",
              modelSelection: { provider: "codex", model: "gpt-5-codex" },
              interactionMode: "default",
              runtimeMode: "full-access",
              branch: null,
              worktreePath: null,
              createdAt: baseIso,
            });

            const policy = resolveSqliteMaintenancePolicy({});
            const lowDiskOptions = {
              policy,
              nowMs: () => Date.UTC(2026, 6, 3, 0, 0, 0),
              readWalBytes: async () => DEFAULT_WAL_WATERMARK_BYTES + 1024,
              readDiskAvailableBytes: async () => 128 * 1024 * 1024,
              compressSettledBackups: () => Effect.void,
            };

            let state: SqliteMaintenanceState = {
              lastOptimizeAtMs: Date.UTC(2026, 6, 3, 0, 0, 0),
              lastQuickCheckAtMs: Date.UTC(2026, 6, 3, 0, 0, 0),
              lastEventCompactionAtMs: Date.UTC(2026, 6, 3, 0, 0, 0),
            };

            const readerBehind = new DatabaseSync(dbPath, { readOnly: true });
            try {
              readerBehind.exec("BEGIN; SELECT COUNT(*) FROM orchestration_events;");
              for (let index = 0; index < 8; index += 1) {
                yield* apply({
                  type: "thread.activity.append",
                  commandId: CommandId.makeUnsafe(`dst-wal-bulky-${index}`),
                  threadId,
                  activity: {
                    id: EventId.makeUnsafe(`dst-wal-act-${index}`),
                    tone: "tool",
                    kind: "tool.completed",
                    summary: `WAL payload ${index}`,
                    payload: { data: "w".repeat(8_000) },
                    turnId: null,
                    createdAt: baseIso,
                  },
                  createdAt: baseIso,
                });
              }

              const walBeforeBehindPass = yield* Effect.promise(() => fs.stat(`${dbPath}-wal`));
              assert.isAbove(walBeforeBehindPass.size, 0);

              const behindPass = yield* runSqliteMaintenancePass(
                sql,
                dbPath,
                state,
                lowDiskOptions,
              );
              assert.isTrue(behindPass.report.lowDiskPressure);
              assert.isTrue(behindPass.report.checkpointedWal);
              assert.isFalse(behindPass.report.truncatedWal);
              state = behindPass.nextState;

              const walAfterBehindPass = yield* Effect.promise(() => fs.stat(`${dbPath}-wal`));
              assert.isAbove(walAfterBehindPass.size, 0);
              readerBehind.exec("COMMIT;");
            } finally {
              readerBehind.close();
            }

            const readerAtHead = new DatabaseSync(dbPath, { readOnly: true });
            try {
              readerAtHead.exec("BEGIN; SELECT COUNT(*) FROM orchestration_events;");
              const headPass = yield* runSqliteMaintenancePass(sql, dbPath, state, lowDiskOptions);
              assert.isTrue(headPass.report.lowDiskPressure);
              assert.isTrue(headPass.report.checkpointedWal);
              assert.isFalse(headPass.report.truncatedWal);
              state = headPass.nextState;

              const walAfterHeadPass = yield* Effect.promise(() => fs.stat(`${dbPath}-wal`));
              assert.isAbove(walAfterHeadPass.size, 0);
              readerAtHead.exec("COMMIT;");
            } finally {
              readerAtHead.close();
            }

            const unblockedPass = yield* runSqliteMaintenancePass(
              sql,
              dbPath,
              state,
              lowDiskOptions,
            );
            assert.isTrue(unblockedPass.report.lowDiskPressure);
            assert.isTrue(unblockedPass.report.checkpointedWal);
            assert.isTrue(unblockedPass.report.truncatedWal);

            const walAfterRelease = yield* Effect.promise(() => fs.stat(`${dbPath}-wal`));
            assert.equal(walAfterRelease.size, 0);

            const integrity = yield* sql<{
              readonly integrity_check: string;
            }>`PRAGMA integrity_check`;
            assert.deepStrictEqual(integrity, [{ integrity_check: "ok" }]);
            const fkViolations = yield* sql<Record<string, unknown>>`PRAGMA foreign_key_check`;
            assert.deepStrictEqual(fkViolations, []);
          }).pipe(Effect.provide(diskLayer));
        } finally {
          yield* Effect.promise(() => fs.rm(tempDir, { recursive: true, force: true }));
        }
      }),
  );

  it.effect(
    "recovers all committed WAL frames with exact read-model equivalence after an abrupt uncheckpointed close",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.promise(() =>
          fs.mkdtemp(path.join(os.tmpdir(), "qooqi-orch-dst-crash-wal-")),
        );
        const liveDbPath = path.join(tempDir, "state.sqlite");
        const crashDir = path.join(tempDir, "crash-snapshot");
        const crashDbPath = path.join(crashDir, "state.sqlite");

        try {
          yield* Effect.promise(() => fs.mkdir(crashDir, { recursive: true }));

          const writerLayer = OrchestrationEventStoreLive.pipe(
            Layer.provideMerge(
              Layer.effectDiscard(
                Effect.gen(function* () {
                  const sql = yield* SqlClient.SqlClient;
                  yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
                  yield* sql`PRAGMA journal_mode = WAL;`;
                  yield* sql`PRAGMA wal_autocheckpoint = 0;`;
                  yield* sql`PRAGMA busy_timeout = 5000;`;
                  yield* sql`PRAGMA foreign_keys = ON;`;
                  yield* runMigrations();
                }),
              ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: liveDbPath }))),
            ),
          );

          const preCrash = yield* Effect.gen(function* () {
            const outcome = yield* runSeededScenario({
              seed: 20261228,
              steps: 25,
              faultRate: 0.2,
            });
            // Snapshot main DB + live uncheckpointed WAL (without -shm) before connection close triggers auto-checkpoint.
            yield* Effect.promise(async () => {
              await fs.copyFile(liveDbPath, crashDbPath);
              await fs.copyFile(`${liveDbPath}-wal`, `${crashDbPath}-wal`);
            });
            return outcome;
          }).pipe(Effect.provide(writerLayer));

          const crashWalStat = yield* Effect.promise(() => fs.stat(`${crashDbPath}-wal`));
          assert.isAbove(crashWalStat.size, 0);

          const reopenLayer = OrchestrationEventStoreLive.pipe(
            Layer.provideMerge(
              Layer.effectDiscard(
                Effect.gen(function* () {
                  const sql = yield* SqlClient.SqlClient;
                  yield* sql`PRAGMA journal_mode = WAL;`;
                  yield* sql`PRAGMA busy_timeout = 5000;`;
                  yield* sql`PRAGMA foreign_keys = ON;`;
                }),
              ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: crashDbPath }))),
            ),
          );

          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const store = yield* OrchestrationEventStore;

            const recoveredEvents = yield* Stream.runCollect(store.readAll()).pipe(
              Effect.map((chunk) => Array.from(chunk)),
            );
            assert.equal(recoveredEvents.length, preCrash.eventCount);
            for (let index = 0; index < recoveredEvents.length; index += 1) {
              assert.equal(recoveredEvents[index]!.sequence, index + 1);
            }

            let replayedModel = createEmptyReadModel(preCrash.initialIso);
            for (const event of recoveredEvents) {
              replayedModel = yield* projectEvent(replayedModel, event);
            }
            assert.deepStrictEqual(replayedModel, preCrash.liveModel);

            const shutdown = yield* runSqliteShutdownMaintenance(sql);
            assert.isTrue(shutdown.ranOptimize);
            assert.isTrue(shutdown.checkpointedWal);
            assert.isTrue(shutdown.truncatedWal);

            const walAfterShutdown = yield* Effect.promise(() => fs.stat(`${crashDbPath}-wal`));
            assert.equal(walAfterShutdown.size, 0);

            const integrity = yield* sql<{
              readonly integrity_check: string;
            }>`PRAGMA integrity_check`;
            assert.deepStrictEqual(integrity, [{ integrity_check: "ok" }]);
            const fkViolations = yield* sql<Record<string, unknown>>`PRAGMA foreign_key_check`;
            assert.deepStrictEqual(fkViolations, []);
          }).pipe(Effect.provide(reopenLayer));
        } finally {
          yield* Effect.promise(() => fs.rm(tempDir, { recursive: true, force: true }));
        }
      }),
  );

  it.effect(
    "preserves WAL PRAGMAs, shutdown truncation, sequence continuity, and replay equivalence across 5 full SqlitePersistenceLive restarts",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.promise(() =>
          fs.mkdtemp(path.join(os.tmpdir(), "qooqi-orch-dst-restarts-")),
        );
        const dbPath = path.join(tempDir, "state.sqlite");
        const expectedJournalLimit = resolveSqliteMaintenancePolicy().walWatermarkBytes;

        try {
          const baseEpochMs = Date.UTC(2026, 6, 4, 0, 0, 0);
          const initialIso = new Date(baseEpochMs).toISOString();
          const projectId = ProjectId.makeUnsafe("dst-restart-proj");
          const threadId = ThreadId.makeUnsafe("dst-restart-thread");
          let expectedModel = createEmptyReadModel(initialIso);
          let tick = 0;
          const nextIso = () => {
            tick += 1;
            return new Date(baseEpochMs + tick * 1_000).toISOString();
          };

          const makeRestartLayer = () =>
            OrchestrationEventStoreLive.pipe(
              Layer.provideMerge(
                makeSqlitePersistenceLive(dbPath).pipe(Layer.provide(NodeServices.layer)),
              ),
            );

          const restartCycles = 5;
          for (let cycle = 0; cycle < restartCycles; cycle += 1) {
            const expectedPriorCount = expectedModel.snapshotSequence;
            yield* Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              const store = yield* OrchestrationEventStore;

              const [journalModeRow] = yield* sql<{ readonly journal_mode: string }>`
                PRAGMA journal_mode
              `;
              assert.equal(journalModeRow?.journal_mode.toLowerCase(), "wal");
              const [autoVacuumRow] = yield* sql<{ readonly auto_vacuum: number }>`
                PRAGMA auto_vacuum
              `;
              assert.equal(Number(autoVacuumRow?.auto_vacuum), 2);
              const [journalLimitRow] = yield* sql<{ readonly journal_size_limit: number }>`
                PRAGMA journal_size_limit
              `;
              assert.equal(Number(journalLimitRow?.journal_size_limit), expectedJournalLimit);
              const [foreignKeysRow] = yield* sql<{ readonly foreign_keys: number }>`
                PRAGMA foreign_keys
              `;
              assert.equal(Number(foreignKeysRow?.foreign_keys), 1);

              const existing = yield* Stream.runCollect(store.readAll()).pipe(
                Effect.map((chunk) => Array.from(chunk)),
              );
              assert.equal(existing.length, expectedPriorCount);

              const apply = (command: OrchestrationCommand) =>
                Effect.gen(function* () {
                  const decided = yield* decideOrchestrationCommand({
                    command,
                    readModel: expectedModel,
                  });
                  const emitted = Array.isArray(decided) ? decided : [decided];
                  for (const event of emitted) {
                    const persisted = yield* store.append(event);
                    expectedModel = yield* projectEvent(expectedModel, persisted);
                  }
                });

              if (cycle === 0) {
                yield* apply({
                  type: "project.create",
                  commandId: CommandId.makeUnsafe("dst-r-proj"),
                  projectId,
                  title: "Restart Endurance Project",
                  workspaceRoot: "/tmp/dst-restarts",
                  defaultModelSelection: null,
                  createdAt: nextIso(),
                });
                yield* apply({
                  type: "thread.create",
                  commandId: CommandId.makeUnsafe("dst-r-thread"),
                  threadId,
                  projectId,
                  title: "Restart Endurance Thread",
                  modelSelection: { provider: "codex", model: "gpt-5-codex" },
                  interactionMode: "default",
                  runtimeMode: "full-access",
                  branch: null,
                  worktreePath: null,
                  createdAt: nextIso(),
                });
              }

              for (let step = 0; step < 3; step += 1) {
                const occurredAt = nextIso();
                yield* apply({
                  type: "thread.activity.append",
                  commandId: CommandId.makeUnsafe(`dst-r-act-${cycle}-${step}`),
                  threadId,
                  activity: {
                    id: EventId.makeUnsafe(`dst-r-ev-${cycle}-${step}`),
                    tone: "tool",
                    kind: "tool.completed",
                    summary: `Cycle ${cycle} step ${step}`,
                    payload: { cycle, step, blob: "r".repeat(4_000) },
                    turnId: null,
                    createdAt: occurredAt,
                  },
                  createdAt: occurredAt,
                });
              }

              yield* apply({
                type: "thread.meta.update",
                commandId: CommandId.makeUnsafe(`dst-r-meta-${cycle}`),
                threadId,
                title: `Restart Endurance Thread v${cycle}`,
              });

              const { report } = yield* runSqliteMaintenancePass(
                sql,
                dbPath,
                { lastOptimizeAtMs: 0, lastQuickCheckAtMs: 0 },
                {
                  policy: resolveSqliteMaintenancePolicy({}),
                  nowMs: () => DEFAULT_QUICK_CHECK_INTERVAL_MS + (cycle + 1) * 60_000,
                  readWalBytes: async () => DEFAULT_WAL_WATERMARK_BYTES + 1024,
                  readDiskAvailableBytes: async () => 10 * 1024 * 1024 * 1024,
                },
              );
              assert.isTrue(report.checkpointedWal);
              assert.equal(report.quickCheckOk, true);
            }).pipe(Effect.provide(makeRestartLayer()));

            // After scope teardown, runSqliteShutdownMaintenance + clean close must leave no non-empty WAL behind.
            const walAfterClose = yield* Effect.promise(() =>
              fs.stat(`${dbPath}-wal`).catch(() => null),
            );
            if (walAfterClose !== null) {
              assert.equal(walAfterClose.size, 0);
            }
          }

          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const store = yield* OrchestrationEventStore;

            const allEvents = yield* Stream.runCollect(store.readAll()).pipe(
              Effect.map((chunk) => Array.from(chunk)),
            );
            assert.equal(allEvents.length, expectedModel.snapshotSequence);
            assert.equal(allEvents.length, 2 + restartCycles * 4);
            for (let index = 0; index < allEvents.length; index += 1) {
              assert.equal(allEvents[index]!.sequence, index + 1);
            }

            let replayed = createEmptyReadModel(initialIso);
            for (const event of allEvents) {
              replayed = yield* projectEvent(replayed, event);
            }
            assert.deepStrictEqual(replayed, expectedModel);

            const integrity = yield* sql<{
              readonly integrity_check: string;
            }>`PRAGMA integrity_check`;
            assert.deepStrictEqual(integrity, [{ integrity_check: "ok" }]);
            const fkViolations = yield* sql<Record<string, unknown>>`PRAGMA foreign_key_check`;
            assert.deepStrictEqual(fkViolations, []);
          }).pipe(Effect.provide(makeRestartLayer()));
        } finally {
          yield* Effect.promise(() => fs.rm(tempDir, { recursive: true, force: true }));
        }
      }),
  );

  it.effect(
    "preserves monotonic reader snapshots and SQLite integrity under concurrent WAL readers, writers, online compaction, and incremental vacuum",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.promise(() =>
          fs.mkdtemp(path.join(os.tmpdir(), "qooqi-orch-dst-conc-compact-")),
        );
        const dbPath = path.join(tempDir, "state.sqlite");

        try {
          const diskLayer = OrchestrationEventStoreLive.pipe(
            Layer.provideMerge(
              Layer.effectDiscard(
                Effect.gen(function* () {
                  const sql = yield* SqlClient.SqlClient;
                  yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
                  yield* sql`PRAGMA journal_mode = WAL;`;
                  yield* sql`PRAGMA journal_size_limit = 16777216;`;
                  yield* sql`PRAGMA busy_timeout = 5000;`;
                  yield* sql`PRAGMA foreign_keys = ON;`;
                  yield* runMigrations();
                }),
              ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath }))),
            ),
          );

          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const store = yield* OrchestrationEventStore;
            const oldTime = "2026-01-01T00:00:00.000Z";
            const liveTime = "2026-07-05T00:00:00.000Z";
            const maintenanceNowMs = Date.parse(liveTime);
            const projectId = ProjectId.makeUnsafe("dst-cc-proj");
            const threadId = ThreadId.makeUnsafe("dst-cc-thread");
            let model = createEmptyReadModel(oldTime);

            const apply = (command: OrchestrationCommand) =>
              Effect.gen(function* () {
                const decided = yield* decideOrchestrationCommand({ command, readModel: model });
                const emitted = Array.isArray(decided) ? decided : [decided];
                for (const event of emitted) {
                  const persisted = yield* store.append(event);
                  model = yield* projectEvent(model, persisted);
                }
              });

            yield* apply({
              type: "project.create",
              commandId: CommandId.makeUnsafe("dst-cc-proj-cmd"),
              projectId,
              title: "Concurrent Compaction Project",
              workspaceRoot: "/tmp/dst-cc",
              defaultModelSelection: null,
              createdAt: oldTime,
            });
            yield* apply({
              type: "thread.create",
              commandId: CommandId.makeUnsafe("dst-cc-thread-cmd"),
              threadId,
              projectId,
              title: "Concurrent Compaction Thread",
              modelSelection: { provider: "codex", model: "gpt-5-codex" },
              interactionMode: "default",
              runtimeMode: "full-access",
              branch: null,
              worktreePath: null,
              createdAt: oldTime,
            });

            // Seed 8 old bulky diagnostic activities (compactable) plus 2 protected bulky artifacts.
            for (let index = 0; index < 8; index += 1) {
              yield* apply({
                type: "thread.activity.append",
                commandId: CommandId.makeUnsafe(`dst-cc-old-bulky-${index}`),
                threadId,
                activity: {
                  id: EventId.makeUnsafe(`dst-cc-old-act-${index}`),
                  tone: "tool",
                  kind: "tool.completed",
                  summary: `Old diagnostic ${index}`,
                  payload: {
                    itemType: "command_execution",
                    toolName: "shell",
                    stdout: "c".repeat(12_000),
                  },
                  turnId: null,
                  createdAt: oldTime,
                },
                createdAt: oldTime,
              });
            }
            yield* apply({
              type: "thread.activity.append",
              commandId: CommandId.makeUnsafe("dst-cc-protected-file"),
              threadId,
              activity: {
                id: EventId.makeUnsafe("dst-cc-act-file"),
                tone: "tool",
                kind: "tool.completed",
                summary: "Protected diff",
                payload: {
                  itemType: "file_change",
                  changedFiles: ["src/core.ts"],
                  diff: "f".repeat(12_000),
                },
                turnId: null,
                createdAt: oldTime,
              },
              createdAt: oldTime,
            });
            yield* apply({
              type: "thread.activity.append",
              commandId: CommandId.makeUnsafe("dst-cc-protected-turn"),
              threadId,
              activity: {
                id: EventId.makeUnsafe("dst-cc-act-turn"),
                tone: "info",
                kind: "turn.completed",
                summary: "Turn completed",
                payload: {
                  usage: { inputTokens: 800, outputTokens: 320 },
                  detail: "t".repeat(12_000),
                },
                turnId: null,
                createdAt: oldTime,
              },
              createdAt: oldTime,
            });

            const highWaterSeeded = yield* store.getHighWaterSequence();
            for (const projector of REQUIRED_COMPACTION_PROJECTORS) {
              yield* sql`
                INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
                VALUES (${projector}, ${highWaterSeeded}, ${oldTime})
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
                VALUES (${consumer}, ${highWaterSeeded}, ${oldTime}, ${oldTime})
                ON CONFLICT (consumer_name) DO UPDATE SET
                  last_acked_sequence = excluded.last_acked_sequence,
                  updated_at = excluded.updated_at
              `;
            }

            const baseReadModel = structuredClone(model);
            const liveWrites = 12;
            const readerHighWaters: number[] = [];

            const writerFiber = Effect.gen(function* () {
              for (let step = 0; step < liveWrites; step += 1) {
                const occurredAt = new Date(maintenanceNowMs + (step + 1) * 1_000).toISOString();
                const decided = yield* decideOrchestrationCommand({
                  command: {
                    type: "thread.activity.append",
                    commandId: CommandId.makeUnsafe(`dst-cc-live-cmd-${step}`),
                    threadId,
                    activity: {
                      id: EventId.makeUnsafe(`dst-cc-live-act-${step}`),
                      tone: "tool",
                      kind: "tool.completed",
                      summary: `Live write ${step}`,
                      payload: { step, live: true },
                      turnId: null,
                      createdAt: occurredAt,
                    },
                    createdAt: occurredAt,
                  },
                  readModel: baseReadModel,
                });
                const emitted = Array.isArray(decided) ? decided : [decided];
                for (const event of emitted) {
                  yield* withSqliteTransientWriteRetry(store.append(event), {
                    delaysMs: [1, 2, 5, 10],
                  });
                }
                yield* Effect.yieldNow;
              }
            });

            const readerFiber = Effect.gen(function* () {
              const reader = new DatabaseSync(dbPath, { readOnly: true });
              try {
                for (let sample = 0; sample < 16; sample += 1) {
                  const row = reader
                    .prepare(
                      "SELECT COUNT(*) AS count, COALESCE(MAX(sequence), 0) AS maxSeq FROM orchestration_events",
                    )
                    .get() as { readonly count: number; readonly maxSeq: number };
                  assert.equal(Number(row.count), Number(row.maxSeq));
                  readerHighWaters.push(Number(row.maxSeq));
                  yield* Effect.yieldNow;
                }
              } finally {
                reader.close();
              }
            });

            const compactionFiber = Effect.gen(function* () {
              yield* Effect.yieldNow;
              const { report } = yield* runSqliteMaintenancePass(
                sql,
                dbPath,
                {
                  lastOptimizeAtMs: 0,
                  lastQuickCheckAtMs: 0,
                  lastEventCompactionAtMs:
                    maintenanceNowMs - DEFAULT_EVENT_COMPACTION_INTERVAL_MS - 1,
                },
                {
                  policy: resolveSqliteMaintenancePolicy({}),
                  nowMs: () => maintenanceNowMs,
                  readWalBytes: async () => DEFAULT_WAL_WATERMARK_BYTES + 1024,
                  readDiskAvailableBytes: async () => 10 * 1024 * 1024 * 1024,
                  eventCompactionRetainRecentOverride: 0,
                },
              );
              return report;
            });

            const [, , maintenanceReport] = yield* Effect.all(
              [writerFiber, readerFiber, compactionFiber],
              { concurrency: "unbounded" },
            );

            assert.isTrue(maintenanceReport.ranEventCompaction);
            assert.equal(maintenanceReport.compactedEventRows, 8);
            assert.isAbove(maintenanceReport.compactedEventBytes, 80_000);
            assert.isTrue(maintenanceReport.checkpointedWal);
            assert.equal(maintenanceReport.quickCheckOk, true);

            assert.equal(readerHighWaters.length, 16);
            for (let index = 1; index < readerHighWaters.length; index += 1) {
              assert.isAtLeast(readerHighWaters[index]!, readerHighWaters[index - 1]!);
            }

            const shutdown = yield* runSqliteShutdownMaintenance(sql);
            assert.isTrue(shutdown.ranOptimize);
            assert.isTrue(shutdown.checkpointedWal);
            assert.isTrue(shutdown.truncatedWal);

            const allEvents = yield* Stream.runCollect(store.readAll()).pipe(
              Effect.map((chunk) => Array.from(chunk)),
            );
            assert.equal(allEvents.length, highWaterSeeded + liveWrites);
            for (let index = 0; index < allEvents.length; index += 1) {
              assert.equal(allEvents[index]!.sequence, index + 1);
            }

            let replayed = createEmptyReadModel(oldTime);
            for (const event of allEvents) {
              replayed = yield* projectEvent(replayed, event);
            }
            const replayedThread = replayed.threads.find((t) => t.id === threadId)!;
            const fileChange = replayedThread.activities.find(
              (a) => a.id === EventId.makeUnsafe("dst-cc-act-file"),
            )!;
            assert.deepStrictEqual(
              (fileChange.payload as { changedFiles: string[] }).changedFiles,
              ["src/core.ts"],
            );
            const compactedOld = replayedThread.activities.find(
              (a) => a.id === EventId.makeUnsafe("dst-cc-old-act-0"),
            )!;
            assert.equal((compactedOld.payload as { _compacted?: boolean })._compacted, true);

            const walAfterShutdown = yield* Effect.promise(() => fs.stat(`${dbPath}-wal`));
            assert.equal(walAfterShutdown.size, 0);

            const integrity = yield* sql<{
              readonly integrity_check: string;
            }>`PRAGMA integrity_check`;
            assert.deepStrictEqual(integrity, [{ integrity_check: "ok" }]);
            const fkViolations = yield* sql<Record<string, unknown>>`PRAGMA foreign_key_check`;
            assert.deepStrictEqual(fkViolations, []);
          }).pipe(Effect.provide(diskLayer));
        } finally {
          yield* Effect.promise(() => fs.rm(tempDir, { recursive: true, force: true }));
        }
      }),
  );

  it.effect(
    "compresses settled migration backups with provenance updates and truncates WAL under low-disk pressure while respecting active recovery markers",
    () =>
      Effect.gen(function* () {
        const rawTempDir = yield* Effect.promise(() =>
          fs.mkdtemp(path.join(os.tmpdir(), "qooqi-orch-dst-lowdisk-")),
        );
        const tempDir = yield* Effect.promise(() => fs.realpath(rawTempDir));
        const dbPath = path.join(tempDir, "state.sqlite");

        try {
          const diskLayer = OrchestrationEventStoreLive.pipe(
            Layer.provideMerge(
              Layer.effectDiscard(
                Effect.gen(function* () {
                  const sql = yield* SqlClient.SqlClient;
                  yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
                  yield* sql`PRAGMA journal_mode = WAL;`;
                  yield* sql`PRAGMA wal_autocheckpoint = 0;`;
                  yield* sql`PRAGMA busy_timeout = 5000;`;
                  yield* sql`PRAGMA foreign_keys = ON;`;
                  yield* runMigrations();
                }),
              ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath }))),
            ),
          );

          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const store = yield* OrchestrationEventStore;
            const seededAt = "2026-07-06T00:00:00.000Z";
            const nowMs = Date.parse(seededAt);
            const projectId = ProjectId.makeUnsafe("dst-ld-proj");
            const threadId = ThreadId.makeUnsafe("dst-ld-thread");
            let model = createEmptyReadModel(seededAt);

            const apply = (command: OrchestrationCommand) =>
              Effect.gen(function* () {
                const decided = yield* decideOrchestrationCommand({ command, readModel: model });
                const emitted = Array.isArray(decided) ? decided : [decided];
                for (const event of emitted) {
                  const persisted = yield* store.append(event);
                  model = yield* projectEvent(model, persisted);
                }
              });

            yield* apply({
              type: "project.create",
              commandId: CommandId.makeUnsafe("dst-ld-proj-cmd"),
              projectId,
              title: "Low Disk Pressure Project",
              workspaceRoot: "/tmp/dst-lowdisk",
              defaultModelSelection: null,
              createdAt: seededAt,
            });
            yield* apply({
              type: "thread.create",
              commandId: CommandId.makeUnsafe("dst-ld-thread-cmd"),
              threadId,
              projectId,
              title: "Low Disk Pressure Thread",
              modelSelection: { provider: "codex", model: "gpt-5-codex" },
              interactionMode: "default",
              runtimeMode: "full-access",
              branch: null,
              worktreePath: null,
              createdAt: seededAt,
            });
            for (let index = 0; index < 4; index += 1) {
              yield* apply({
                type: "thread.activity.append",
                commandId: CommandId.makeUnsafe(`dst-ld-act-${index}`),
                threadId,
                activity: {
                  id: EventId.makeUnsafe(`dst-ld-ev-${index}`),
                  tone: "tool",
                  kind: "tool.completed",
                  summary: `Low-disk activity ${index}`,
                  payload: { index, blob: "z".repeat(4_096) },
                  turnId: null,
                  createdAt: seededAt,
                },
                createdAt: seededAt,
              });
            }

            const backupDir = migrationBackupDirectory(dbPath);
            const backupA = path.join(
              backupDir,
              "state.sqlite.pre-migration-v150-to-v159-20260706T000000000Z-11111111-1111-4111-8111-111111111111.sqlite",
            );
            const backupB = path.join(
              backupDir,
              "state.sqlite.pre-migration-v149-to-v150-20260705T000000000Z-22222222-2222-4222-8222-222222222222.sqlite",
            );
            const tempArtifact = path.join(
              backupDir,
              "state.sqlite.pre-migration-v150-to-v159-20260706T000000000Z-33333333-3333-4333-8333-333333333333.sqlite.tmp",
            );
            const backupABytes = Buffer.from("SQLite format 3\0" + "A".repeat(32_768), "utf8");
            const backupBBytes = Buffer.from("SQLite format 3\0" + "B".repeat(24_576), "utf8");
            const tempBytes = Buffer.from("in-flight-backup-temp-bytes", "utf8");

            const provenancePath = migrationBackupProvenancePath(dbPath);
            const recoveryMarkerPath = migrationRecoveryMarkerPath(dbPath);

            yield* Effect.promise(async () => {
              await fs.mkdir(backupDir, { recursive: true, mode: 0o700 });
              await fs.writeFile(backupA, backupABytes, { mode: 0o600 });
              await fs.writeFile(backupB, backupBBytes, { mode: 0o600 });
              await fs.writeFile(tempArtifact, tempBytes, { mode: 0o600 });
              await fs.writeFile(
                provenancePath,
                JSON.stringify({
                  version: 1,
                  databasePath: dbPath,
                  backupPath: backupA,
                  phase: "migration-completed",
                  sourceVersion: "v150",
                  targetVersion: 159,
                  completedAt: seededAt,
                }),
                { mode: 0o600 },
              );
              await fs.writeFile(
                recoveryMarkerPath,
                JSON.stringify({
                  version: 1,
                  databasePath: dbPath,
                  backupPath: backupA,
                  phase: "migration-in-progress",
                  sourceVersion: "v150",
                  targetVersion: 159,
                  startedAt: seededAt,
                }),
                { mode: 0o600 },
              );
            });

            const lowDiskPolicy = {
              ...resolveSqliteMaintenancePolicy({}),
              walWatermarkBytes: 4_096,
              lowDiskWalWatermarkBytes: 1_024,
              eventCompactionEnabled: false,
            };

            // Phase 1: active recovery marker must prevent compressing any migration backups.
            const guardedPass = yield* runSqliteMaintenancePass(
              sql,
              dbPath,
              { lastOptimizeAtMs: nowMs, lastQuickCheckAtMs: nowMs },
              {
                policy: lowDiskPolicy,
                nowMs: () => nowMs,
                readDiskAvailableBytes: async () => 128 * 1024 * 1024,
              },
            );
            assert.isTrue(guardedPass.report.lowDiskPressure);
            const backupAStillRaw = yield* Effect.promise(() =>
              fs
                .stat(backupA)
                .then(() => true)
                .catch(() => false),
            );
            const backupAGzBeforeClear = yield* Effect.promise(() =>
              fs
                .stat(`${backupA}.gz`)
                .then(() => true)
                .catch(() => false),
            );
            assert.isTrue(backupAStillRaw);
            assert.isFalse(backupAGzBeforeClear);

            // Phase 2: once recovery marker is cleared, low-disk pressure compresses settled backups,
            // rewrites provenance atomically, leaves .tmp untouched, and truncates the live WAL to 0 bytes.
            yield* Effect.promise(() => fs.unlink(recoveryMarkerPath));
            yield* apply({
              type: "thread.activity.append",
              commandId: CommandId.makeUnsafe("dst-ld-act-post-clear"),
              threadId,
              activity: {
                id: EventId.makeUnsafe("dst-ld-ev-post-clear"),
                tone: "tool",
                kind: "tool.completed",
                summary: "Post-clear WAL frame",
                payload: { blob: "w".repeat(4_096) },
                turnId: null,
                createdAt: seededAt,
              },
              createdAt: seededAt,
            });

            const lowDiskPass = yield* runSqliteMaintenancePass(
              sql,
              dbPath,
              { lastOptimizeAtMs: nowMs, lastQuickCheckAtMs: nowMs },
              {
                policy: lowDiskPolicy,
                nowMs: () => nowMs + 1_000,
                readDiskAvailableBytes: async () => 128 * 1024 * 1024,
              },
            );
            assert.isTrue(lowDiskPass.report.lowDiskPressure);
            assert.isTrue(lowDiskPass.report.compressedBackups);
            assert.isTrue(lowDiskPass.report.checkpointedWal);
            assert.isTrue(lowDiskPass.report.truncatedWal);
            assert.isAbove(lowDiskPass.report.walBytesBefore, 0);
            assert.equal(lowDiskPass.report.walBytesAfter, 0);

            const [gzA, gzB, rawAExists, rawBExists, tempContent, provenanceRaw] =
              yield* Effect.promise(() =>
                Promise.all([
                  fs.readFile(`${backupA}.gz`),
                  fs.readFile(`${backupB}.gz`),
                  fs
                    .stat(backupA)
                    .then(() => true)
                    .catch(() => false),
                  fs
                    .stat(backupB)
                    .then(() => true)
                    .catch(() => false),
                  fs.readFile(tempArtifact),
                  fs.readFile(provenancePath, "utf8"),
                ]),
              );
            assert.isFalse(rawAExists);
            assert.isFalse(rawBExists);
            assert.isBelow(gzA.byteLength, backupABytes.byteLength);
            assert.isBelow(gzB.byteLength, backupBBytes.byteLength);
            assert.deepStrictEqual(zlib.gunzipSync(gzA), backupABytes);
            assert.deepStrictEqual(zlib.gunzipSync(gzB), backupBBytes);
            assert.deepStrictEqual(tempContent, tempBytes);
            assert.equal(
              (JSON.parse(provenanceRaw) as { readonly backupPath: string }).backupPath,
              `${backupA}.gz`,
            );

            // Phase 3: repeating low-disk maintenance is idempotent over already-compressed backups.
            const repeatPass = yield* runSqliteMaintenancePass(sql, dbPath, lowDiskPass.nextState, {
              policy: lowDiskPolicy,
              nowMs: () => nowMs + 2_000,
              readDiskAvailableBytes: async () => 128 * 1024 * 1024,
            });
            assert.isTrue(repeatPass.report.lowDiskPressure);
            assert.isTrue(repeatPass.report.compressedBackups);
            const gzAAfterRepeat = yield* Effect.promise(() => fs.readFile(`${backupA}.gz`));
            assert.deepStrictEqual(zlib.gunzipSync(gzAAfterRepeat), backupABytes);

            const allEvents = yield* Stream.runCollect(store.readAll()).pipe(
              Effect.map((chunk) => Array.from(chunk)),
            );
            let replayed = createEmptyReadModel(seededAt);
            for (const event of allEvents) {
              replayed = yield* projectEvent(replayed, event);
            }
            assert.deepStrictEqual(replayed, model);

            const integrity = yield* sql<{
              readonly integrity_check: string;
            }>`PRAGMA integrity_check`;
            assert.deepStrictEqual(integrity, [{ integrity_check: "ok" }]);
            const fkViolations = yield* sql<Record<string, unknown>>`PRAGMA foreign_key_check`;
            assert.deepStrictEqual(fkViolations, []);
          }).pipe(Effect.provide(diskLayer));
        } finally {
          yield* Effect.promise(() => fs.rm(tempDir, { recursive: true, force: true }));
        }
      }),
  );

  it.effect(
    "enforces MIGRATION_BACKUP_RETENTION pruning, paired eviction, filename-timestamp ordering, and artifact bounds on real-disk WAL backups",
    () =>
      Effect.gen(function* () {
        const rawTempDir = yield* Effect.promise(() =>
          fs.mkdtemp(path.join(os.tmpdir(), "qooqi-orch-dst-retention-")),
        );
        const tempDir = yield* Effect.promise(() => fs.realpath(rawTempDir));
        const dbPath = path.join(tempDir, "state.sqlite");

        try {
          const diskLayer = OrchestrationEventStoreLive.pipe(
            Layer.provideMerge(
              Layer.effectDiscard(
                Effect.gen(function* () {
                  const sql = yield* SqlClient.SqlClient;
                  yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
                  yield* sql`PRAGMA journal_mode = WAL;`;
                  yield* sql`PRAGMA wal_autocheckpoint = 0;`;
                  yield* sql`PRAGMA busy_timeout = 5000;`;
                  yield* sql`PRAGMA foreign_keys = ON;`;
                  yield* runMigrations();
                }),
              ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath }))),
            ),
          );

          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const store = yield* OrchestrationEventStore;
            const rng = createMulberry32(20260710);
            const seededAt = "2026-07-01T12:00:00.000Z";
            const baseMs = Date.parse(seededAt);
            const projectId = ProjectId.makeUnsafe("dst-ret-proj");
            const threadId = ThreadId.makeUnsafe("dst-ret-thread");
            let liveModel = createEmptyReadModel(seededAt);
            let expectedEventCount = 0;

            const apply = (command: OrchestrationCommand) =>
              Effect.gen(function* () {
                const decided = yield* decideOrchestrationCommand({
                  command,
                  readModel: liveModel,
                });
                const emitted = Array.isArray(decided) ? decided : [decided];
                for (const event of emitted) {
                  const persisted = yield* store.append(event);
                  liveModel = yield* projectEvent(liveModel, persisted);
                  expectedEventCount += 1;
                }
              });

            yield* apply({
              type: "project.create",
              commandId: CommandId.makeUnsafe("dst-ret-proj-cmd"),
              projectId,
              title: "Backup Retention Project",
              workspaceRoot: "/tmp/dst-retention",
              defaultModelSelection: null,
              createdAt: seededAt,
            });
            yield* apply({
              type: "thread.create",
              commandId: CommandId.makeUnsafe("dst-ret-thread-cmd"),
              threadId,
              projectId,
              title: "Backup Retention Thread",
              modelSelection: { provider: "codex", model: "gpt-5-codex" },
              interactionMode: "default",
              runtimeMode: "full-access",
              branch: null,
              worktreePath: null,
              createdAt: seededAt,
            });
            for (let index = 0; index < 10; index += 1) {
              const eventIso = new Date(baseMs + (index + 1) * 1_000).toISOString();
              if (nextInt(rng, 0, 3) === 0) {
                yield* apply({
                  type: "thread.meta.update",
                  commandId: CommandId.makeUnsafe(`dst-ret-meta-${index}`),
                  threadId,
                  title: `Retention Thread v${index}`,
                });
              } else {
                const tone = pick(rng, ["info", "tool"] as const);
                yield* apply({
                  type: "thread.activity.append",
                  commandId: CommandId.makeUnsafe(`dst-ret-act-${index}`),
                  threadId,
                  activity: {
                    id: EventId.makeUnsafe(`dst-ret-ev-${index}`),
                    tone,
                    kind: "tool.completed",
                    summary: `Retention seed activity ${index}`,
                    payload: { index, nonce: nextInt(rng, 100, 999) },
                    turnId: null,
                    createdAt: eventIso,
                  },
                  createdAt: eventIso,
                });
              }
            }

            const sourceVersion = `v${LATEST_MIGRATION_ID - 1}`;
            const probeBackup = yield* createMigrationBackup(dbPath, {
              sourceVersion,
              targetVersion: LATEST_MIGRATION_ID,
            });
            const backupDir = migrationBackupDirectory(dbPath);
            if (process.platform !== "win32") {
              const dirStat = yield* Effect.promise(() => fs.stat(backupDir));
              assert.equal(dirStat.mode & 0o777, 0o700);
            }
            yield* Effect.promise(() =>
              verifyBackupSnapshotIntegrity(probeBackup.backupPath, tempDir, expectedEventCount),
            );
            yield* Effect.promise(() => fs.unlink(probeBackup.backupPath));

            const seedSnapshotPath = path.join(tempDir, "seed-snapshot.sqlite");
            yield* sql`VACUUM INTO ${seedSnapshotPath}`;
            const rawSnapshotBytes = yield* Effect.promise(() => fs.readFile(seedSnapshotPath));
            yield* Effect.promise(() => fs.unlink(seedSnapshotPath));

            const dbBasename = path.basename(dbPath);
            const totalSlots = MIGRATION_BACKUP_RETENTION + 3;
            const slots = Array.from({ length: totalSlots }, (_, slot) => {
              const timestampMs = baseMs + slot * 3_600_000;
              const stem = `${dbBasename}.pre-migration-${sourceVersion}-to-v${LATEST_MIGRATION_ID}-${dstCompactTimestamp(timestampMs)}-${dstDeterministicUuidV4(slot + 1)}`;
              return {
                slot,
                timestampMs,
                stem,
                compressed: slot % 2 === 0,
              };
            });

            yield* Effect.promise(async () => {
              for (const entry of slots) {
                if (entry.compressed) {
                  await fs.writeFile(
                    path.join(backupDir, `${entry.stem}.sqlite`),
                    rawSnapshotBytes,
                    {
                      mode: 0o600,
                    },
                  );
                }
              }
            });

            yield* Effect.promise(() => compressSettledMigrationBackups(dbPath));

            const unreadableName = `${dbBasename}.pre-migration-v150-to-v${LATEST_MIGRATION_ID}-unknown.sqlite`;
            const partialFileName = `.${dbBasename}.pre-migration-v150-to-v${LATEST_MIGRATION_ID}-${dstCompactTimestamp(baseMs + 90_000)}-${dstDeterministicUuidV4(90)}.sqlite.gz.partial`;
            const partialDirName = `.${dbBasename}.pre-migration-v150-to-v${LATEST_MIGRATION_ID}-${dstCompactTimestamp(baseMs + 91_000)}-${dstDeterministicUuidV4(91)}.sqlite.partial`;

            const totalFailedBundles = FAILED_MIGRATION_BUNDLE_RETENTION + 2;
            const failedBundles = Array.from({ length: totalFailedBundles }, (_, index) => {
              const ts = baseMs + index * 60_000;
              return `${dbBasename}.failed-migration-${dstCompactTimestamp(ts)}-${dstDeterministicUuidV4(200 + index)}`;
            });
            const orphanFailedWal = `${dbBasename}.failed-migration-${dstCompactTimestamp(baseMs + 600_000)}-${dstDeterministicUuidV4(299)}-wal`;

            const totalTrackerSnapshots = TRACKER_REPAIR_SNAPSHOT_RETENTION + 2;
            const trackerSnapshots = Array.from(
              { length: totalTrackerSnapshots },
              (_, index) =>
                `${dbBasename}.pre-tracker-repair-v0.6.0-${dstCompactTimestamp(baseMs + index * 60_000)}.sqlite`,
            );

            yield* Effect.promise(async () => {
              for (const entry of slots) {
                if (entry.compressed) {
                  const gzExists = await fs
                    .stat(path.join(backupDir, `${entry.stem}.sqlite.gz`))
                    .then(() => true)
                    .catch(() => false);
                  assert.isTrue(gzExists);
                } else {
                  await fs.writeFile(
                    path.join(backupDir, `${entry.stem}.sqlite`),
                    rawSnapshotBytes,
                    {
                      mode: 0o600,
                    },
                  );
                }
              }

              // Plant a paired uncompressed .sqlite alongside the oldest evicted .sqlite.gz
              // after compression to exercise paired eviction in pruneMigrationBackups.
              const pairedSlot = slots[0]!;
              await fs.writeFile(
                path.join(backupDir, `${pairedSlot.stem}.sqlite`),
                rawSnapshotBytes,
                { mode: 0o600 },
              );

              // Invert filesystem mtimeMs so filename timestamp ordering alone governs retention.
              for (const entry of slots) {
                const invertedTime = new Date(Date.UTC(2026, 11, 20 - entry.slot, 0, 0, 0));
                const rawPath = path.join(backupDir, `${entry.stem}.sqlite`);
                const gzPath = path.join(backupDir, `${entry.stem}.sqlite.gz`);
                await fs.utimes(rawPath, invertedTime, invertedTime).catch(() => undefined);
                await fs.utimes(gzPath, invertedTime, invertedTime).catch(() => undefined);
              }

              const unreadablePath = path.join(backupDir, unreadableName);
              await fs.writeFile(unreadablePath, rawSnapshotBytes, { mode: 0o600 });
              const ancientTime = new Date(Date.UTC(2020, 0, 1, 0, 0, 0));
              await fs.utimes(unreadablePath, ancientTime, ancientTime);

              await fs.writeFile(path.join(backupDir, partialFileName), Buffer.from("partial"), {
                mode: 0o600,
              });
              const partialDirPath = path.join(backupDir, partialDirName);
              await fs.mkdir(partialDirPath, { mode: 0o700 });
              await fs.writeFile(path.join(partialDirPath, "snapshot.sqlite"), rawSnapshotBytes, {
                mode: 0o600,
              });

              for (const [index, bundleName] of failedBundles.entries()) {
                const invertedTime = new Date(Date.UTC(2026, 11, 20 - index, 0, 0, 0));
                for (const sidecar of ["", "-wal", "-shm"] as const) {
                  const bundlePath = path.join(tempDir, `${bundleName}${sidecar}`);
                  await fs.writeFile(bundlePath, Buffer.from(`failed-${index}${sidecar}`), {
                    mode: 0o600,
                  });
                  await fs.utimes(bundlePath, invertedTime, invertedTime);
                }
              }
              await fs.writeFile(path.join(tempDir, orphanFailedWal), Buffer.from("orphan-wal"), {
                mode: 0o600,
              });

              for (const [index, snapshotName] of trackerSnapshots.entries()) {
                const invertedTime = new Date(Date.UTC(2026, 11, 20 - index, 0, 0, 0));
                const snapshotPath = path.join(backupDir, snapshotName);
                await fs.writeFile(snapshotPath, rawSnapshotBytes, { mode: 0o600 });
                await fs.utimes(snapshotPath, invertedTime, invertedTime);
              }
            });

            yield* pruneMigrationBackups(dbPath);

            const [backupEntries, tempEntries] = yield* Effect.promise(() =>
              Promise.all([fs.readdir(backupDir), fs.readdir(tempDir)]),
            );

            const expectedSurvivingVersioned = slots
              .slice(totalSlots - MIGRATION_BACKUP_RETENTION)
              .map((entry) => `${entry.stem}${entry.compressed ? ".sqlite.gz" : ".sqlite"}`);
            const expectedTrackerSurvivor = trackerSnapshots.slice(
              totalTrackerSnapshots - TRACKER_REPAIR_SNAPSHOT_RETENTION,
            );

            assert.deepStrictEqual(
              backupEntries.toSorted(),
              [
                ...expectedSurvivingVersioned,
                unreadableName,
                ...expectedTrackerSurvivor,
              ].toSorted(),
            );
            assert.isFalse(backupEntries.some((name) => name.endsWith(".partial")));
            for (const evicted of slots.slice(0, totalSlots - MIGRATION_BACKUP_RETENTION)) {
              assert.isFalse(backupEntries.includes(`${evicted.stem}.sqlite`));
              assert.isFalse(backupEntries.includes(`${evicted.stem}.sqlite.gz`));
            }

            const failedTempEntries = tempEntries
              .filter((name) => name.startsWith(`${dbBasename}.failed-migration-`))
              .toSorted();
            const expectedFailedEntries = failedBundles
              .slice(totalFailedBundles - FAILED_MIGRATION_BUNDLE_RETENTION)
              .flatMap((bundleName) =>
                (["", "-wal", "-shm"] as const).map((sidecar) => `${bundleName}${sidecar}`),
              )
              .toSorted();
            assert.deepStrictEqual(failedTempEntries, expectedFailedEntries);
            assert.isFalse(tempEntries.includes(orphanFailedWal));

            for (const survivingName of expectedSurvivingVersioned) {
              yield* Effect.promise(() =>
                verifyBackupSnapshotIntegrity(
                  path.join(backupDir, survivingName),
                  tempDir,
                  expectedEventCount,
                ),
              );
            }

            const allEvents = yield* Stream.runCollect(store.readAll()).pipe(
              Effect.map((chunk) => Array.from(chunk)),
            );
            let replayed = createEmptyReadModel(seededAt);
            for (const event of allEvents) {
              replayed = yield* projectEvent(replayed, event);
            }
            assert.deepStrictEqual(replayed, liveModel);

            const integrity = yield* sql<{
              readonly integrity_check: string;
            }>`PRAGMA integrity_check`;
            assert.deepStrictEqual(integrity, [{ integrity_check: "ok" }]);
            const fkViolations = yield* sql<Record<string, unknown>>`PRAGMA foreign_key_check`;
            assert.deepStrictEqual(fkViolations, []);
          }).pipe(Effect.provide(diskLayer));
        } finally {
          yield* Effect.promise(() => fs.rm(tempDir, { recursive: true, force: true }));
        }
      }),
  );

  it.effect(
    "rejects corrupt raw, b-tree-corrupt, truncated-gzip, and gzip-wrapped corrupt migration backups with zero live WAL/DB/marker mutation",
    () =>
      Effect.gen(function* () {
        const rawTempDir = yield* Effect.promise(() =>
          fs.mkdtemp(path.join(os.tmpdir(), "qooqi-orch-dst-corrupt-")),
        );
        const tempDir = yield* Effect.promise(() => fs.realpath(rawTempDir));
        const dbPath = path.join(tempDir, "state.sqlite");

        try {
          const diskLayer = OrchestrationEventStoreLive.pipe(
            Layer.provideMerge(
              Layer.effectDiscard(
                Effect.gen(function* () {
                  const sql = yield* SqlClient.SqlClient;
                  yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
                  yield* sql`PRAGMA journal_mode = WAL;`;
                  yield* sql`PRAGMA wal_autocheckpoint = 0;`;
                  yield* sql`PRAGMA busy_timeout = 5000;`;
                  yield* sql`PRAGMA foreign_keys = ON;`;
                  yield* runMigrations();
                }),
              ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath }))),
            ),
          );

          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const store = yield* OrchestrationEventStore;
            const rng = createMulberry32(20260720);
            const seededAt = "2026-07-07T00:00:00.000Z";
            const baseMs = Date.parse(seededAt);
            const projectId = ProjectId.makeUnsafe("dst-corrupt-proj");
            const threadId = ThreadId.makeUnsafe("dst-corrupt-thread");
            let liveModel = createEmptyReadModel(seededAt);

            const apply = (command: OrchestrationCommand) =>
              Effect.gen(function* () {
                const decided = yield* decideOrchestrationCommand({
                  command,
                  readModel: liveModel,
                });
                const emitted = Array.isArray(decided) ? decided : [decided];
                for (const event of emitted) {
                  const persisted = yield* store.append(event);
                  liveModel = yield* projectEvent(liveModel, persisted);
                }
              });

            yield* apply({
              type: "project.create",
              commandId: CommandId.makeUnsafe("dst-corrupt-proj-cmd"),
              projectId,
              title: "Corrupt Rejection Project",
              workspaceRoot: "/tmp/dst-corrupt",
              defaultModelSelection: null,
              createdAt: seededAt,
            });
            yield* apply({
              type: "thread.create",
              commandId: CommandId.makeUnsafe("dst-corrupt-thread-cmd"),
              threadId,
              projectId,
              title: "Corrupt Rejection Thread",
              modelSelection: { provider: "codex", model: "gpt-5-codex" },
              interactionMode: "default",
              runtimeMode: "full-access",
              branch: null,
              worktreePath: null,
              createdAt: seededAt,
            });
            for (let index = 0; index < 24; index += 1) {
              const eventIso = new Date(baseMs + (index + 1) * 1_000).toISOString();
              const pad = "a".repeat(32);
              yield* apply({
                type: "thread.activity.append",
                commandId: CommandId.makeUnsafe(`dst-corrupt-act-${index}`),
                threadId,
                activity: {
                  id: EventId.makeUnsafe(`dst-corrupt-ev-${index}`),
                  tone: pick(rng, ["info", "tool"] as const),
                  kind: "tool.completed",
                  summary: `Corrupt invariance activity ${index}`,
                  payload: { index, nonce: nextInt(rng, 1000, 9999), pad },
                  turnId: null,
                  createdAt: eventIso,
                },
                createdAt: eventIso,
              });
            }

            const seedSnapshotPath = path.join(tempDir, "seed-corrupt-base.sqlite");
            yield* sql`VACUUM INTO ${seedSnapshotPath}`;
            const validSqliteBytes = yield* Effect.promise(() => fs.readFile(seedSnapshotPath));
            yield* Effect.promise(() => fs.unlink(seedSnapshotPath));

            // Append one additional uncheckpointed WAL frame after VACUUM INTO.
            yield* apply({
              type: "thread.meta.update",
              commandId: CommandId.makeUnsafe("dst-corrupt-post-vacuum"),
              threadId,
              title: "Corrupt Rejection Thread Final",
            });

            const walPath = `${dbPath}-wal`;
            const shmPath = `${dbPath}-shm`;
            const [expectedDbBytes, expectedWalBytes, expectedShmBytes] = yield* Effect.promise(
              () => Promise.all([fs.readFile(dbPath), fs.readFile(walPath), fs.readFile(shmPath)]),
            );
            assert.isAbove(expectedWalBytes.byteLength, 0);
            assert.isAbove(expectedShmBytes.byteLength, 0);

            const backupDir = migrationBackupDirectory(dbPath);
            const markerPath = migrationRecoveryMarkerPath(dbPath);
            const provenancePath = migrationBackupProvenancePath(dbPath);
            yield* Effect.promise(() => fs.mkdir(backupDir, { recursive: true, mode: 0o700 }));

            const sourceVersion = `v${LATEST_MIGRATION_ID - 1}`;
            const dbBasename = path.basename(dbPath);
            const btreeCorruptBytes = corruptSqliteBtreePayload(validSqliteBytes);

            const corruptCases = [
              {
                label: "corrupt-raw-sqlite",
                isGzip: false,
                verifyBtreeReadable: false,
                bytes: Buffer.from(`corrupt-sqlite-header-${"x".repeat(4096)}`, "utf8"),
              },
              {
                label: "btree-corrupt-sqlite",
                isGzip: false,
                verifyBtreeReadable: true,
                bytes: btreeCorruptBytes,
              },
              {
                label: "truncated-gzip",
                isGzip: true,
                verifyBtreeReadable: false,
                bytes: zlib.gzipSync(validSqliteBytes).subarray(0, 24),
              },
              {
                label: "gzip-wrapping-corrupt-sqlite",
                isGzip: true,
                verifyBtreeReadable: false,
                bytes: zlib.gzipSync(Buffer.from(`not-a-sqlite-db-${"y".repeat(4096)}`, "utf8")),
              },
            ] as const;

            for (const [index, testCase] of corruptCases.entries()) {
              const caseTimestamp = dstCompactTimestamp(baseMs + (index + 1) * 60_000);
              const caseUuid = dstDeterministicUuidV4(300 + index);
              const backupName = `${dbBasename}.pre-migration-${sourceVersion}-to-v${LATEST_MIGRATION_ID}-${caseTimestamp}-${caseUuid}.sqlite${testCase.isGzip ? ".gz" : ""}`;
              const backupPath = path.join(backupDir, backupName);

              yield* Effect.promise(async () => {
                await fs.writeFile(backupPath, testCase.bytes, { mode: 0o600 });
                if (testCase.verifyBtreeReadable) {
                  const probeDb = new DatabaseSync(backupPath, { readOnly: true });
                  try {
                    const migrationRow = probeDb
                      .prepare(
                        "SELECT migration_id FROM effect_sql_migrations WHERE migration_id = ?",
                      )
                      .get(LATEST_MIGRATION_ID) as { readonly migration_id: number } | undefined;
                    assert.equal(migrationRow?.migration_id, LATEST_MIGRATION_ID);
                    let integrityPassed = false;
                    try {
                      const integrityRows = probeDb
                        .prepare("PRAGMA integrity_check")
                        .all() as Array<{
                        readonly integrity_check: string;
                      }>;
                      integrityPassed =
                        integrityRows.length === 1 && integrityRows[0]?.integrity_check === "ok";
                    } catch {
                      integrityPassed = false;
                    }
                    assert.isFalse(integrityPassed);
                  } finally {
                    probeDb.close();
                  }
                }

                await fs.writeFile(
                  markerPath,
                  `${JSON.stringify(
                    {
                      version: 1,
                      databasePath: dbPath,
                      backupPath,
                      sourceVersion,
                      targetVersion: LATEST_MIGRATION_ID,
                      lineageDivergence: null,
                      phase: "migration-in-progress",
                      createdAt: seededAt,
                      resumeAttempts: 0,
                      restore: {
                        executable: "qooqi-restore-migration-backup",
                        arguments: [dbPath],
                      },
                      recovery:
                        "Stop every Qooqi process, then run the explicit migration-backup restore command for this database.",
                    },
                    null,
                    2,
                  )}\n`,
                  { mode: 0o600 },
                );
                await fs.writeFile(
                  provenancePath,
                  `${JSON.stringify(
                    {
                      version: 1,
                      databasePath: dbPath,
                      backupPath,
                      sourceVersion,
                      targetVersion: LATEST_MIGRATION_ID,
                      lineageDivergence: null,
                      phase: "migration-completed",
                      createdAt: seededAt,
                      completedAt: seededAt,
                    },
                    null,
                    2,
                  )}\n`,
                  { mode: 0o600 },
                );
              });

              const [expectedMarkerBytes, expectedProvenanceBytes] = yield* Effect.promise(() =>
                Promise.all([fs.readFile(markerPath), fs.readFile(provenancePath)]),
              );

              const restoreExit = yield* Effect.exit(restoreMarkedMigrationBackup(dbPath));
              assert.isTrue(Exit.isFailure(restoreExit), `${testCase.label}: restore must fail`);

              const schemaTooNew = yield* Effect.promise(() =>
                inspectCompletedMigrationBackupForSchemaTooNew(dbPath, {
                  databaseMigrationId: LATEST_MIGRATION_ID,
                  latestSupportedMigrationId: LATEST_MIGRATION_ID - 1,
                }),
              );
              assert.deepStrictEqual(schemaTooNew, {
                kind: "restore-unavailable",
                reason: "invalid-backup",
              });

              const [
                actualDbBytes,
                actualWalBytes,
                actualShmBytes,
                actualMarkerBytes,
                actualProvenanceBytes,
                tempEntries,
                backupEntries,
              ] = yield* Effect.promise(() =>
                Promise.all([
                  fs.readFile(dbPath),
                  fs.readFile(walPath),
                  fs.readFile(shmPath),
                  fs.readFile(markerPath),
                  fs.readFile(provenancePath),
                  fs.readdir(tempDir),
                  fs.readdir(backupDir),
                ]),
              );

              assert.equal(
                Buffer.compare(actualDbBytes, expectedDbBytes),
                0,
                `${testCase.label}: dbPath bytes changed`,
              );
              assert.equal(
                Buffer.compare(actualWalBytes, expectedWalBytes),
                0,
                `${testCase.label}: wal bytes changed`,
              );
              assert.equal(
                Buffer.compare(actualShmBytes, expectedShmBytes),
                0,
                `${testCase.label}: shm bytes changed`,
              );
              assert.equal(
                Buffer.compare(actualMarkerBytes, expectedMarkerBytes),
                0,
                `${testCase.label}: marker bytes changed`,
              );
              assert.equal(
                Buffer.compare(actualProvenanceBytes, expectedProvenanceBytes),
                0,
                `${testCase.label}: provenance bytes changed`,
              );
              assert.equal(
                (
                  JSON.parse(actualMarkerBytes.toString("utf8")) as {
                    readonly resumeAttempts: number;
                  }
                ).resumeAttempts,
                0,
              );

              assert.isFalse(
                tempEntries.some(
                  (name) => name.endsWith(".restore") || name.includes(".failed-migration-"),
                ),
                `${testCase.label}: leaked restore/failed-migration artifact`,
              );
              assert.isFalse(
                backupEntries.some((name) => name.endsWith(".partial")),
                `${testCase.label}: leaked partial artifact`,
              );

              yield* Effect.promise(() => fs.unlink(backupPath));
            }

            const allEvents = yield* Stream.runCollect(store.readAll()).pipe(
              Effect.map((chunk) => Array.from(chunk)),
            );
            let replayed = createEmptyReadModel(seededAt);
            for (const event of allEvents) {
              replayed = yield* projectEvent(replayed, event);
            }
            assert.deepStrictEqual(replayed, liveModel);

            const integrity = yield* sql<{
              readonly integrity_check: string;
            }>`PRAGMA integrity_check`;
            assert.deepStrictEqual(integrity, [{ integrity_check: "ok" }]);
            const fkViolations = yield* sql<Record<string, unknown>>`PRAGMA foreign_key_check`;
            assert.deepStrictEqual(fkViolations, []);
          }).pipe(Effect.provide(diskLayer));
        } finally {
          yield* Effect.promise(() => fs.rm(tempDir, { recursive: true, force: true }));
        }
      }),
  );
});
