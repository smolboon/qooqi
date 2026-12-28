import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as NodeSqliteClient from "./NodeSqliteClient.ts";
import {
  DEFAULT_EVENT_COMPACTION_INTERVAL_MS,
  DEFAULT_LOW_DISK_HEADROOM_BYTES,
  DEFAULT_LOW_DISK_WAL_WATERMARK_BYTES,
  DEFAULT_OPTIMIZE_INTERVAL_MS,
  DEFAULT_QUICK_CHECK_INTERVAL_MS,
  DEFAULT_WAL_WATERMARK_BYTES,
  SQLITE_EVENT_COMPACTION_DISABLE_ENV,
  SQLITE_LOW_DISK_HEADROOM_ENV,
  SQLITE_QUICK_CHECK_DISABLE_ENV,
  SQLITE_WAL_WATERMARK_ENV,
  planSqliteMaintenancePass,
  resolveSqliteMaintenancePolicy,
  runSqliteMaintenancePass,
  runSqliteShutdownMaintenance,
} from "./SqliteMaintenance.ts";

describe("SqliteMaintenance", () => {
  it("plans WAL watermark checkpoint even with zero freelist pages", () => {
    const policy = resolveSqliteMaintenancePolicy({});
    const plan = planSqliteMaintenancePass(
      {
        nowMs: 10_000,
        autoVacuumMode: 2,
        freePages: 0,
        freeBytes: 0,
        walBytes: DEFAULT_WAL_WATERMARK_BYTES,
        diskAvailableBytes: 20 * 1024 * 1024 * 1024,
      },
      { lastOptimizeAtMs: 10_000, lastQuickCheckAtMs: 10_000 },
      policy,
    );

    assert.isFalse(plan.lowDiskPressure);
    assert.equal(plan.incrementalVacuumPages, 0);
    assert.isTrue(plan.checkpointWal);
    assert.isFalse(plan.compressSettledBackups);
    assert.isFalse(plan.runOptimize);
    assert.isFalse(plan.runQuickCheck);
    assert.isTrue(plan.shrinkMemory);
  });

  it("escalates under low disk headroom to lower WAL threshold, larger vacuum cap, and backup compression", () => {
    const policy = resolveSqliteMaintenancePolicy({});
    const plan = planSqliteMaintenancePass(
      {
        nowMs: 100_000,
        autoVacuumMode: 2,
        freePages: 400,
        freeBytes: 400 * 4096,
        walBytes: DEFAULT_LOW_DISK_WAL_WATERMARK_BYTES,
        diskAvailableBytes: DEFAULT_LOW_DISK_HEADROOM_BYTES - 1,
      },
      { lastOptimizeAtMs: 100_000, lastQuickCheckAtMs: 100_000 },
      policy,
    );

    assert.isTrue(plan.lowDiskPressure);
    assert.equal(plan.effectiveWalWatermarkBytes, DEFAULT_LOW_DISK_WAL_WATERMARK_BYTES);
    assert.equal(plan.incrementalVacuumPages, 400);
    assert.isTrue(plan.checkpointWal);
    assert.isTrue(plan.compressSettledBackups);
    assert.isTrue(plan.runEventCompaction);
    assert.equal(plan.eventCompactionMaxChunks, 4);
    assert.equal(plan.eventCompactionRetainRecent, 500);
  });

  it("schedules online event compaction on interval and honors QOOQI_SQLITE_DISABLE_EVENT_COMPACTION", () => {
    const policy = resolveSqliteMaintenancePolicy({});
    const duePlan = planSqliteMaintenancePass(
      {
        nowMs: DEFAULT_EVENT_COMPACTION_INTERVAL_MS + 10_000,
        autoVacuumMode: 2,
        freePages: 0,
        freeBytes: 0,
        walBytes: 0,
        diskAvailableBytes: 50 * 1024 * 1024 * 1024,
      },
      { lastOptimizeAtMs: 0, lastQuickCheckAtMs: 0, lastEventCompactionAtMs: 0 },
      policy,
    );
    assert.isTrue(duePlan.runEventCompaction);
    assert.equal(duePlan.eventCompactionMaxChunks, 2);
    assert.equal(duePlan.eventCompactionRetainRecent, 1_000);

    const disabledPolicy = resolveSqliteMaintenancePolicy({
      [SQLITE_EVENT_COMPACTION_DISABLE_ENV]: "1",
    });
    const skippedPlan = planSqliteMaintenancePass(
      {
        nowMs: DEFAULT_EVENT_COMPACTION_INTERVAL_MS + 10_000,
        autoVacuumMode: 2,
        freePages: 0,
        freeBytes: 0,
        walBytes: 0,
        diskAvailableBytes: DEFAULT_LOW_DISK_HEADROOM_BYTES - 1,
      },
      { lastOptimizeAtMs: 0, lastQuickCheckAtMs: 0, lastEventCompactionAtMs: 0 },
      disabledPolicy,
    );
    assert.isFalse(skippedPlan.runEventCompaction);
  });

  it("schedules PRAGMA optimize and quick_check(1) on their respective intervals and honors env opt-outs", () => {
    const policy = resolveSqliteMaintenancePolicy({
      [SQLITE_WAL_WATERMARK_ENV]: String(8 * 1024 * 1024),
      [SQLITE_LOW_DISK_HEADROOM_ENV]: String(256 * 1024 * 1024),
    });
    assert.equal(policy.walWatermarkBytes, 8 * 1024 * 1024);
    assert.equal(policy.lowDiskHeadroomBytes, 256 * 1024 * 1024);

    const duePlan = planSqliteMaintenancePass(
      {
        nowMs: DEFAULT_QUICK_CHECK_INTERVAL_MS + 1,
        autoVacuumMode: 0,
        freePages: 1000,
        freeBytes: 4 * 1024 * 1024,
        walBytes: 0,
        diskAvailableBytes: 50 * 1024 * 1024 * 1024,
      },
      { lastOptimizeAtMs: 0, lastQuickCheckAtMs: 0 },
      policy,
    );
    assert.equal(duePlan.incrementalVacuumPages, 0);
    assert.isTrue(duePlan.runOptimize);
    assert.isTrue(duePlan.runQuickCheck);

    const disabledQuickCheckPolicy = resolveSqliteMaintenancePolicy({
      [SQLITE_QUICK_CHECK_DISABLE_ENV]: "1",
    });
    const skippedQuickCheckPlan = planSqliteMaintenancePass(
      {
        nowMs: DEFAULT_QUICK_CHECK_INTERVAL_MS + 1,
        autoVacuumMode: 2,
        freePages: 0,
        freeBytes: 0,
        walBytes: 0,
        diskAvailableBytes: 50 * 1024 * 1024 * 1024,
      },
      { lastOptimizeAtMs: DEFAULT_OPTIMIZE_INTERVAL_MS, lastQuickCheckAtMs: 0 },
      disabledQuickCheckPolicy,
    );
    assert.isFalse(skippedQuickCheckPlan.runQuickCheck);
  });

  it.effect(
    "executes WAL checkpoint, incremental vacuum, PRAGMA optimize, quick_check(1), and proactive backup compression on a real SQLite DB",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.promise(() =>
          fs.mkdtemp(path.join(os.tmpdir(), "qooqi-sqlite-maint-")),
        );
        const dbPath = path.join(tempDir, "state.sqlite");

        try {
          let backupCompressionCalls = 0;

          const result = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
            yield* sql`PRAGMA journal_mode = WAL;`;
            yield* sql`CREATE TABLE items (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);`;

            const payload = "x".repeat(4000);
            yield* sql.withTransaction(
              Effect.gen(function* () {
                for (let index = 0; index < 350; index += 1) {
                  yield* sql`INSERT INTO items (payload) VALUES (${payload})`;
                }
              }),
            );
            yield* sql`DELETE FROM items WHERE id <= 300;`;

            const policy = resolveSqliteMaintenancePolicy({});
            const now = DEFAULT_QUICK_CHECK_INTERVAL_MS + 5_000;

            return yield* runSqliteMaintenancePass(
              sql,
              dbPath,
              { lastOptimizeAtMs: 0, lastQuickCheckAtMs: 0 },
              {
                policy,
                nowMs: () => now,
                readWalBytes: async () => DEFAULT_WAL_WATERMARK_BYTES + 1024,
                readDiskAvailableBytes: async () => DEFAULT_LOW_DISK_HEADROOM_BYTES - 1024,
                compressSettledBackups: () =>
                  Effect.sync(() => {
                    backupCompressionCalls += 1;
                  }),
              },
            );
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

          assert.isTrue(result.report.lowDiskPressure);
          assert.isTrue(result.report.checkpointedWal);
          assert.isTrue(result.report.truncatedWal);
          assert.isAbove(result.report.vacuumedPages, 0);
          assert.isTrue(result.report.compressedBackups);
          assert.equal(backupCompressionCalls, 1);
          assert.isTrue(result.report.ranOptimize);
          assert.isTrue(result.report.ranQuickCheck);
          assert.equal(result.report.quickCheckOk, true);
          assert.equal(result.nextState.lastOptimizeAtMs, DEFAULT_QUICK_CHECK_INTERVAL_MS + 5_000);
          assert.equal(
            result.nextState.lastQuickCheckAtMs,
            DEFAULT_QUICK_CHECK_INTERVAL_MS + 5_000,
          );
          const walAfterStat = yield* Effect.promise(() =>
            fs.stat(`${dbPath}-wal`).catch(() => null),
          );
          if (walAfterStat !== null) {
            assert.equal(walAfterStat.size, 0);
          }
        } finally {
          yield* Effect.promise(() => fs.rm(tempDir, { recursive: true, force: true }));
        }
      }),
  );

  it.effect(
    "runs fail-safe shutdown PRAGMA optimize and PASSIVE WAL checkpoint on a real SQLite DB",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.promise(() =>
          fs.mkdtemp(path.join(os.tmpdir(), "qooqi-sqlite-shutdown-")),
        );
        const dbPath = path.join(tempDir, "state.sqlite");

        try {
          const report = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`PRAGMA journal_mode = WAL;`;
            yield* sql`CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);`;
            yield* sql`CREATE INDEX idx_notes_body ON notes (body);`;
            yield* sql`INSERT INTO notes (body) VALUES ('hello'), ('world');`;
            yield* sql`SELECT * FROM notes WHERE body = 'hello';`;

            return yield* runSqliteShutdownMaintenance(sql);
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

          assert.isTrue(report.ranOptimize);
          assert.isTrue(report.checkpointedWal);
          assert.isTrue(report.truncatedWal);
          assert.isAtLeast(report.durationMs, 0);
          const walAfterShutdown = yield* Effect.promise(() =>
            fs.stat(`${dbPath}-wal`).catch(() => null),
          );
          if (walAfterShutdown !== null) {
            assert.equal(walAfterShutdown.size, 0);
          }
        } finally {
          yield* Effect.promise(() => fs.rm(tempDir, { recursive: true, force: true }));
        }
      }),
  );
});
