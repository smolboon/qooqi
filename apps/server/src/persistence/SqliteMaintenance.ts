import * as fs from "node:fs/promises";
import * as path from "node:path";

import { Effect } from "effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { compressSettledMigrationBackupsEffect } from "./MigrationBackup.ts";
import { shrinkSqliteMemory } from "./SqliteReclamation.ts";

export const DEFAULT_MAINTENANCE_INTERVAL_MS = 5 * 60 * 1_000;
export const DEFAULT_WAL_WATERMARK_BYTES = 16 * 1024 * 1024;
export const DEFAULT_LOW_DISK_WAL_WATERMARK_BYTES = 4 * 1024 * 1024;
export const DEFAULT_LOW_DISK_HEADROOM_BYTES = 512 * 1024 * 1024;
export const DEFAULT_FREELIST_RECLAIM_BYTES = 1024 * 1024;
export const DEFAULT_LOW_DISK_FREELIST_RECLAIM_BYTES = 256 * 1024;
export const DEFAULT_INCREMENTAL_VACUUM_MAX_PAGES = 256;
export const DEFAULT_LOW_DISK_INCREMENTAL_VACUUM_MAX_PAGES = 512;
export const DEFAULT_OPTIMIZE_INTERVAL_MS = 60 * 60 * 1_000;
export const DEFAULT_QUICK_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1_000;

export const SQLITE_WAL_WATERMARK_ENV = "QOOQI_SQLITE_WAL_WATERMARK_BYTES";
export const SQLITE_LOW_DISK_HEADROOM_ENV = "QOOQI_SQLITE_LOW_DISK_HEADROOM_BYTES";
export const SQLITE_QUICK_CHECK_DISABLE_ENV = "QOOQI_SQLITE_DISABLE_QUICK_CHECK";

export interface SqliteMaintenancePolicy {
  readonly intervalMs: number;
  readonly walWatermarkBytes: number;
  readonly lowDiskWalWatermarkBytes: number;
  readonly lowDiskHeadroomBytes: number;
  readonly freelistReclaimBytes: number;
  readonly lowDiskFreelistReclaimBytes: number;
  readonly incrementalVacuumMaxPages: number;
  readonly lowDiskIncrementalVacuumMaxPages: number;
  readonly optimizeIntervalMs: number;
  readonly quickCheckIntervalMs: number;
  readonly quickCheckEnabled: boolean;
}

export interface SqliteMaintenanceSnapshot {
  readonly nowMs: number;
  readonly autoVacuumMode: number;
  readonly freePages: number;
  readonly freeBytes: number;
  readonly walBytes: number;
  readonly diskAvailableBytes: number | null;
}

export interface SqliteMaintenanceState {
  readonly lastOptimizeAtMs: number | null;
  readonly lastQuickCheckAtMs: number | null;
}

export interface SqliteMaintenancePlan {
  readonly lowDiskPressure: boolean;
  readonly effectiveWalWatermarkBytes: number;
  readonly incrementalVacuumPages: number;
  readonly checkpointWal: boolean;
  readonly compressSettledBackups: boolean;
  readonly runOptimize: boolean;
  readonly runQuickCheck: boolean;
  readonly shrinkMemory: boolean;
}

export interface SqliteMaintenanceReport {
  readonly lowDiskPressure: boolean;
  readonly diskAvailableBytes: number | null;
  readonly freeBytesBefore: number;
  readonly walBytesBefore: number;
  readonly walBytesAfter: number;
  readonly vacuumedPages: number;
  readonly checkpointedWal: boolean;
  readonly compressedBackups: boolean;
  readonly ranOptimize: boolean;
  readonly ranQuickCheck: boolean;
  readonly quickCheckOk: boolean | null;
  readonly durationMs: number;
}

function parsePositiveIntEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  fallback: number,
  minValue: number,
): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < minValue) return fallback;
  return Math.floor(parsed);
}

function isTruthyFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

export function resolveSqliteMaintenancePolicy(
  env: Readonly<Record<string, string | undefined>> = process.env,
): SqliteMaintenancePolicy {
  const walWatermarkBytes = parsePositiveIntEnv(
    env,
    SQLITE_WAL_WATERMARK_ENV,
    DEFAULT_WAL_WATERMARK_BYTES,
    64 * 1024,
  );
  return {
    intervalMs: DEFAULT_MAINTENANCE_INTERVAL_MS,
    walWatermarkBytes,
    lowDiskWalWatermarkBytes: Math.min(walWatermarkBytes, DEFAULT_LOW_DISK_WAL_WATERMARK_BYTES),
    lowDiskHeadroomBytes: parsePositiveIntEnv(
      env,
      SQLITE_LOW_DISK_HEADROOM_ENV,
      DEFAULT_LOW_DISK_HEADROOM_BYTES,
      1024 * 1024,
    ),
    freelistReclaimBytes: DEFAULT_FREELIST_RECLAIM_BYTES,
    lowDiskFreelistReclaimBytes: DEFAULT_LOW_DISK_FREELIST_RECLAIM_BYTES,
    incrementalVacuumMaxPages: DEFAULT_INCREMENTAL_VACUUM_MAX_PAGES,
    lowDiskIncrementalVacuumMaxPages: DEFAULT_LOW_DISK_INCREMENTAL_VACUUM_MAX_PAGES,
    optimizeIntervalMs: DEFAULT_OPTIMIZE_INTERVAL_MS,
    quickCheckIntervalMs: DEFAULT_QUICK_CHECK_INTERVAL_MS,
    quickCheckEnabled: !isTruthyFlag(env[SQLITE_QUICK_CHECK_DISABLE_ENV]),
  };
}

export function planSqliteMaintenancePass(
  snapshot: SqliteMaintenanceSnapshot,
  state: SqliteMaintenanceState,
  policy: SqliteMaintenancePolicy,
): SqliteMaintenancePlan {
  const lowDiskPressure =
    snapshot.diskAvailableBytes !== null &&
    Number.isFinite(snapshot.diskAvailableBytes) &&
    snapshot.diskAvailableBytes < policy.lowDiskHeadroomBytes;

  const effectiveWalWatermarkBytes = lowDiskPressure
    ? Math.min(policy.walWatermarkBytes, policy.lowDiskWalWatermarkBytes)
    : policy.walWatermarkBytes;

  const freelistThreshold = lowDiskPressure
    ? policy.lowDiskFreelistReclaimBytes
    : policy.freelistReclaimBytes;

  const maxVacuumPages = lowDiskPressure
    ? policy.lowDiskIncrementalVacuumMaxPages
    : policy.incrementalVacuumMaxPages;

  const incrementalVacuumPages =
    snapshot.autoVacuumMode === 2 && snapshot.freeBytes >= freelistThreshold
      ? Math.min(Math.max(0, Math.floor(snapshot.freePages)), maxVacuumPages)
      : 0;

  const checkpointWal =
    incrementalVacuumPages > 0 || snapshot.walBytes >= effectiveWalWatermarkBytes;

  const runOptimize =
    policy.optimizeIntervalMs > 0 &&
    state.lastOptimizeAtMs !== null &&
    snapshot.nowMs - state.lastOptimizeAtMs >= policy.optimizeIntervalMs;

  const runQuickCheck =
    policy.quickCheckEnabled &&
    policy.quickCheckIntervalMs > 0 &&
    state.lastQuickCheckAtMs !== null &&
    snapshot.nowMs - state.lastQuickCheckAtMs >= policy.quickCheckIntervalMs;

  return {
    lowDiskPressure,
    effectiveWalWatermarkBytes,
    incrementalVacuumPages,
    checkpointWal,
    compressSettledBackups: lowDiskPressure,
    runOptimize,
    runQuickCheck,
    shrinkMemory: true,
  };
}

async function defaultReadWalBytes(dbPath: string): Promise<number> {
  try {
    const stat = await fs.stat(`${dbPath}-wal`);
    return Number.isFinite(stat.size) && stat.size > 0 ? stat.size : 0;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return 0;
    return 0;
  }
}

async function defaultReadDiskAvailableBytes(dbPath: string): Promise<number | null> {
  try {
    const stat = await fs.statfs(path.dirname(dbPath));
    const available = Number(stat.bavail) * Number(stat.bsize);
    return Number.isFinite(available) && available >= 0 ? available : null;
  } catch {
    return null;
  }
}

export interface RunSqliteMaintenancePassOptions {
  readonly policy?: SqliteMaintenancePolicy;
  readonly nowMs?: () => number;
  readonly readWalBytes?: (dbPath: string) => Promise<number>;
  readonly readDiskAvailableBytes?: (dbPath: string) => Promise<number | null>;
  readonly compressSettledBackups?: (dbPath: string) => Effect.Effect<unknown, unknown>;
}

export const runSqliteMaintenancePass = (
  sql: SqlClient.SqlClient,
  dbPath: string,
  state: SqliteMaintenanceState,
  options: RunSqliteMaintenancePassOptions = {},
) =>
  Effect.gen(function* () {
    const policy = options.policy ?? resolveSqliteMaintenancePolicy();
    const nowMs = options.nowMs ?? (() => Date.now());
    const readWalBytes = options.readWalBytes ?? defaultReadWalBytes;
    const readDiskAvailableBytes = options.readDiskAvailableBytes ?? defaultReadDiskAvailableBytes;
    const compressBackups =
      options.compressSettledBackups ??
      ((targetDbPath: string) => compressSettledMigrationBackupsEffect(targetDbPath));

    const startedAt = nowMs();

    const [pragmaRow] = yield* sql<{
      readonly autoVacuum: number;
      readonly freePages: number;
      readonly freeBytes: number;
    }>`
      SELECT
        auto_vacuum AS "autoVacuum",
        freelist_count AS "freePages",
        freelist_count * page_size AS "freeBytes"
      FROM pragma_auto_vacuum(), pragma_freelist_count(), pragma_page_size()
    `;

    const [walBytesBefore, diskAvailableBytes] = yield* Effect.promise(() =>
      Promise.all([readWalBytes(dbPath), readDiskAvailableBytes(dbPath)]),
    );

    const snapshot: SqliteMaintenanceSnapshot = {
      nowMs: startedAt,
      autoVacuumMode: Number(pragmaRow?.autoVacuum ?? 0),
      freePages: Number(pragmaRow?.freePages ?? 0),
      freeBytes: Number(pragmaRow?.freeBytes ?? 0),
      walBytes: walBytesBefore,
      diskAvailableBytes,
    };

    const plan = planSqliteMaintenancePass(snapshot, state, policy);

    if (plan.lowDiskPressure) {
      yield* Effect.logWarning("SQLite low disk headroom detected", {
        event: "sqlite_low_disk_headroom",
        dbPath,
        diskAvailableBytes,
        thresholdBytes: policy.lowDiskHeadroomBytes,
        walBytes: walBytesBefore,
        freeBytes: snapshot.freeBytes,
      });
    }

    let compressedBackups = false;
    if (plan.compressSettledBackups) {
      yield* compressBackups(dbPath).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            compressedBackups = true;
          }),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("Proactive migration backup compression deferred", { cause }),
        ),
      );
    }

    if (plan.incrementalVacuumPages > 0) {
      // node:sqlite's Statement.run() only steps this zero-column PRAGMA once;
      // one-page statements keep the work bound identical under Node and Bun.
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let page = 0; page < plan.incrementalVacuumPages; page += 1) {
            yield* sql`PRAGMA incremental_vacuum(1)`;
          }
        }),
      );
    }

    if (plan.checkpointWal) {
      yield* sql`PRAGMA wal_checkpoint(PASSIVE)`;
    }

    let nextLastOptimizeAtMs = state.lastOptimizeAtMs;
    if (plan.runOptimize) {
      yield* sql`PRAGMA optimize`;
      nextLastOptimizeAtMs = startedAt;
    }

    let nextLastQuickCheckAtMs = state.lastQuickCheckAtMs;
    let quickCheckOk: boolean | null = null;
    if (plan.runQuickCheck) {
      const checkRows = yield* sql<Record<string, unknown>>`PRAGMA quick_check(1)`;
      quickCheckOk =
        checkRows.length === 1 &&
        checkRows[0] !== undefined &&
        Object.values(checkRows[0]).includes("ok");
      nextLastQuickCheckAtMs = startedAt;
      if (!quickCheckOk) {
        yield* Effect.logError("SQLite periodic quick_check reported an anomaly", {
          event: "sqlite_quick_check_anomaly",
          dbPath,
          rows: checkRows,
        });
      }
    }

    if (plan.shrinkMemory) {
      yield* shrinkSqliteMemory(sql);
    }

    const walBytesAfter = plan.checkpointWal
      ? yield* Effect.promise(() => readWalBytes(dbPath))
      : walBytesBefore;

    const report: SqliteMaintenanceReport = {
      lowDiskPressure: plan.lowDiskPressure,
      diskAvailableBytes,
      freeBytesBefore: snapshot.freeBytes,
      walBytesBefore,
      walBytesAfter,
      vacuumedPages: plan.incrementalVacuumPages,
      checkpointedWal: plan.checkpointWal,
      compressedBackups,
      ranOptimize: plan.runOptimize,
      ranQuickCheck: plan.runQuickCheck,
      quickCheckOk,
      durationMs: Math.max(0, nowMs() - startedAt),
    };

    const nextState: SqliteMaintenanceState = {
      lastOptimizeAtMs: nextLastOptimizeAtMs,
      lastQuickCheckAtMs: nextLastQuickCheckAtMs,
    };

    return { report, nextState };
  });

export const startSqliteMaintenanceAutopilot = (
  sql: SqlClient.SqlClient,
  dbPath: string,
  options: RunSqliteMaintenancePassOptions = {},
) =>
  Effect.gen(function* () {
    const policy = options.policy ?? resolveSqliteMaintenancePolicy();
    const nowMs = options.nowMs ?? (() => Date.now());
    const initialNow = nowMs();
    let state: SqliteMaintenanceState = {
      lastOptimizeAtMs: initialNow,
      lastQuickCheckAtMs: initialNow,
    };

    while (true) {
      yield* Effect.sleep(`${policy.intervalMs} millis`);
      const outcome = yield* runSqliteMaintenancePass(sql, dbPath, state, {
        ...options,
        policy,
        nowMs,
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("SQLite maintenance pass deferred", { cause }).pipe(Effect.as(null)),
        ),
      );
      if (outcome !== null) {
        state = outcome.nextState;
      }
    }
  });
