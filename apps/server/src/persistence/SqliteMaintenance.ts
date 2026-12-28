import * as fs from "node:fs/promises";
import * as path from "node:path";

import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { compressSettledMigrationBackupsEffect } from "./MigrationBackup.ts";
import { compactOrchestrationEvents } from "./SqliteCompaction.ts";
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
export const DEFAULT_EVENT_COMPACTION_INTERVAL_MS = 6 * 60 * 60 * 1_000;
export const DEFAULT_EVENT_COMPACTION_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
export const DEFAULT_LOW_DISK_EVENT_COMPACTION_MIN_AGE_MS = 24 * 60 * 60 * 1_000;

export const SQLITE_WAL_WATERMARK_ENV = "QOOQI_SQLITE_WAL_WATERMARK_BYTES";
export const SQLITE_LOW_DISK_HEADROOM_ENV = "QOOQI_SQLITE_LOW_DISK_HEADROOM_BYTES";
export const SQLITE_QUICK_CHECK_DISABLE_ENV = "QOOQI_SQLITE_DISABLE_QUICK_CHECK";
export const SQLITE_EVENT_COMPACTION_DISABLE_ENV = "QOOQI_SQLITE_DISABLE_EVENT_COMPACTION";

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
  readonly eventCompactionIntervalMs: number;
  readonly eventCompactionEnabled: boolean;
  readonly eventCompactionMinAgeMs: number;
  readonly lowDiskEventCompactionMinAgeMs: number;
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
  readonly lastEventCompactionAtMs?: number | null | undefined;
}

export interface SqliteMaintenancePlan {
  readonly lowDiskPressure: boolean;
  readonly effectiveWalWatermarkBytes: number;
  readonly incrementalVacuumPages: number;
  readonly checkpointWal: boolean;
  readonly compressSettledBackups: boolean;
  readonly runEventCompaction: boolean;
  readonly eventCompactionMaxChunks: number;
  readonly eventCompactionMaxDurationMs: number;
  readonly eventCompactionRetainRecent: number;
  readonly eventCompactionOlderThanIso: string;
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
  readonly truncatedWal: boolean;
  readonly compressedBackups: boolean;
  readonly ranEventCompaction: boolean;
  readonly compactedEventRows: number;
  readonly compactedEventBytes: number;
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
    eventCompactionIntervalMs: DEFAULT_EVENT_COMPACTION_INTERVAL_MS,
    eventCompactionEnabled: !isTruthyFlag(env[SQLITE_EVENT_COMPACTION_DISABLE_ENV]),
    eventCompactionMinAgeMs: DEFAULT_EVENT_COMPACTION_MIN_AGE_MS,
    lowDiskEventCompactionMinAgeMs: DEFAULT_LOW_DISK_EVENT_COMPACTION_MIN_AGE_MS,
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

  const lastCompaction = state.lastEventCompactionAtMs ?? null;
  const compactionIntervalDue =
    policy.eventCompactionIntervalMs > 0 &&
    lastCompaction !== null &&
    snapshot.nowMs - lastCompaction >= policy.eventCompactionIntervalMs;
  const runEventCompaction =
    policy.eventCompactionEnabled && (lowDiskPressure || compactionIntervalDue);

  const minAgeMs = lowDiskPressure
    ? policy.lowDiskEventCompactionMinAgeMs
    : policy.eventCompactionMinAgeMs;
  const eventCompactionOlderThanIso = new Date(
    Math.max(0, snapshot.nowMs - minAgeMs),
  ).toISOString();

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
    runEventCompaction,
    eventCompactionMaxChunks: lowDiskPressure ? 4 : 2,
    eventCompactionMaxDurationMs: lowDiskPressure ? 100 : 50,
    eventCompactionRetainRecent: lowDiskPressure ? 500 : 1_000,
    eventCompactionOlderThanIso,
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
  readonly policy?: SqliteMaintenancePolicy | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly readWalBytes?: ((dbPath: string) => Promise<number>) | undefined;
  readonly readDiskAvailableBytes?: ((dbPath: string) => Promise<number | null>) | undefined;
  readonly compressSettledBackups?:
    | ((dbPath: string) => Effect.Effect<unknown, unknown>)
    | undefined;
  readonly eventCompactionRetainRecentOverride?: number | undefined;
}

interface WalCheckpointRow {
  readonly busy?: number;
  readonly log?: number;
  readonly checkpointed?: number;
}

const checkpointWalWithOptionalTruncate = (
  sql: SqlClient.SqlClient,
  truncateWhenUnblocked: boolean,
) =>
  Effect.gen(function* () {
    const passiveRows = yield* sql<WalCheckpointRow>`PRAGMA wal_checkpoint(PASSIVE)`;
    const passiveBusy = Number(passiveRows[0]?.busy ?? 1);
    const passiveLog = Number(passiveRows[0]?.log ?? -1);
    const passiveCheckpointed = Number(passiveRows[0]?.checkpointed ?? -1);
    // SQLite PASSIVE returns busy=0 even when an older reader pins uncheckpointed frames (checkpointed < log).
    const allWalFramesCheckpointed =
      passiveBusy === 0 && passiveLog >= 0 && passiveCheckpointed >= passiveLog;
    let truncatedWal = false;
    if (truncateWhenUnblocked && allWalFramesCheckpointed) {
      yield* sql<WalCheckpointRow>`PRAGMA wal_checkpoint(TRUNCATE)`.pipe(
        Effect.tap((truncateRows) =>
          Effect.sync(() => {
            const truncateBusy = Number(truncateRows[0]?.busy ?? 1);
            const truncateLog = Number(truncateRows[0]?.log ?? -1);
            if (truncateBusy === 0 && truncateLog === 0) {
              truncatedWal = true;
            }
          }),
        ),
        Effect.catch((cause) => Effect.logWarning("SQLite WAL truncate deferred", { cause })),
      );
    }
    return { truncatedWal };
  });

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

    const readFreelistState = () =>
      sql<{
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

    const [pragmaRow] = yield* readFreelistState();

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

    let ranEventCompaction = false;
    let compactedEventRows = 0;
    let compactedEventBytes = 0;
    let nextLastEventCompactionAtMs = state.lastEventCompactionAtMs ?? null;

    if (plan.runEventCompaction) {
      const [eventsTable] = yield* sql<{ readonly present: number }>`
        SELECT 1 AS present FROM sqlite_master
        WHERE type = 'table' AND name = 'orchestration_events'
        LIMIT 1
      `;
      if (eventsTable) {
        const compaction = yield* compactOrchestrationEvents({
          maxRowsPerChunk: 250,
          maxChunks: plan.eventCompactionMaxChunks,
          maxDurationMs: plan.eventCompactionMaxDurationMs,
          retainRecentEvents:
            options.eventCompactionRetainRecentOverride ?? plan.eventCompactionRetainRecent,
          olderThanIso: plan.eventCompactionOlderThanIso,
          compactedAtIso: new Date(startedAt).toISOString(),
        }).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.catch((cause) =>
            Effect.logWarning("Proactive orchestration_events compaction deferred", { cause }).pipe(
              Effect.as(null),
            ),
          ),
        );
        if (compaction !== null) {
          ranEventCompaction = true;
          compactedEventRows = compaction.compactedRows;
          compactedEventBytes = compaction.reclaimedBytes;
          nextLastEventCompactionAtMs = startedAt;
        }
      }
    }

    let vacuumPages = plan.incrementalVacuumPages;
    if (compactedEventRows > 0 && snapshot.autoVacuumMode === 2) {
      const [refreshed] = yield* readFreelistState();
      const refreshedFreeBytes = Number(refreshed?.freeBytes ?? 0);
      const refreshedFreePages = Number(refreshed?.freePages ?? 0);
      const threshold = plan.lowDiskPressure
        ? policy.lowDiskFreelistReclaimBytes
        : policy.freelistReclaimBytes;
      const cap = plan.lowDiskPressure
        ? policy.lowDiskIncrementalVacuumMaxPages
        : policy.incrementalVacuumMaxPages;
      if (refreshedFreeBytes >= threshold) {
        vacuumPages = Math.min(Math.max(0, Math.floor(refreshedFreePages)), cap);
      }
    }

    if (vacuumPages > 0) {
      // node:sqlite's Statement.run() only steps this zero-column PRAGMA once;
      // one-page statements keep the work bound identical under Node and Bun.
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let page = 0; page < vacuumPages; page += 1) {
            yield* sql`PRAGMA incremental_vacuum(1)`;
          }
        }),
      );
    }

    const shouldCheckpointWal = plan.checkpointWal || vacuumPages > 0 || compactedEventRows > 0;
    let truncatedWal = false;
    if (shouldCheckpointWal) {
      const checkpoint = yield* checkpointWalWithOptionalTruncate(sql, plan.lowDiskPressure);
      truncatedWal = checkpoint.truncatedWal;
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

    const walBytesAfter = shouldCheckpointWal
      ? yield* Effect.promise(() => readWalBytes(dbPath))
      : walBytesBefore;

    const report: SqliteMaintenanceReport = {
      lowDiskPressure: plan.lowDiskPressure,
      diskAvailableBytes,
      freeBytesBefore: snapshot.freeBytes,
      walBytesBefore,
      walBytesAfter,
      vacuumedPages: vacuumPages,
      checkpointedWal: shouldCheckpointWal,
      truncatedWal,
      compressedBackups,
      ranEventCompaction,
      compactedEventRows,
      compactedEventBytes,
      ranOptimize: plan.runOptimize,
      ranQuickCheck: plan.runQuickCheck,
      quickCheckOk,
      durationMs: Math.max(0, nowMs() - startedAt),
    };

    const nextState: SqliteMaintenanceState = {
      lastOptimizeAtMs: nextLastOptimizeAtMs,
      lastQuickCheckAtMs: nextLastQuickCheckAtMs,
      lastEventCompactionAtMs: nextLastEventCompactionAtMs,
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
      lastEventCompactionAtMs: initialNow,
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

export interface SqliteShutdownMaintenanceReport {
  readonly ranOptimize: boolean;
  readonly checkpointedWal: boolean;
  readonly truncatedWal: boolean;
  readonly durationMs: number;
}

export const runSqliteShutdownMaintenance = (
  sql: SqlClient.SqlClient,
  options: { readonly nowMs?: (() => number) | undefined } = {},
) =>
  Effect.gen(function* () {
    const nowMs = options.nowMs ?? (() => Date.now());
    const startedAt = nowMs();
    let ranOptimize = false;
    let checkpointedWal = false;
    let truncatedWal = false;

    yield* sql`PRAGMA optimize`.pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          ranOptimize = true;
        }),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("SQLite shutdown PRAGMA optimize deferred", { cause }),
      ),
    );

    yield* checkpointWalWithOptionalTruncate(sql, true).pipe(
      Effect.tap((outcome) =>
        Effect.sync(() => {
          checkpointedWal = true;
          truncatedWal = outcome.truncatedWal;
        }),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("SQLite shutdown WAL checkpoint deferred", { cause }),
      ),
    );

    yield* shrinkSqliteMemory(sql).pipe(Effect.catch(() => Effect.void));

    return {
      ranOptimize,
      checkpointedWal,
      truncatedWal,
      durationMs: Math.max(0, nowMs() - startedAt),
    } satisfies SqliteShutdownMaintenanceReport;
  });
