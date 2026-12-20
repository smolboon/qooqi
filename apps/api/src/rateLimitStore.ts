// FILE: rateLimitStore.ts
// Purpose: Pluggable single-instance (in-memory) and multi-instance (PostgreSQL)
//          rate-limit stores supporting fixed and sliding windows, bounded memory,
//          parameterized prepared queries, and explicit failure policies.
// Layer: API support
// Depends on: node:crypto (builtin only).

import { createHash } from "node:crypto";

export type RateLimitWindowMode = "sliding" | "fixed";

export type RateLimitFailurePolicy = "fail-closed" | "fail-open";

export type RateLimitConsumeInput = {
  readonly key: string;
  readonly limit: number;
  readonly windowMs: number;
  readonly nowMs?: number;
};

export type RateLimitDecision = {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly limit: number;
  readonly resetAtMs: number;
  /** True when a backing store error triggered the configured failurePolicy. */
  readonly degraded?: boolean;
};

export type RateLimitStore = {
  readonly mode: RateLimitWindowMode;
  consume(input: RateLimitConsumeInput): RateLimitDecision | Promise<RateLimitDecision>;
  consumeSync?(input: RateLimitConsumeInput): RateLimitDecision;
  prune?(nowMs?: number): number | Promise<number>;
};

export type SyncRateLimitStore = RateLimitStore & {
  consume(input: RateLimitConsumeInput): RateLimitDecision;
  consumeSync(input: RateLimitConsumeInput): RateLimitDecision;
  prune(nowMs?: number): number;
  size(): number;
};

export type PgQueryConfig = {
  readonly name?: string;
  readonly text: string;
  readonly values?: unknown[];
};

export type PgQueryResult<Row extends Record<string, unknown> = Record<string, unknown>> = {
  readonly rows: readonly Row[];
  readonly rowCount?: number | null;
};

/** Minimal query executor satisfied directly by `pg.Pool` and `pg.PoolClient`. */
export type PgQueryable = {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    config: PgQueryConfig,
  ): Promise<PgQueryResult<Row>>;
};

export const DEFAULT_RATE_LIMIT_TABLE = "api_rate_limit_buckets";

const DEFAULT_PRUNE_THRESHOLD = 1024;
const DEFAULT_MAX_KEYS = 10_000;
const PRUNE_BATCH = 8;
const DEFAULT_PG_PRUNE_BATCH = 500;
const VALID_PG_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

function assertPositiveFiniteWindow(windowMs: number): void {
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new RangeError(`windowMs must be a finite positive number (received ${windowMs})`);
  }
}

function assertValidNowMs(nowMs: number): void {
  if (!Number.isFinite(nowMs)) {
    throw new RangeError(`nowMs must be a finite timestamp (received ${nowMs})`);
  }
}

function normalizeLimit(limit: number): number {
  if (!Number.isFinite(limit) || limit <= 0) return 0;
  return Math.floor(limit);
}

function assertPgIdentifier(value: string, label: string): string {
  if (!VALID_PG_IDENTIFIER.test(value)) {
    throw new RangeError(
      `Invalid PostgreSQL ${label} "${value}": must match ${VALID_PG_IDENTIFIER.source}`,
    );
  }
  return value;
}

function formatQualifiedTable(tableName: string, schemaName?: string): string {
  const safeTable = assertPgIdentifier(tableName, "tableName");
  if (!schemaName) return `"${safeTable}"`;
  const safeSchema = assertPgIdentifier(schemaName, "schemaName");
  return `"${safeSchema}"."${safeTable}"`;
}

/**
 * Deterministic, collision-free, PII-free bucket key digest for shared storage.
 * JSON-tuple framing prevents boundary collisions like `("ab", "c")` vs `("a", "bc")`.
 */
export function hashRateLimitBucketKey(namespace: string, key: string): string {
  return createHash("sha256")
    .update(JSON.stringify([namespace, key]))
    .digest("hex");
}

/**
 * DDL for the shared PostgreSQL bucket table used by {@link createPostgresRateLimitStore}.
 * Includes default-deny RLS matching the rest of `apps/api/src/db/schema.ts`.
 */
export function buildRateLimitBucketsDdl(options?: {
  readonly schemaName?: string;
  readonly tableName?: string;
}): string {
  const tableName = assertPgIdentifier(options?.tableName ?? DEFAULT_RATE_LIMIT_TABLE, "tableName");
  const qualified = formatQualifiedTable(tableName, options?.schemaName);
  const indexName = assertPgIdentifier(`${tableName.slice(0, 50)}_expires_idx`, "indexName");
  return [
    `CREATE TABLE IF NOT EXISTS ${qualified} (`,
    `  bucket_key TEXT PRIMARY KEY,`,
    `  window_start_ms BIGINT NOT NULL,`,
    `  hit_count INTEGER NOT NULL,`,
    `  prev_window_start_ms BIGINT NOT NULL DEFAULT 0,`,
    `  prev_hit_count INTEGER NOT NULL DEFAULT 0,`,
    `  last_allowed BOOLEAN NOT NULL DEFAULT TRUE,`,
    `  expires_at_ms BIGINT NOT NULL`,
    `);`,
    `CREATE INDEX IF NOT EXISTS "${indexName}" ON ${qualified} (expires_at_ms);`,
    `ALTER TABLE ${qualified} ENABLE ROW LEVEL SECURITY;`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// In-Memory Store (Sliding & Fixed Window, Strictly Bounded Memory)
// ---------------------------------------------------------------------------

type MemorySlidingEntry = {
  readonly kind: "sliding";
  readonly timestamps: number[];
  head: number;
  monotonic: boolean;
  expiresAtMs: number;
};

type MemoryFixedEntry = {
  readonly kind: "fixed";
  windowStartMs: number;
  count: number;
  expiresAtMs: number;
};

type MemoryEntry = MemorySlidingEntry | MemoryFixedEntry;

function pruneSlidingEntry(entry: MemorySlidingEntry, cutoff: number): number {
  const ts = entry.timestamps;
  let head = entry.head;
  const len = ts.length;
  if (head >= len) {
    ts.length = 0;
    entry.head = 0;
    entry.monotonic = true;
    return 0;
  }
  if (entry.monotonic) {
    if (ts[head]! > cutoff) {
      return len - head;
    }
    while (head < len && ts[head]! <= cutoff) {
      head += 1;
    }
    if (head === len) {
      ts.length = 0;
      entry.head = 0;
      return 0;
    }
    if (head >= 16 && head * 2 >= len) {
      ts.copyWithin(0, head);
      ts.length = len - head;
      head = 0;
    }
    entry.head = head;
    return ts.length - head;
  }
  let write = 0;
  let isMonotonic = true;
  let prev = Number.NEGATIVE_INFINITY;
  for (let read = head; read < len; read += 1) {
    const at = ts[read]!;
    if (at > cutoff) {
      ts[write] = at;
      write += 1;
      if (at < prev) isMonotonic = false;
      prev = at;
    }
  }
  ts.length = write;
  entry.head = 0;
  entry.monotonic = isMonotonic;
  return write;
}

function isEntryExpired(entry: MemoryEntry, currentTime: number): boolean {
  if (entry.kind === "fixed") {
    return currentTime >= entry.expiresAtMs;
  }
  return entry.timestamps.length <= entry.head || entry.expiresAtMs <= currentTime;
}

export type MemoryRateLimitStoreOptions = {
  readonly mode?: RateLimitWindowMode;
  readonly now?: () => number;
  readonly pruneThreshold?: number;
  /** Hard upper bound on tracked keys to guarantee bounded heap under unique-key floods. */
  readonly maxKeys?: number;
};

/**
 * Process-local rate-limit store with exact parity to the legacy sliding-window
 * limiter (`at > currentTime - windowMs`), optional fixed-window mode, O(1)
 * amortized incremental expiry pruning, and a hard `maxKeys` cap.
 */
export function createMemoryRateLimitStore(
  options: MemoryRateLimitStoreOptions = {},
): SyncRateLimitStore {
  const mode: RateLimitWindowMode = options.mode ?? "sliding";
  const defaultNow = options.now ?? Date.now;
  const pruneThreshold = options.pruneThreshold ?? DEFAULT_PRUNE_THRESHOLD;
  const maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
  if (!Number.isInteger(pruneThreshold) || pruneThreshold < 0) {
    throw new RangeError(`pruneThreshold must be a non-negative integer`);
  }
  if (maxKeys !== Number.POSITIVE_INFINITY && (!Number.isInteger(maxKeys) || maxKeys < 1)) {
    throw new RangeError(`maxKeys must be a positive integer or Infinity`);
  }

  const entries = new Map<string, MemoryEntry>();
  let pruneCursor: Iterator<[string, MemoryEntry]> | undefined;
  /**
   * Lower bound on `entry.expiresAtMs` across all stored entries. Maintained on
   * every write and tightened to the exact minimum during full `prune()`. Lets
   * `ensureCapacityForNewKey` skip O(maxKeys) scans when no entry can possibly
   * be expired yet (turning saturated unique-key floods from O(N * maxKeys)
   * into O(1) per request).
   */
  let nextKnownExpiryMs = Number.POSITIVE_INFINITY;

  function setEntry(key: string, entry: MemoryEntry): void {
    entries.set(key, entry);
    if (entry.expiresAtMs < nextKnownExpiryMs) {
      nextKnownExpiryMs = entry.expiresAtMs;
    }
  }

  function pruneSome(currentTime: number): void {
    if (entries.size <= pruneThreshold) {
      pruneCursor = undefined;
      return;
    }
    pruneCursor ??= entries.entries();
    for (let step = 0; step < PRUNE_BATCH; step += 1) {
      const next = pruneCursor.next();
      if (next.done) {
        pruneCursor = undefined;
        return;
      }
      const [existingKey, entry] = next.value;
      if (isEntryExpired(entry, currentTime)) {
        entries.delete(existingKey);
      }
    }
  }

  function ensureCapacityForNewKey(currentTime: number): void {
    if (entries.size < maxKeys) return;
    // Only scan for expired entries when at least one stored entry can be expired.
    if (currentTime >= nextKnownExpiryMs) {
      prune(currentTime);
      if (entries.size < maxKeys) return;
    }
    // Evict oldest insertion-order keys until one slot is free.
    for (const oldestKey of entries.keys()) {
      entries.delete(oldestKey);
      if (entries.size < maxKeys) break;
    }
    pruneCursor = undefined;
  }

  function prune(nowMs?: number): number {
    const currentTime = nowMs ?? defaultNow();
    assertValidNowMs(currentTime);
    let removed = 0;
    let minSurvivingExpiry = Number.POSITIVE_INFINITY;
    for (const [key, entry] of entries) {
      if (isEntryExpired(entry, currentTime)) {
        entries.delete(key);
        removed += 1;
      } else if (entry.expiresAtMs < minSurvivingExpiry) {
        minSurvivingExpiry = entry.expiresAtMs;
      }
    }
    nextKnownExpiryMs = minSurvivingExpiry;
    pruneCursor = undefined;
    return removed;
  }

  function consumeSync(input: RateLimitConsumeInput): RateLimitDecision {
    assertPositiveFiniteWindow(input.windowMs);
    const currentTime = input.nowMs ?? defaultNow();
    assertValidNowMs(currentTime);
    const limit = normalizeLimit(input.limit);

    pruneSome(currentTime);

    if (limit === 0) {
      return {
        allowed: false,
        remaining: 0,
        limit: 0,
        resetAtMs: currentTime + input.windowMs,
      };
    }

    if (mode === "fixed") {
      const windowStartMs = Math.floor(currentTime / input.windowMs) * input.windowMs;
      const resetAtMs = windowStartMs + input.windowMs;
      const existing = entries.get(input.key);
      if (!existing || existing.kind !== "fixed") {
        if (!existing) ensureCapacityForNewKey(currentTime);
        setEntry(input.key, {
          kind: "fixed",
          windowStartMs,
          count: 1,
          expiresAtMs: resetAtMs,
        });
        return {
          allowed: true,
          remaining: limit - 1,
          limit,
          resetAtMs,
        };
      }
      if (existing.windowStartMs < windowStartMs) {
        existing.windowStartMs = windowStartMs;
        existing.count = 1;
        existing.expiresAtMs = resetAtMs;
        if (resetAtMs < nextKnownExpiryMs) {
          nextKnownExpiryMs = resetAtMs;
        }
        return {
          allowed: true,
          remaining: limit - 1,
          limit,
          resetAtMs,
        };
      }
      if (existing.count >= limit) {
        return {
          allowed: false,
          remaining: 0,
          limit,
          resetAtMs: existing.expiresAtMs,
        };
      }
      existing.count += 1;
      return {
        allowed: true,
        remaining: limit - existing.count,
        limit,
        resetAtMs: existing.expiresAtMs,
      };
    }

    // Sliding window (exact timestamp parity with legacy rateLimit.ts: `at > cutoff`),
    // updating existing entries in place to avoid per-hit array/object allocations.
    const cutoff = currentTime - input.windowMs;
    const existing = entries.get(input.key);
    if (existing?.kind === "sliding") {
      const liveCount = pruneSlidingEntry(existing, cutoff);
      if (liveCount >= limit) {
        const oldestLive = existing.timestamps[existing.head] ?? currentTime;
        const latestLive = existing.timestamps[existing.timestamps.length - 1] ?? currentTime;
        existing.expiresAtMs = latestLive + input.windowMs;
        if (existing.expiresAtMs < nextKnownExpiryMs) {
          nextKnownExpiryMs = existing.expiresAtMs;
        }
        return {
          allowed: false,
          remaining: 0,
          limit,
          resetAtMs: oldestLive + input.windowMs,
        };
      }
      if (liveCount > 0 && currentTime < existing.timestamps[existing.timestamps.length - 1]!) {
        existing.monotonic = false;
      }
      existing.timestamps.push(currentTime);
      existing.expiresAtMs = currentTime + input.windowMs;
      if (existing.expiresAtMs < nextKnownExpiryMs) {
        nextKnownExpiryMs = existing.expiresAtMs;
      }
      const oldestLive = existing.timestamps[existing.head] ?? currentTime;
      return {
        allowed: true,
        remaining: limit - (liveCount + 1),
        limit,
        resetAtMs: oldestLive + input.windowMs,
      };
    }

    if (!existing) ensureCapacityForNewKey(currentTime);
    setEntry(input.key, {
      kind: "sliding",
      timestamps: [currentTime],
      head: 0,
      monotonic: true,
      expiresAtMs: currentTime + input.windowMs,
    });
    return {
      allowed: true,
      remaining: limit - 1,
      limit,
      resetAtMs: currentTime + input.windowMs,
    };
  }

  return {
    mode,
    consume: consumeSync,
    consumeSync,
    prune,
    size: () => entries.size,
  };
}

// ---------------------------------------------------------------------------
// PostgreSQL Distributed Store (Atomic Upsert + Rollover + Failure Policy)
// ---------------------------------------------------------------------------

type PgConsumeRow = {
  readonly window_start_ms: string | number;
  readonly hit_count: string | number;
  readonly prev_window_start_ms: string | number;
  readonly prev_hit_count: string | number;
  readonly last_allowed: boolean;
};

export type PostgresRateLimitStoreOptions = {
  readonly db: PgQueryable;
  readonly mode?: RateLimitWindowMode;
  readonly namespace?: string;
  readonly schemaName?: string;
  readonly tableName?: string;
  readonly failurePolicy?: RateLimitFailurePolicy;
  readonly now?: () => number;
  /** Optional prefix for PostgreSQL prepared statement names. */
  readonly preparedStatementPrefix?: string;
  /** Max expired rows deleted per `prune()` call to avoid long table locks. */
  readonly pruneBatchSize?: number;
  /** Optional opportunistic prune every N consumes (0 disables automatic pruning). */
  readonly pruneEveryNConsumes?: number;
  readonly onError?: (
    error: unknown,
    context: { readonly namespace: string; readonly operation: "consume" | "prune" },
  ) => void;
};

function makePreparedName(prefix: string, operation: string, tableRef: string): string {
  const hash = createHash("sha256").update(`${prefix}:${operation}:${tableRef}`).digest("hex");
  const safePrefix = prefix.replace(/[^a-z0-9_]/gi, "_").slice(0, 20) || "qooqi_rl";
  return `${safePrefix}_${operation}_${hash.slice(0, 12)}`.slice(0, 63);
}

/**
 * Distributed PostgreSQL-backed rate-limit store suitable for multi-instance
 * deployments (`max_instances > 1`).
 *
 * Uses a single atomic `INSERT ... ON CONFLICT DO UPDATE ... RETURNING`
 * prepared query per consume so concurrent instances share exact quotas without
 * multi-statement race conditions or counter inflation on denied bursts:
 * - `mode: "fixed"`: exact fixed-window bucket rollover.
 * - `mode: "sliding"`: weighted sliding-window counter combining the previous
 *   adjacent window with the current window (`curr + prev * remainingFraction`).
 */
export function createPostgresRateLimitStore(
  options: PostgresRateLimitStoreOptions,
): RateLimitStore {
  const mode: RateLimitWindowMode = options.mode ?? "sliding";
  const namespace = options.namespace ?? "default";
  const tableName = assertPgIdentifier(options.tableName ?? DEFAULT_RATE_LIMIT_TABLE, "tableName");
  const qualifiedTable = formatQualifiedTable(tableName, options.schemaName);
  const failurePolicy: RateLimitFailurePolicy = options.failurePolicy ?? "fail-closed";
  const defaultNow = options.now ?? Date.now;
  const pruneBatchSize = options.pruneBatchSize ?? DEFAULT_PG_PRUNE_BATCH;
  const pruneEveryNConsumes = options.pruneEveryNConsumes ?? 0;

  if (!Number.isInteger(pruneBatchSize) || pruneBatchSize < 1) {
    throw new RangeError("pruneBatchSize must be a positive integer");
  }
  if (!Number.isInteger(pruneEveryNConsumes) || pruneEveryNConsumes < 0) {
    throw new RangeError("pruneEveryNConsumes must be a non-negative integer");
  }

  const stmtPrefix = options.preparedStatementPrefix ?? "qooqi_rl";
  const consumeStmtName = makePreparedName(stmtPrefix, `consume_${mode}`, qualifiedTable);
  const pruneStmtName = makePreparedName(stmtPrefix, "prune", qualifiedTable);

  // Parameters:
  // $1: bucket_key (TEXT, SHA-256 hex digest of [namespace, key])
  // $2: window_start_ms (BIGINT)
  // $3: expires_at_ms (BIGINT)
  // $4: limit (INTEGER, >= 1)
  // $5: prev_window_start_ms (BIGINT, window_start_ms - windowMs)
  // $6: prev_window_weight (DOUBLE PRECISION, 0 in fixed mode, [0..1] in sliding mode)
  const consumeSql = [
    `INSERT INTO ${qualifiedTable} (`,
    `  bucket_key, window_start_ms, hit_count, prev_window_start_ms, prev_hit_count, last_allowed, expires_at_ms`,
    `)`,
    `VALUES ($1, $2::bigint, 1, 0, 0, TRUE, $3::bigint)`,
    `ON CONFLICT (bucket_key) DO UPDATE SET`,
    `  prev_window_start_ms = CASE`,
    `    WHEN ${qualifiedTable}.window_start_ms < EXCLUDED.window_start_ms`,
    `      THEN ${qualifiedTable}.window_start_ms`,
    `    ELSE ${qualifiedTable}.prev_window_start_ms`,
    `  END,`,
    `  prev_hit_count = CASE`,
    `    WHEN ${qualifiedTable}.window_start_ms < EXCLUDED.window_start_ms`,
    `      THEN ${qualifiedTable}.hit_count`,
    `    ELSE ${qualifiedTable}.prev_hit_count`,
    `  END,`,
    `  window_start_ms = GREATEST(${qualifiedTable}.window_start_ms, EXCLUDED.window_start_ms),`,
    `  hit_count = CASE`,
    `    WHEN (`,
    `      (CASE WHEN ${qualifiedTable}.window_start_ms < EXCLUDED.window_start_ms THEN 0 ELSE ${qualifiedTable}.hit_count END)`,
    `      + (`,
    `        CASE`,
    `          WHEN ${qualifiedTable}.window_start_ms < EXCLUDED.window_start_ms THEN`,
    `            CASE WHEN ${qualifiedTable}.window_start_ms = $5::bigint THEN ${qualifiedTable}.hit_count ELSE 0 END`,
    `          ELSE`,
    `            CASE WHEN ${qualifiedTable}.prev_window_start_ms = $5::bigint THEN ${qualifiedTable}.prev_hit_count ELSE 0 END`,
    `        END`,
    `      ) * $6::double precision`,
    `      + 1`,
    `    ) <= $4::integer`,
    `      THEN (CASE WHEN ${qualifiedTable}.window_start_ms < EXCLUDED.window_start_ms THEN 0 ELSE ${qualifiedTable}.hit_count END) + 1`,
    `    ELSE (CASE WHEN ${qualifiedTable}.window_start_ms < EXCLUDED.window_start_ms THEN 0 ELSE ${qualifiedTable}.hit_count END)`,
    `  END,`,
    `  last_allowed = (`,
    `    (CASE WHEN ${qualifiedTable}.window_start_ms < EXCLUDED.window_start_ms THEN 0 ELSE ${qualifiedTable}.hit_count END)`,
    `    + (`,
    `      CASE`,
    `        WHEN ${qualifiedTable}.window_start_ms < EXCLUDED.window_start_ms THEN`,
    `          CASE WHEN ${qualifiedTable}.window_start_ms = $5::bigint THEN ${qualifiedTable}.hit_count ELSE 0 END`,
    `        ELSE`,
    `          CASE WHEN ${qualifiedTable}.prev_window_start_ms = $5::bigint THEN ${qualifiedTable}.prev_hit_count ELSE 0 END`,
    `      END`,
    `    ) * $6::double precision`,
    `    + 1`,
    `  ) <= $4::integer,`,
    `  expires_at_ms = GREATEST(${qualifiedTable}.expires_at_ms, EXCLUDED.expires_at_ms)`,
    `RETURNING window_start_ms, hit_count, prev_window_start_ms, prev_hit_count, last_allowed`,
  ].join("\n");

  const pruneSql = [
    `DELETE FROM ${qualifiedTable}`,
    `WHERE ctid IN (`,
    `  SELECT ctid FROM ${qualifiedTable}`,
    `  WHERE expires_at_ms <= $1::bigint`,
    `  LIMIT $2::integer`,
    `)`,
  ].join("\n");

  let consumeCount = 0;
  let opportunisticPruneInFlight = false;

  async function prune(nowMs?: number): Promise<number> {
    const currentTime = nowMs ?? defaultNow();
    assertValidNowMs(currentTime);
    try {
      const result = await options.db.query({
        name: pruneStmtName,
        text: pruneSql,
        values: [Math.floor(currentTime), pruneBatchSize],
      });
      return result.rowCount ?? 0;
    } catch (error) {
      options.onError?.(error, { namespace, operation: "prune" });
      return 0;
    }
  }

  async function consume(input: RateLimitConsumeInput): Promise<RateLimitDecision> {
    assertPositiveFiniteWindow(input.windowMs);
    const currentTime = input.nowMs ?? defaultNow();
    assertValidNowMs(currentTime);
    const limit = normalizeLimit(input.limit);

    if (limit === 0) {
      return {
        allowed: false,
        remaining: 0,
        limit: 0,
        resetAtMs: currentTime + input.windowMs,
      };
    }

    const windowStartMs = Math.floor(currentTime / input.windowMs) * input.windowMs;
    const prevWindowStartMs = windowStartMs - input.windowMs;
    const expiresAtMs =
      mode === "sliding" ? windowStartMs + input.windowMs * 2 : windowStartMs + input.windowMs;
    const prevWeight =
      mode === "sliding"
        ? Math.max(
            0,
            Math.min(1, (input.windowMs - (currentTime - windowStartMs)) / input.windowMs),
          )
        : 0;
    const bucketKey = hashRateLimitBucketKey(namespace, input.key);

    try {
      const result = await options.db.query<PgConsumeRow>({
        name: consumeStmtName,
        text: consumeSql,
        values: [bucketKey, windowStartMs, expiresAtMs, limit, prevWindowStartMs, prevWeight],
      });
      const row = result.rows[0];
      if (!row) {
        throw new Error("Rate-limit upsert returned no row");
      }

      if (pruneEveryNConsumes > 0) {
        consumeCount += 1;
        if (consumeCount % pruneEveryNConsumes === 0 && !opportunisticPruneInFlight) {
          opportunisticPruneInFlight = true;
          void prune(currentTime).finally(() => {
            opportunisticPruneInFlight = false;
          });
        }
      }

      const returnedWindowStart = Number(row.window_start_ms);
      const returnedHitCount = Number(row.hit_count);
      const returnedPrevStart = Number(row.prev_window_start_ms);
      const returnedPrevHits = Number(row.prev_hit_count);
      const allowed = Boolean(row.last_allowed);

      const effectivePrev = returnedPrevStart === prevWindowStartMs ? returnedPrevHits : 0;
      const effectiveUsed = returnedHitCount + effectivePrev * prevWeight;
      const remaining = Math.max(0, Math.floor(limit - effectiveUsed));

      return {
        allowed,
        remaining,
        limit,
        resetAtMs: returnedWindowStart + input.windowMs,
      };
    } catch (error) {
      options.onError?.(error, { namespace, operation: "consume" });
      if (failurePolicy === "fail-open") {
        return {
          allowed: true,
          remaining: Math.max(0, limit - 1),
          limit,
          resetAtMs: windowStartMs + input.windowMs,
          degraded: true,
        };
      }
      return {
        allowed: false,
        remaining: 0,
        limit,
        resetAtMs: windowStartMs + input.windowMs,
        degraded: true,
      };
    }
  }

  return {
    mode,
    consume,
    prune,
  };
}
