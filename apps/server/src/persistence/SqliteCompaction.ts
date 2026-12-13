import * as fs from "node:fs/promises";
import * as path from "node:path";

import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runProcess } from "../processRunner.ts";
import {
  PRIVATE_FILE_MODE,
  sameFileIdentity,
  syncDirectoryEntry,
  syncRegularFile,
} from "../privatePathPermissions.ts";
import {
  acquireDatabaseLifecycleLock,
  releaseDatabaseLifecycleLock,
} from "./DatabaseLifecycleLock.ts";
import { requireNoPendingMigrationRecovery } from "./MigrationBackup.ts";
import { PROVIDER_COMMAND_REACTOR_CONSUMER } from "./Services/OrchestrationEventDeliveries.ts";
import { withSqliteTransientWriteRetry } from "./SqliteTransientRetry.ts";

// The child only builds and verifies a copy. The lock-owning parent alone may
// install it, so killing the command cannot leave an orphan child replacing data.
const compactCopySource = String.raw`
const fs = await import("node:fs/promises");
const path = await import("node:path");
const { DatabaseSync } = await import("node:sqlite");
const [sourcePath, destinationPath] = process.argv.slice(1);
let source;
let destination;
let result;
try {
  const before = await fs.lstat(sourcePath);
  if (!before.isFile() || before.isSymbolicLink()) throw new Error("Database is not a regular file");
  source = new DatabaseSync(sourcePath);
  source.exec("PRAGMA busy_timeout=100;");
  // Open/recover WAL in NORMAL mode first so SQLite owns any stale SHM. Going
  // EXCLUSIVE before the first WAL read bypasses it and leaves the old file.
  if (source.prepare("PRAGMA journal_mode=DELETE").get().journal_mode !== "delete") {
    throw new Error("Database WAL could not be retired; stop every process using it");
  }
  source.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;");
  const pages = source.prepare("PRAGMA page_count").get().page_count;
  const free = source.prepare("PRAGMA freelist_count").get().freelist_count;
  const pageSize = source.prepare("PRAGMA page_size").get().page_size;
  const mode = source.prepare("PRAGMA auto_vacuum").get().auto_vacuum;
  const liveBytes = (pages - free) * pageSize;
  // VACUUM INTO only needs a compact output, not a second full-size journal.
  // This is an admission estimate: SQLite still handles disk-full atomically.
  const required = Math.ceil(liveBytes * 1.25) + 64 * 1024 * 1024;
  const disk = await fs.statfs(path.dirname(sourcePath));
  const available = Number(disk.bavail) * Number(disk.bsize);
  if (!Number.isSafeInteger(required) || required < 0 || !Number.isFinite(available) || available < required) {
    throw new Error("Insufficient free space for a compact copy: requires approximately " + required + " bytes; available " + available + " bytes. Free space on this volume before retrying.");
  }
  const checkpoint = source.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  if (checkpoint.busy !== 0) throw new Error("Database WAL is busy; stop every process using it");
  const metadata = source.prepare("SELECT user_version, application_id FROM pragma_user_version(), pragma_application_id()").get();
  const tables = source.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  const counts = tables.map(({name}) => [name, source.prepare('SELECT count(*) AS count FROM "' + name.replaceAll('"','""') + '"').get().count]);
  if (mode === 0) source.exec("PRAGMA auto_vacuum=INCREMENTAL;");
  source.exec("PRAGMA synchronous=FULL;");
  source.prepare("VACUUM INTO ?").run(destinationPath);
  destination = new DatabaseSync(destinationPath, { readOnly: true });
  const checks = destination.prepare("PRAGMA integrity_check").all();
  if (checks.length !== 1 || checks[0].integrity_check !== "ok") throw new Error("Compact copy failed integrity_check");
  const copiedMetadata = destination.prepare("SELECT user_version, application_id FROM pragma_user_version(), pragma_application_id()").get();
  if (JSON.stringify(metadata) !== JSON.stringify(copiedMetadata)) throw new Error("Compact copy changed database metadata");
  if (destination.prepare("PRAGMA auto_vacuum").get().auto_vacuum !== (mode || 2)) throw new Error("Compact copy has an unexpected auto_vacuum policy");
  for (const [name, count] of counts) {
    if (destination.prepare('SELECT count(*) AS count FROM "' + name.replaceAll('"','""') + '"').get().count !== count) {
      throw new Error("Compact copy changed a table row count");
    }
  }
  destination.close();
  destination = undefined;
  source.close();
  source = undefined;
  const after = await fs.lstat(sourcePath);
  if (before.dev !== after.dev || before.ino !== after.ino) throw new Error("Database identity changed during compaction");
  result = { beforeBytes: after.size, afterBytes: (await fs.stat(destinationPath)).size, source: { dev: after.dev, ino: after.ino, size: after.size, mtimeMs: after.mtimeMs, ctimeMs: after.ctimeMs } };
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  destination?.close();
  source?.close();
}
if (result) console.log(JSON.stringify(result));
`;

export type SqliteCompactionResult = {
  readonly beforeBytes: number;
  readonly afterBytes: number;
};

/** Explicit offline maintenance. Never called from startup or normal shutdown. */
export const compactSqliteDatabase = (dbPath: string, signal?: AbortSignal) =>
  Effect.gen(function* () {
    let installed: SqliteCompactionResult | undefined;
    if (!path.isAbsolute(dbPath))
      return yield* Effect.fail(new Error("Database path must be absolute"));
    const sourceStat = yield* Effect.tryPromise(() => fs.lstat(dbPath));
    if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
      return yield* Effect.fail(new Error("Database is not a regular file"));
    }
    return yield* Effect.acquireUseRelease(
      acquireDatabaseLifecycleLock(dbPath),
      (lock) =>
        Effect.gen(function* () {
          yield* requireNoPendingMigrationRecovery(lock.dbPath);
          return yield* Effect.tryPromise({
            try: async () => {
              signal?.throwIfAborted();
              // The existing lifecycle-lock reaper removes this private copy if its
              // owning process crashes. No unowned directory or backup is swept.
              const copyPath = path.join(lock.lockPath, "compact.sqlite");
              const copy = await fs.open(copyPath, "wx", PRIVATE_FILE_MODE);
              const copyStat = await copy.stat();
              await copy.close();
              const { stdout, stderr, code, timedOut } = await runProcess(
                process.execPath,
                ["--input-type=module", "-e", compactCopySource, lock.dbPath, copyPath],
                {
                  timeoutMs: 15 * 60 * 1000,
                  maxBufferBytes: 8192,
                  outputMode: "truncate",
                  signal,
                  allowNonZeroExit: true,
                  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
                },
              );
              if (timedOut || code !== 0)
                throw new Error(
                  stderr.trim() ||
                    "Compact copy process did not complete within its 15-minute deadline",
                );
              const result = JSON.parse(stdout) as SqliteCompactionResult & {
                source: {
                  dev: number;
                  ino: number;
                  size: number;
                  mtimeMs: number;
                  ctimeMs: number;
                };
              };
              const current = await fs.lstat(lock.dbPath);
              const candidate = await fs.lstat(copyPath);
              if (
                !current.isFile() ||
                current.isSymbolicLink() ||
                !candidate.isFile() ||
                candidate.isSymbolicLink() ||
                !sameFileIdentity(sourceStat, current) ||
                !sameFileIdentity(result.source, current) ||
                !sameFileIdentity(copyStat, candidate) ||
                current.size !== result.source.size ||
                current.mtimeMs !== result.source.mtimeMs ||
                current.ctimeMs !== result.source.ctimeMs ||
                result.beforeBytes !== current.size ||
                result.afterBytes !== candidate.size
              )
                throw new Error("Database or compact copy changed before installation");
              // Never attach an old WAL/journal to a replacement database, and never
              // delete sidecars to make this check pass. SQLite must close them itself.
              for (const suffix of ["-wal", "-shm", "-journal"]) {
                try {
                  await fs.lstat(`${lock.dbPath}${suffix}`);
                } catch (cause) {
                  if ((cause as NodeJS.ErrnoException).code === "ENOENT") continue;
                  throw cause;
                }
                throw new Error(
                  "Database sidecar remains; stop every process using it before retrying",
                );
              }
              await syncRegularFile(copyPath);
              await syncDirectoryEntry(lock.lockPath);
              signal?.throwIfAborted();
              // Atomic same-volume rename is the commit point. Both files are closed
              // and the copy is durable first; interruption leaves either valid file.
              await fs.rename(copyPath, lock.dbPath);
              installed = { beforeBytes: result.beforeBytes, afterBytes: result.afterBytes };
              await syncDirectoryEntry(path.dirname(lock.dbPath));
              return installed;
            },
            catch: (cause) => cause,
          });
        }),
      releaseDatabaseLifecycleLock,
    ).pipe(
      Effect.catch((cause) =>
        installed
          ? Effect.fail(
              new Error(
                `Compact database installed (${installed.beforeBytes} → ${installed.afterBytes} bytes), but final durability or lock cleanup could not be confirmed. Keep Qooqi closed and inspect the database before retrying. ${cause instanceof Error ? cause.message : String(cause)}`,
              ),
            )
          : Effect.fail(cause),
      ),
    );
  }).pipe(Effect.uninterruptible);

// =============================================================================
// Bounded, Indexed In-Place `orchestration_events` Payload Compaction
// =============================================================================

export const ORCHESTRATION_EVENT_COMPACTION_INDEX_NAME = "idx_orch_events_activity_compaction";

/**
 * Matches the partial index predicate in `158_OrchestrationEventCompactionIndex.ts`.
 * Every compaction lookup enforces `length(payload_json) >= 4096` so SQLite uses
 * `idx_orch_events_activity_compaction` instead of scanning `orchestration_events`.
 */
export const MIN_INDEXED_COMPACTION_PAYLOAD_BYTES = 4096;

/**
 * High-volume tool/command/diagnostic activity kinds whose bulky `activity.payload`
 * blobs (raw tool diffs, stdout/stderr captures, diagnostic dumps) can be safely
 * compacted in place once projected and outside the recent retention window.
 */
export const DEFAULT_COMPACTABLE_ACTIVITY_KINDS: ReadonlyArray<string> = [
  "tool.started",
  "tool.updated",
  "tool.completed",
  "command.output",
  "runtime.diagnostic",
  "runtime.info",
];

/**
 * Activity kinds that carry durable accounting, approval/user-input settlement,
 * checkpoint lifecycle, task tracking, Studio outputs, Mates workflow cards,
 * or quota/rate-limit state. These are unconditionally excluded from compaction
 * even if a caller passes a custom kind list.
 */
export const PROTECTED_COMPACTION_ACTIVITY_KINDS: ReadonlySet<string> = new Set([
  "turn.completed",
  "approval.requested",
  "approval.resolved",
  "provider.approval.respond.failed",
  "user-input.requested",
  "user-input.resolved",
  "provider.user-input.respond.failed",
  "checkpoint.baseline.skipped",
  "checkpoint.captured",
  "checkpoint.revert.failed",
  "checkpoint.revert.completed",
  "task.started",
  "task.updated",
  "task.progress",
  "task.completed",
  "turn.tasks.updated",
  "context-window.updated",
  "account.rate-limits.updated",
  "account.rate-limited",
  "runtime.warning",
  "studio.outputs.captured",
  "mates.card",
  "mates.card.resolved",
  "mates.delegation",
  "mates.report",
  "mates.control",
  "mate-rule.allowed",
]);

/**
 * Tool completion item types whose payload carries durable user artifacts
 * (file-change paths, generated images) queried by Studio/snapshot readers.
 */
const PROTECTED_TOOL_COMPLETION_ITEM_TYPES: ReadonlySet<string> = new Set([
  "file_change",
  "image_generation",
]);

/**
 * Every projector cursor that must exist and advance before older events can
 * be compacted in place. Matches `ORCHESTRATION_PROJECTOR_NAMES` in
 * `ProjectionPipeline.ts`.
 */
export const REQUIRED_COMPACTION_PROJECTORS: ReadonlyArray<string> = [
  "projection.hot",
  "projection.projects",
  "projection.threads",
  "projection.thread-shell-summaries",
  "projection.thread-messages",
  "projection.thread-proposed-plans",
  "projection.thread-activities",
  "projection.thread-sessions",
  "projection.thread-turns",
  "projection.checkpoints",
  "projection.pending-approvals",
];

/**
 * Global advancing domain-event consumer cursors in `orchestration_consumer_state`.
 * Static/FK-parent rows (`checkpoint-reactor.runtime-outcomes.v1`, adoption cuts)
 * and per-thread rows (`provider-command-reactor.thread-processed.v1:*`) are
 * deliberately excluded so they never pin compaction at sequence 0.
 */
export const REQUIRED_GLOBAL_COMPACTION_CONSUMERS: ReadonlyArray<string> = [
  PROVIDER_COMMAND_REACTOR_CONSUMER,
];

export const OPTIONAL_GLOBAL_COMPACTION_CONSUMERS: ReadonlyArray<string> = [
  "checkpoint-reactor.domain.v1",
];

const DEFAULT_COMPACTION_ROWS_PER_CHUNK = 250;
const MAX_COMPACTION_ROWS_PER_CHUNK = 5_000;
const DEFAULT_COMPACTION_MAX_DURATION_MS = 100;
const DEFAULT_RETAIN_RECENT_EVENTS = 1_000;

export interface CompactOrchestrationEventsOptions {
  /** Maximum candidate rows inspected per chunk (default 250, clamped to 1..5000). */
  readonly maxRowsPerChunk?: number | undefined;
  /** Soft wall-clock budget per invocation in milliseconds (default 100ms). */
  readonly maxDurationMs?: number | undefined;
  /** Optional cap on the number of chunks processed in a single invocation. */
  readonly maxChunks?: number | undefined;
  /** Keep the newest N global sequence slots untouched (default 1000). */
  readonly retainRecentEvents?: number | undefined;
  /** Minimum `payload_json` byte length eligible for compaction (clamped >= 4096). */
  readonly minPayloadBytes?: number | undefined;
  /** Resume cursor: only inspect rows with `sequence > startAfterSequence`. */
  readonly startAfterSequence?: number | undefined;
  /** Optional explicit upper bound on sequence (combined with cursor/retention fences). */
  readonly maxSequenceInclusive?: number | undefined;
  /** Optional ISO-8601 cutoff: only compact events with `occurred_at < olderThanIso`. */
  readonly olderThanIso?: string | undefined;
  /** Activity kinds allowed to compact (protected kinds are always excluded). */
  readonly compactableActivityKinds?: ReadonlyArray<string> | undefined;
  /** Override timestamp written to compacted tombstones (defaults to now). */
  readonly compactedAtIso?: string | undefined;
  /** Injectable monotonic clock in milliseconds for deterministic tests. */
  readonly nowMs?: (() => number) | undefined;
}

export interface OrchestrationEventsCompactionResult {
  readonly chunksProcessed: number;
  readonly scannedRows: number;
  readonly compactedRows: number;
  readonly skippedRows: number;
  readonly reclaimedBytes: number;
  readonly safeMaxSequence: number;
  readonly lastScannedSequence: number;
  readonly hasMore: boolean;
  readonly stoppedReason: "completed" | "duration-budget" | "chunk-limit" | "nothing-eligible";
  readonly durationMs: number;
}

export interface SelectCompactableEventsQueryInput {
  readonly afterSequence: number;
  readonly maxSequenceInclusive: number;
  readonly minPayloadBytes: number;
  readonly limit: number;
}

/**
 * Builds the indexed chunk-selection query for `orchestration_events` compaction.
 * Exported so unit tests can pin `EXPLAIN QUERY PLAN` directly against the exact
 * SQL executed in production and verify `idx_orch_events_activity_compaction` usage.
 */
export const buildSelectCompactableOrchestrationEventsQuery = (
  sql: SqlClient.SqlClient,
  input: SelectCompactableEventsQueryInput,
) => {
  const effectiveMinBytes = Math.max(
    MIN_INDEXED_COMPACTION_PAYLOAD_BYTES,
    Math.floor(input.minPayloadBytes),
  );
  const extraLengthPredicate =
    effectiveMinBytes > MIN_INDEXED_COMPACTION_PAYLOAD_BYTES
      ? sql`AND length(payload_json) >= ${effectiveMinBytes}`
      : sql``;
  // Literal partial-index predicate (`event_type = 'thread.activity-appended'` AND
  // `length(payload_json) >= 4096`) lets SQLite use `idx_orch_events_activity_compaction`
  // with an index range seek on `(event_type, sequence)` and zero temp b-tree sort.
  return sql<{
    readonly sequence: number;
    readonly occurredAt: string;
    readonly payloadJson: string;
  }>`
    SELECT
      sequence,
      occurred_at AS "occurredAt",
      payload_json AS "payloadJson"
    FROM orchestration_events
    WHERE event_type = 'thread.activity-appended'
      AND length(payload_json) >= 4096
      AND sequence > ${input.afterSequence}
      AND sequence <= ${input.maxSequenceInclusive}
      ${extraLengthPredicate}
    ORDER BY sequence ASC
    LIMIT ${input.limit}
  `;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Builds a schema-valid compacted replacement for a bulky `thread.activity-appended`
 * `payload_json`, preserving `threadId`, `activity.id`, `tone`, `kind`, `summary`,
 * `turnId`, `sequence`, `sequenceSource`, `createdAt`, and lightweight tool identifiers
 * (`itemType`, `toolName`) while replacing the bulky `activity.payload` blob with a
 * tiny tombstone object. Returns `null` if the row is ineligible, malformed, protected,
 * already compacted, or would not shrink.
 */
function buildCompactedActivityPayloadJson(
  rawPayloadJson: string,
  allowedKinds: ReadonlySet<string>,
  compactedAtIso: string,
): { readonly compactedJson: string; readonly reclaimedBytes: number } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPayloadJson);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed) || !isPlainRecord(parsed.activity)) {
    return null;
  }
  const activity = parsed.activity;
  const kind = typeof activity.kind === "string" ? activity.kind : null;
  if (kind === null || PROTECTED_COMPACTION_ACTIVITY_KINDS.has(kind) || !allowedKinds.has(kind)) {
    return null;
  }
  if (isPlainRecord(activity.payload) && activity.payload._compacted === true) {
    return null;
  }

  // Preserve durable Studio/artifact tool completions (`file_change`, `image_generation`,
  // or nested `data.generatedImage`) intact so projection rebuilds never lose file-change
  // paths or generated image outputs.
  if (isPlainRecord(activity.payload)) {
    const itemType =
      typeof activity.payload.itemType === "string" ? activity.payload.itemType : null;
    if (
      (kind === "tool.completed" &&
        itemType !== null &&
        PROTECTED_TOOL_COMPLETION_ITEM_TYPES.has(itemType)) ||
      (isPlainRecord(activity.payload.data) && activity.payload.data.generatedImage !== undefined)
    ) {
      return null;
    }
  }

  const originalBytes = Buffer.byteLength(rawPayloadJson, "utf8");
  const tombstone: Record<string, unknown> = {
    _compacted: true,
    compactedAt: compactedAtIso,
    originalBytes,
  };
  if (isPlainRecord(activity.payload)) {
    if (typeof activity.payload.itemType === "string" && activity.payload.itemType.length <= 128) {
      tombstone.itemType = activity.payload.itemType;
    }
    if (typeof activity.payload.toolName === "string" && activity.payload.toolName.length <= 128) {
      tombstone.toolName = activity.payload.toolName;
    }
    if (typeof activity.payload.status === "string" && activity.payload.status.length <= 64) {
      tombstone.status = activity.payload.status;
    }
  }

  const compactedJson = JSON.stringify({
    ...parsed,
    activity: {
      ...activity,
      payload: tombstone,
    },
  });
  const compactedBytes = Buffer.byteLength(compactedJson, "utf8");
  if (compactedBytes >= originalBytes) {
    return null;
  }
  return {
    compactedJson,
    reclaimedBytes: originalBytes - compactedBytes,
  };
}

/**
 * Computes the highest `orchestration_events.sequence` that is guaranteed safe to
 * compact in place without interfering with active projectors, consumers, or the
 * recent event retention window.
 *
 * Fails CLOSED (returns `0`) if:
 * - `projection_state` is absent, empty, or missing any required projector row in
 *   `REQUIRED_COMPACTION_PROJECTORS` (so unprojected / reset projectors always replay
 *   from full historical payloads), OR
 * - `orchestration_consumer_state` is absent or missing any required advancing global
 *   domain consumer (`provider-command-reactor.v1`).
 *
 * Static/FK-parent consumer rows (`checkpoint-reactor.runtime-outcomes.v1`, adoption
 * rows) and per-thread rows are excluded so they cannot pin compaction at sequence 0.
 */
const resolveSafeCompactionMaxSequence = (
  sql: SqlClient.SqlClient,
  retainRecentEvents: number,
  explicitMaxSequence?: number,
) =>
  Effect.gen(function* () {
    const [highWaterRow] = yield* sql<{ readonly highWater: number }>`
      SELECT COALESCE(MAX(sequence), 0) AS "highWater" FROM orchestration_events
    `;
    const highWater = Number(highWaterRow?.highWater ?? 0);
    let safeMax = Math.max(0, highWater - retainRecentEvents);
    if (safeMax === 0) {
      return 0;
    }

    const [projectionStateTable] = yield* sql<{ readonly present: number }>`
      SELECT 1 AS present FROM sqlite_master
      WHERE type = 'table' AND name = 'projection_state'
      LIMIT 1
    `;
    if (!projectionStateTable) {
      return 0;
    }
    const projectorRows = yield* sql<{
      readonly projector: string;
      readonly lastAppliedSequence: number;
    }>`
      SELECT projector, last_applied_sequence AS "lastAppliedSequence"
      FROM projection_state
      WHERE projector IN ${sql.in(REQUIRED_COMPACTION_PROJECTORS)}
    `;
    if (projectorRows.length < REQUIRED_COMPACTION_PROJECTORS.length) {
      return 0;
    }
    for (const row of projectorRows) {
      safeMax = Math.min(safeMax, Number(row.lastAppliedSequence));
    }

    const [consumerStateTable] = yield* sql<{ readonly present: number }>`
      SELECT 1 AS present FROM sqlite_master
      WHERE type = 'table' AND name = 'orchestration_consumer_state'
      LIMIT 1
    `;
    if (!consumerStateTable) {
      return 0;
    }
    const watchedConsumers = [
      ...REQUIRED_GLOBAL_COMPACTION_CONSUMERS,
      ...OPTIONAL_GLOBAL_COMPACTION_CONSUMERS,
    ];
    const consumerRows = yield* sql<{
      readonly consumerName: string;
      readonly lastAckedSequence: number;
    }>`
      SELECT consumer_name AS "consumerName", last_acked_sequence AS "lastAckedSequence"
      FROM orchestration_consumer_state
      WHERE consumer_name IN ${sql.in(watchedConsumers)}
    `;
    const ackedByConsumer = new Map(
      consumerRows.map((row) => [row.consumerName, Number(row.lastAckedSequence)] as const),
    );
    for (const requiredConsumer of REQUIRED_GLOBAL_COMPACTION_CONSUMERS) {
      const acked = ackedByConsumer.get(requiredConsumer);
      if (acked === undefined) {
        return 0;
      }
      safeMax = Math.min(safeMax, acked);
    }
    for (const optionalConsumer of OPTIONAL_GLOBAL_COMPACTION_CONSUMERS) {
      const acked = ackedByConsumer.get(optionalConsumer);
      if (acked !== undefined) {
        safeMax = Math.min(safeMax, acked);
      }
    }

    if (explicitMaxSequence !== undefined) {
      safeMax = Math.min(safeMax, Math.max(0, Math.floor(explicitMaxSequence)));
    }
    return Math.max(0, safeMax);
  });

/**
 * Safely compacts bulky, already-projected diagnostic/tool `thread.activity-appended`
 * payloads in `orchestration_events` using bounded chunks and an indexed seek on
 * `idx_orch_events_activity_compaction`.
 *
 * Replay & schema safety invariants:
 * - Never deletes rows from `orchestration_events`, preserving global `sequence`
 *   monotonicity, `MAX(sequence)` fences, `stream_version` continuity, and every
 *   lifecycle event (`thread.created`, `thread.deleted`, `project.*`, `space.*`,
 *   rollbacks, reverts, turn starts, and messages).
 * - Never touches events above the minimum committed `projection_state` or
 *   `orchestration_consumer_state` cursor, nor within `retainRecentEvents`.
 * - Never touches protected accounting/approval/checkpoint/task activity kinds.
 * - Keeps every compacted row 100% valid under the `OrchestrationEvent` contract
 *   schema so `OrchestrationEventStore.readAll()` and `MigrationReplay` succeed.
 * - Shrinks compacted rows below 4096 bytes so they immediately drop out of the
 *   partial index, keeping subsequent compaction passes O(new bulky rows).
 */
export const compactOrchestrationEvents = (options: CompactOrchestrationEventsOptions = {}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const nowMs = options.nowMs ?? (() => performance.now());
    const startedAtMs = nowMs();

    const maxRowsPerChunk = Math.max(
      1,
      Math.min(
        MAX_COMPACTION_ROWS_PER_CHUNK,
        Math.floor(options.maxRowsPerChunk ?? DEFAULT_COMPACTION_ROWS_PER_CHUNK),
      ),
    );
    const maxDurationMs = Math.max(
      1,
      Math.floor(options.maxDurationMs ?? DEFAULT_COMPACTION_MAX_DURATION_MS),
    );
    const maxChunks =
      options.maxChunks === undefined
        ? Number.POSITIVE_INFINITY
        : Math.max(1, Math.floor(options.maxChunks));
    const retainRecentEvents = Math.max(
      0,
      Math.floor(options.retainRecentEvents ?? DEFAULT_RETAIN_RECENT_EVENTS),
    );
    const minPayloadBytes = Math.max(
      MIN_INDEXED_COMPACTION_PAYLOAD_BYTES,
      Math.floor(options.minPayloadBytes ?? MIN_INDEXED_COMPACTION_PAYLOAD_BYTES),
    );
    const startAfterSequence = Math.max(0, Math.floor(options.startAfterSequence ?? 0));
    const compactedAtIso = options.compactedAtIso ?? new Date().toISOString();
    const olderThanMs =
      options.olderThanIso === undefined ? null : Date.parse(options.olderThanIso);
    if (olderThanMs !== null && !Number.isFinite(olderThanMs)) {
      return {
        chunksProcessed: 0,
        scannedRows: 0,
        compactedRows: 0,
        skippedRows: 0,
        reclaimedBytes: 0,
        safeMaxSequence: 0,
        lastScannedSequence: startAfterSequence,
        hasMore: false,
        stoppedReason: "nothing-eligible",
        durationMs: Math.max(0, nowMs() - startedAtMs),
      } satisfies OrchestrationEventsCompactionResult;
    }

    const allowedKinds = new Set(
      (options.compactableActivityKinds ?? DEFAULT_COMPACTABLE_ACTIVITY_KINDS).filter(
        (kind) => !PROTECTED_COMPACTION_ACTIVITY_KINDS.has(kind),
      ),
    );

    const safeMaxSequence = yield* resolveSafeCompactionMaxSequence(
      sql,
      retainRecentEvents,
      options.maxSequenceInclusive,
    );

    if (safeMaxSequence <= startAfterSequence || allowedKinds.size === 0) {
      return {
        chunksProcessed: 0,
        scannedRows: 0,
        compactedRows: 0,
        skippedRows: 0,
        reclaimedBytes: 0,
        safeMaxSequence,
        lastScannedSequence: startAfterSequence,
        hasMore: false,
        stoppedReason: "nothing-eligible",
        durationMs: Math.max(0, nowMs() - startedAtMs),
      } satisfies OrchestrationEventsCompactionResult;
    }

    let cursor = startAfterSequence;
    let chunksProcessed = 0;
    let scannedRows = 0;
    let compactedRows = 0;
    let skippedRows = 0;
    let reclaimedBytes = 0;
    let hasMore = false;
    let stoppedReason: OrchestrationEventsCompactionResult["stoppedReason"] = "completed";

    while (true) {
      if (chunksProcessed >= maxChunks) {
        stoppedReason = "chunk-limit";
        hasMore = true;
        break;
      }
      if (chunksProcessed > 0 && nowMs() - startedAtMs >= maxDurationMs) {
        stoppedReason = "duration-budget";
        hasMore = true;
        break;
      }

      const candidates = yield* buildSelectCompactableOrchestrationEventsQuery(sql, {
        afterSequence: cursor,
        maxSequenceInclusive: safeMaxSequence,
        minPayloadBytes,
        limit: maxRowsPerChunk,
      });

      if (candidates.length === 0) {
        stoppedReason = chunksProcessed === 0 ? "nothing-eligible" : "completed";
        hasMore = false;
        break;
      }

      chunksProcessed += 1;
      scannedRows += candidates.length;
      cursor = candidates[candidates.length - 1]!.sequence;

      const updates: Array<{
        readonly sequence: number;
        readonly originalPayloadJson: string;
        readonly compactedJson: string;
        readonly reclaimedBytes: number;
      }> = [];

      for (const row of candidates) {
        if (olderThanMs !== null) {
          const occurredMs = Date.parse(row.occurredAt);
          if (!Number.isFinite(occurredMs) || occurredMs >= olderThanMs) {
            skippedRows += 1;
            continue;
          }
        }
        const replacement = buildCompactedActivityPayloadJson(
          row.payloadJson,
          allowedKinds,
          compactedAtIso,
        );
        if (replacement === null) {
          skippedRows += 1;
          continue;
        }
        updates.push({
          sequence: row.sequence,
          originalPayloadJson: row.payloadJson,
          compactedJson: replacement.compactedJson,
          reclaimedBytes: replacement.reclaimedBytes,
        });
      }

      if (updates.length > 0) {
        const applied = yield* withSqliteTransientWriteRetry(
          sql.withTransaction(
            Effect.gen(function* () {
              let appliedRows = 0;
              let appliedBytes = 0;
              for (const update of updates) {
                const updated = yield* sql<{ readonly sequence: number }>`
                  UPDATE orchestration_events
                  SET payload_json = ${update.compactedJson}
                  WHERE sequence = ${update.sequence}
                    AND event_type = 'thread.activity-appended'
                    AND payload_json = ${update.originalPayloadJson}
                  RETURNING sequence
                `;
                if (updated.length > 0) {
                  appliedRows += 1;
                  appliedBytes += update.reclaimedBytes;
                }
              }
              return { appliedRows, appliedBytes };
            }),
          ),
          { operation: "SqliteCompaction.compactOrchestrationEvents" },
        );
        compactedRows += applied.appliedRows;
        reclaimedBytes += applied.appliedBytes;
        skippedRows += updates.length - applied.appliedRows;
      }

      if (candidates.length < maxRowsPerChunk) {
        stoppedReason = "completed";
        hasMore = false;
        break;
      }

      if (nowMs() - startedAtMs >= maxDurationMs) {
        stoppedReason = "duration-budget";
        hasMore = true;
        break;
      }
    }

    return {
      chunksProcessed,
      scannedRows,
      compactedRows,
      skippedRows,
      reclaimedBytes,
      safeMaxSequence,
      lastScannedSequence: cursor,
      hasMore,
      stoppedReason,
      durationMs: Math.max(0, nowMs() - startedAtMs),
    } satisfies OrchestrationEventsCompactionResult;
  });
