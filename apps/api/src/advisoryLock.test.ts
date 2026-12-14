// FILE: advisoryLock.test.ts
// Purpose: Unit tests for AdvisoryLockCoordinator (deterministic 64-bit SHA-256
//          key derivation, in-memory single-flight coordinator, PostgreSQL
//          session-bound pg_try_advisory_lock/pg_advisory_unlock coordinator,
//          try/finally release guarantees, contention, and re-entrancy safety).

import type pg from "pg";
import { describe, expect, it, vi } from "vitest";

import {
  createMemoryAdvisoryLockCoordinator,
  createPostgresAdvisoryLockCoordinator,
  deriveAdvisoryLockKey,
  formatAdvisoryLockKey,
  type PgAdvisoryLockClient,
  type PgAdvisoryLockPool,
} from "./advisoryLock";

type FakeClientRecord = {
  readonly id: number;
  readonly queries: Array<{ readonly text: string; readonly values: readonly unknown[] }>;
  released: boolean;
  releaseError?: Error | boolean | undefined;
};

/**
 * Simulates PostgreSQL session-level advisory locks across pooled connections.
 * Each `connect()` creates an independent PG session; `pg_try_advisory_lock`
 * holds locks per session, `pg_advisory_unlock` only unlocks locks owned by
 * that session, and destroying a session (`release(err)`) automatically drops
 * its server-side session locks just like PostgreSQL does on disconnect.
 */
function createFakePgAdvisoryPool(options?: {
  readonly failAcquireOnce?: Error;
  readonly failUnlockOnce?: Error;
  readonly unlockReturnsFalseOnce?: boolean;
}) {
  let nextClientId = 1;
  // lockKeyParam -> owning session id
  const sessionLocks = new Map<string, number>();
  const clients: FakeClientRecord[] = [];
  let failAcquireOnce = options?.failAcquireOnce;
  let failUnlockOnce = options?.failUnlockOnce;
  let unlockReturnsFalseOnce = options?.unlockReturnsFalseOnce ?? false;

  const pool: PgAdvisoryLockPool = {
    async connect(): Promise<PgAdvisoryLockClient> {
      const id = nextClientId;
      nextClientId += 1;
      const record: FakeClientRecord = {
        id,
        queries: [],
        released: false,
      };
      clients.push(record);

      return {
        async query<Row extends Record<string, unknown> = Record<string, unknown>>(
          text: string,
          values: unknown[] = [],
        ) {
          record.queries.push({ text, values: [...values] });
          const lockKeyParam = String(values[0] ?? "");

          if (text.includes("pg_try_advisory_lock")) {
            if (failAcquireOnce) {
              const err = failAcquireOnce;
              failAcquireOnce = undefined;
              throw err;
            }
            const currentOwner = sessionLocks.get(lockKeyParam);
            if (currentOwner !== undefined && currentOwner !== id) {
              return { rows: [{ acquired: false } as unknown as Row] };
            }
            sessionLocks.set(lockKeyParam, id);
            return { rows: [{ acquired: true } as unknown as Row] };
          }

          if (text.includes("pg_advisory_unlock")) {
            if (failUnlockOnce) {
              const err = failUnlockOnce;
              failUnlockOnce = undefined;
              throw err;
            }
            if (unlockReturnsFalseOnce) {
              unlockReturnsFalseOnce = false;
              return { rows: [{ released: false } as unknown as Row] };
            }
            const currentOwner = sessionLocks.get(lockKeyParam);
            if (currentOwner === id) {
              sessionLocks.delete(lockKeyParam);
              return { rows: [{ released: true } as unknown as Row] };
            }
            return { rows: [{ released: false } as unknown as Row] };
          }

          throw new Error(`Unexpected SQL in fake advisory pool: ${text}`);
        },
        release(err?: Error | boolean) {
          record.released = true;
          record.releaseError = err;
          if (err) {
            // Destroying the connection drops any server-side session locks it held.
            for (const [key, owner] of sessionLocks) {
              if (owner === id) sessionLocks.delete(key);
            }
          }
        },
      };
    },
  };

  return { pool, sessionLocks, clients };
}

const acceptPgPoolAsAdvisoryPool = (pool: pg.Pool): PgAdvisoryLockPool => pool;

describe("advisoryLock", () => {
  it("keeps pg.Pool structurally compatible with PgAdvisoryLockPool", () => {
    expect(typeof acceptPgPoolAsAdvisoryPool).toBe("function");
  });

  describe("deriveAdvisoryLockKey", () => {
    const MIN_PG_BIGINT = -(1n << 63n);
    const MAX_PG_BIGINT = (1n << 63n) - 1n;

    it("produces deterministic signed 64-bit PostgreSQL bigint keys with collision-free framing", () => {
      const k1 = deriveAdvisoryLockKey("cleanup", "stale-hosts");
      const k2 = deriveAdvisoryLockKey("cleanup", "stale-hosts");
      expect(k1).toBe(k2);
      expect(k1).toBeGreaterThanOrEqual(MIN_PG_BIGINT);
      expect(k1).toBeLessThanOrEqual(MAX_PG_BIGINT);
      expect(formatAdvisoryLockKey(k1)).toBe(k1.toString(10));

      // Boundary permutations must never collide.
      expect(deriveAdvisoryLockKey("ab", "c")).not.toBe(deriveAdvisoryLockKey("a", "bc"));
      expect(deriveAdvisoryLockKey("a:b", "c")).not.toBe(deriveAdvisoryLockKey("a", "b:c"));
      expect(deriveAdvisoryLockKey("a\0b", "c")).not.toBe(deriveAdvisoryLockKey("a", "b\0c"));
    });

    it("rejects empty or whitespace-only namespace or key", () => {
      expect(() => deriveAdvisoryLockKey("", "key")).toThrow(RangeError);
      expect(() => deriveAdvisoryLockKey("   ", "key")).toThrow(RangeError);
      expect(() => deriveAdvisoryLockKey("ns", "")).toThrow(RangeError);
      expect(() => deriveAdvisoryLockKey("ns", "  ")).toThrow(RangeError);
    });
  });

  describe("createMemoryAdvisoryLockCoordinator", () => {
    it("enforces single-flight mutual exclusion under contention and releases cleanly", async () => {
      const coordinator = createMemoryAdvisoryLockCoordinator();
      let activeInside = 0;
      let maxConcurrent = 0;

      const results = await Promise.all(
        Array.from({ length: 12 }, (_, idx) =>
          coordinator.withLock("sweep", "live-activities", async () => {
            activeInside += 1;
            maxConcurrent = Math.max(maxConcurrent, activeInside);
            await Promise.resolve();
            activeInside -= 1;
            return idx;
          }),
        ),
      );

      expect(maxConcurrent).toBe(1);
      const winners = results.filter((r) => r.acquired);
      const losers = results.filter((r) => !r.acquired);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(11);

      // Lock is released once the winner finishes.
      const followUp = await coordinator.withLock("sweep", "live-activities", () => "ok");
      expect(followUp).toEqual({ acquired: true, value: "ok" });
    });

    it("refuses nested re-entrancy on the same key without deadlocking while allowing distinct keys", async () => {
      const coordinator = createMemoryAdvisoryLockCoordinator();

      const outer = await coordinator.withLock("billing", "flush", async () => {
        const nestedSame = await coordinator.withLock("billing", "flush", () => "should-not-run");
        const nestedOtherKey = await coordinator.withLock("billing", "other", () => "allowed-key");
        const nestedOtherNs = await coordinator.withLock("artifacts", "flush", () => "allowed-ns");
        return { nestedSame, nestedOtherKey, nestedOtherNs };
      });

      expect(outer).toEqual({
        acquired: true,
        value: {
          nestedSame: { acquired: false },
          nestedOtherKey: { acquired: true, value: "allowed-key" },
          nestedOtherNs: { acquired: true, value: "allowed-ns" },
        },
      });
    });

    it("guarantees try/finally release when the callback throws synchronously or rejects asynchronously", async () => {
      const coordinator = createMemoryAdvisoryLockCoordinator();

      await expect(
        coordinator.withLock("cleanup", "tunnels", () => {
          throw new Error("sync-boom");
        }),
      ).rejects.toThrow("sync-boom");

      await expect(
        coordinator.withLock("cleanup", "tunnels", async () => {
          await Promise.resolve();
          throw new Error("async-boom");
        }),
      ).rejects.toThrow("async-boom");

      const afterErrors = await coordinator.withLock("cleanup", "tunnels", () => "recovered");
      expect(afterErrors).toEqual({ acquired: true, value: "recovered" });
    });

    it("keeps double release idempotent and prevents a stale lease from unlocking a new holder", async () => {
      const coordinator = createMemoryAdvisoryLockCoordinator();

      const lease1 = await coordinator.tryAcquire("ns", "k");
      expect(lease1).not.toBeNull();
      await lease1!.release();
      expect(lease1!.released).toBe(true);

      const lease2 = await coordinator.tryAcquire("ns", "k");
      expect(lease2).not.toBeNull();

      // Re-releasing stale lease1 must be a complete no-op and leave lease2 intact.
      await lease1!.release();
      expect(await coordinator.tryAcquire("ns", "k")).toBeNull();

      await lease2!.release();
      expect(await coordinator.tryAcquire("ns", "k")).not.toBeNull();
    });

    it("supports Symbol.asyncDispose for explicit await-using blocks", async () => {
      const coordinator = createMemoryAdvisoryLockCoordinator();
      {
        await using lease = await coordinator.tryAcquire("dispose", "job-1");
        expect(lease).not.toBeNull();
        expect(await coordinator.tryAcquire("dispose", "job-1")).toBeNull();
      }
      const next = await coordinator.tryAcquire("dispose", "job-1");
      expect(next).not.toBeNull();
      await next!.release();
    });
  });

  describe("createPostgresAdvisoryLockCoordinator", () => {
    it("acquires and unlocks on the exact same dedicated PG session and prevents multi-instance contention", async () => {
      const fake = createFakePgAdvisoryPool();
      const instanceA = createPostgresAdvisoryLockCoordinator({ pool: fake.pool });
      const instanceB = createPostgresAdvisoryLockCoordinator({ pool: fake.pool });

      const expectedKeyParam = formatAdvisoryLockKey(deriveAdvisoryLockKey("cleanup", "hosts"));

      const result = await instanceA.withLock("cleanup", "hosts", async (lease) => {
        expect(lease.lockKey).toBe(deriveAdvisoryLockKey("cleanup", "hosts"));
        expect(fake.sessionLocks.has(expectedKeyParam)).toBe(true);

        // Concurrent second instance contends and releases its client immediately without unlocking.
        const contender = await instanceB.withLock("cleanup", "hosts", () => "never");
        expect(contender).toEqual({ acquired: false });

        // Re-entrant nested call on the same instance also uses a separate pooled session and contends cleanly.
        const nested = await instanceA.withLock("cleanup", "hosts", () => "never");
        expect(nested).toEqual({ acquired: false });

        return "ran-once";
      });

      expect(result).toEqual({ acquired: true, value: "ran-once" });
      expect(fake.sessionLocks.size).toBe(0);
      expect(fake.clients).toHaveLength(3);

      // Client 1 acquired and unlocked on the same connection, then returned cleanly to pool.
      const ownerClient = fake.clients[0]!;
      expect(ownerClient.queries).toEqual([
        {
          text: "SELECT pg_try_advisory_lock($1::bigint) AS acquired",
          values: [expectedKeyParam],
        },
        {
          text: "SELECT pg_advisory_unlock($1::bigint) AS released",
          values: [expectedKeyParam],
        },
      ]);
      expect(ownerClient.released).toBe(true);
      expect(ownerClient.releaseError).toBeUndefined();

      // Contending clients ran only pg_try_advisory_lock and returned cleanly without pg_advisory_unlock.
      for (const contenderClient of fake.clients.slice(1)) {
        expect(contenderClient.queries).toHaveLength(1);
        expect(contenderClient.queries[0]!.text).toContain("pg_try_advisory_lock");
        expect(contenderClient.released).toBe(true);
        expect(contenderClient.releaseError).toBeUndefined();
      }
    });

    it("guarantees unlock and client release in try/finally even when the callback throws", async () => {
      const fake = createFakePgAdvisoryPool();
      const coordinator = createPostgresAdvisoryLockCoordinator({ pool: fake.pool });

      await expect(
        coordinator.withLock("billing", "reconcile", async () => {
          throw new Error("handler-failure");
        }),
      ).rejects.toThrow("handler-failure");

      expect(fake.sessionLocks.size).toBe(0);
      expect(fake.clients).toHaveLength(1);
      expect(fake.clients[0]!.queries).toHaveLength(2);
      expect(fake.clients[0]!.released).toBe(true);
      expect(fake.clients[0]!.releaseError).toBeUndefined();
    });

    it("destroys the PG client if pg_advisory_unlock fails or returns false, preserving original handler errors", async () => {
      const onUnlockError = vi.fn();
      const fake = createFakePgAdvisoryPool({
        failUnlockOnce: new Error("socket closed during unlock"),
      });
      const coordinator = createPostgresAdvisoryLockCoordinator({
        pool: fake.pool,
        onUnlockError,
      });

      await expect(
        coordinator.withLock("billing", "sync", async () => {
          throw new Error("primary-work-error");
        }),
      ).rejects.toThrow("primary-work-error");

      expect(onUnlockError).toHaveBeenCalledTimes(1);
      expect(fake.clients[0]!.released).toBe(true);
      expect(fake.clients[0]!.releaseError).toBeInstanceOf(Error);
      // Destroying the connection releases the server-side session lock cleanly.
      expect(fake.sessionLocks.size).toBe(0);

      // Also verify unlock returning released=false destroys the connection instead of returning it to pool.
      const fakeFalse = createFakePgAdvisoryPool({ unlockReturnsFalseOnce: true });
      const onFalseUnlock = vi.fn();
      const coordFalse = createPostgresAdvisoryLockCoordinator({
        pool: fakeFalse.pool,
        onUnlockError: onFalseUnlock,
      });
      const ok = await coordFalse.withLock("billing", "sync", () => 42);
      expect(ok).toEqual({ acquired: true, value: 42 });
      expect(onFalseUnlock).toHaveBeenCalledTimes(1);
      expect(fakeFalse.clients[0]!.releaseError).toBeInstanceOf(Error);
      expect(fakeFalse.sessionLocks.size).toBe(0);
    });

    it("destroys the checked-out client if pg_try_advisory_lock itself throws", async () => {
      const fake = createFakePgAdvisoryPool({
        failAcquireOnce: new Error("statement timeout"),
      });
      const coordinator = createPostgresAdvisoryLockCoordinator({ pool: fake.pool });

      await expect(coordinator.tryAcquire("cleanup", "hosts")).rejects.toThrow("statement timeout");
      expect(fake.clients).toHaveLength(1);
      expect(fake.clients[0]!.released).toBe(true);
      expect(fake.clients[0]!.releaseError).toBeInstanceOf(Error);
    });

    it("makes concurrent and repeated lease.release() calls strictly idempotent", async () => {
      const fake = createFakePgAdvisoryPool();
      const coordinator = createPostgresAdvisoryLockCoordinator({ pool: fake.pool });

      const lease = await coordinator.tryAcquire("idempotent", "key");
      expect(lease).not.toBeNull();

      await Promise.all([lease!.release(), lease!.release(), lease!.release()]);
      expect(lease!.released).toBe(true);
      expect(
        fake.clients[0]!.queries.filter((q) => q.text.includes("pg_advisory_unlock")),
      ).toHaveLength(1);
    });
  });
});
