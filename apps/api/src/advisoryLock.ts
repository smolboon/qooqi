// FILE: advisoryLock.ts
// Purpose: Multi-instance single-flight advisory lock coordinator backed by
//          PostgreSQL session advisory locks (`pg_try_advisory_lock` /
//          `pg_advisory_unlock`) keyed by a deterministic 64-bit SHA-256 hash,
//          plus an in-memory coordinator for single-instance/local test mode.
// Layer: API support
// Depends on: node:crypto (builtin only).

import { createHash } from "node:crypto";

export type AdvisoryLockLease = {
  readonly namespace: string;
  readonly key: string;
  readonly lockKey: bigint;
  readonly released: boolean;
  /** Idempotently releases the lock and any underlying database session. */
  release(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
};

export type AdvisoryLockRunResult<T> =
  | { readonly acquired: true; readonly value: T }
  | { readonly acquired: false };

export type AdvisoryLockCoordinator = {
  /** Attempts non-blocking acquisition; returns `null` when already held. */
  tryAcquire(namespace: string, key: string): Promise<AdvisoryLockLease | null>;
  /**
   * Runs `fn` under an exclusive non-blocking lock with guaranteed `try/finally`
   * release even if `fn` throws synchronously or rejects asynchronously.
   */
  withLock<T>(
    namespace: string,
    key: string,
    fn: (lease: AdvisoryLockLease) => Promise<T> | T,
  ): Promise<AdvisoryLockRunResult<T>>;
};

export type PgAdvisoryLockClient = {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ readonly rows: readonly Row[] }>;
  release(err?: Error | boolean): void;
};

/** Minimal pool interface satisfied directly by `pg.Pool`. */
export type PgAdvisoryLockPool = {
  connect(): Promise<PgAdvisoryLockClient>;
};

export type PostgresAdvisoryLockCoordinatorOptions = {
  readonly pool: PgAdvisoryLockPool;
  /** Invoked if `pg_advisory_unlock` fails or returns `false` (connection is destroyed). */
  readonly onUnlockError?: (
    error: unknown,
    context: { readonly namespace: string; readonly key: string; readonly lockKey: bigint },
  ) => void;
};

function assertNonEmptyPart(value: string, label: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new RangeError(`Advisory lock ${label} must be a non-empty string`);
  }
}

/**
 * Maps `(namespace, key)` deterministically onto PostgreSQL's signed 64-bit
 * `bigint` range `[-2^63, 2^63 - 1]` using the first 8 bytes of SHA-256 over a
 * JSON-framed tuple so boundary permutations (`("ab","c")` vs `("a","bc")`)
 * never collide.
 */
export function deriveAdvisoryLockKey(namespace: string, key: string): bigint {
  assertNonEmptyPart(namespace, "namespace");
  assertNonEmptyPart(key, "key");
  const digest = createHash("sha256")
    .update(JSON.stringify([namespace, key]))
    .digest();
  return digest.readBigInt64BE(0);
}

/** Formats a signed 64-bit lock key as an exact base-10 string for `$1::bigint`. */
export function formatAdvisoryLockKey(lockKey: bigint): string {
  return lockKey.toString(10);
}

async function runWithLease<T>(
  coordinator: Pick<AdvisoryLockCoordinator, "tryAcquire">,
  namespace: string,
  key: string,
  fn: (lease: AdvisoryLockLease) => Promise<T> | T,
): Promise<AdvisoryLockRunResult<T>> {
  const lease = await coordinator.tryAcquire(namespace, key);
  if (!lease) return { acquired: false };
  try {
    const value = await fn(lease);
    return { acquired: true, value };
  } finally {
    await lease.release();
  }
}

/**
 * In-memory single-flight advisory lock coordinator for single-instance and
 * test mode. Shares {@link deriveAdvisoryLockKey} with PostgreSQL mode so
 * namespace/key semantics match identically and nested re-entrant attempts on
 * the same key fail fast instead of deadlocking.
 */
export function createMemoryAdvisoryLockCoordinator(): AdvisoryLockCoordinator {
  const activeHolders = new Map<bigint, symbol>();

  const tryAcquire = async (namespace: string, key: string): Promise<AdvisoryLockLease | null> => {
    const lockKey = deriveAdvisoryLockKey(namespace, key);
    if (activeHolders.has(lockKey)) {
      return null;
    }

    const holderToken = Symbol(`${namespace}:${key}`);
    activeHolders.set(lockKey, holderToken);
    let released = false;

    const release = async (): Promise<void> => {
      if (released) return;
      released = true;
      if (activeHolders.get(lockKey) === holderToken) {
        activeHolders.delete(lockKey);
      }
    };

    return {
      namespace,
      key,
      lockKey,
      get released() {
        return released;
      },
      release,
      [Symbol.asyncDispose]: release,
    };
  };

  return {
    tryAcquire,
    withLock: (namespace, key, fn) => runWithLease({ tryAcquire }, namespace, key, fn),
  };
}

const PG_TRY_ADVISORY_LOCK_SQL = "SELECT pg_try_advisory_lock($1::bigint) AS acquired";
const PG_ADVISORY_UNLOCK_SQL = "SELECT pg_advisory_unlock($1::bigint) AS released";

/**
 * Distributed PostgreSQL session-level advisory lock coordinator.
 *
 * Each acquisition checks out its own dedicated client from `pool.connect()` so
 * `pg_try_advisory_lock` and `pg_advisory_unlock` are guaranteed to execute on
 * the exact same PostgreSQL backend session (never leaking across pooled
 * connections), and nested re-entrant calls on the same key contend cleanly
 * instead of silently double-entering.
 *
 * If `pg_advisory_unlock` fails or reports `released = false`, the underlying
 * client is released with an error so `pg.Pool` destroys the session and
 * PostgreSQL immediately reclaims the session lock server-side.
 */
export function createPostgresAdvisoryLockCoordinator(
  options: PostgresAdvisoryLockCoordinatorOptions,
): AdvisoryLockCoordinator {
  const { pool, onUnlockError } = options;

  const tryAcquire = async (namespace: string, key: string): Promise<AdvisoryLockLease | null> => {
    const lockKey = deriveAdvisoryLockKey(namespace, key);
    const lockKeyParam = formatAdvisoryLockKey(lockKey);
    const client = await pool.connect();

    let acquired = false;
    try {
      const result = await client.query<{ readonly acquired: boolean }>(PG_TRY_ADVISORY_LOCK_SQL, [
        lockKeyParam,
      ]);
      acquired = result.rows[0]?.acquired === true;
    } catch (error) {
      client.release(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }

    if (!acquired) {
      client.release();
      return null;
    }

    let released = false;
    let releasePromise: Promise<void> | undefined;

    const release = (): Promise<void> => {
      if (releasePromise) return releasePromise;
      releasePromise = (async () => {
        let destroyError: Error | undefined;
        try {
          const result = await client.query<{ readonly released: boolean }>(
            PG_ADVISORY_UNLOCK_SQL,
            [lockKeyParam],
          );
          if (result.rows[0]?.released !== true) {
            destroyError = new Error(
              `pg_advisory_unlock returned false for (${namespace}, ${key})`,
            );
            onUnlockError?.(destroyError, { namespace, key, lockKey });
          }
        } catch (error) {
          destroyError = error instanceof Error ? error : new Error(String(error));
          onUnlockError?.(error, { namespace, key, lockKey });
        } finally {
          released = true;
          client.release(destroyError);
        }
      })();
      return releasePromise;
    };

    return {
      namespace,
      key,
      lockKey,
      get released() {
        return released;
      },
      release,
      [Symbol.asyncDispose]: release,
    };
  };

  return {
    tryAcquire,
    withLock: (namespace, key, fn) => runWithLease({ tryAcquire }, namespace, key, fn),
  };
}
