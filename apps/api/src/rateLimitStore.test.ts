// FILE: rateLimitStore.test.ts
// Purpose: Unit tests for memory and PostgreSQL RateLimitStore implementations
//          (fixed + sliding windows, atomic rollover, multi-instance sharing,
//          prepared parameterized queries, fail-closed/fail-open policies,
//          bounded memory, and createRateLimiter wiring).

import type pg from "pg";
import { describe, expect, it, vi } from "vitest";

import { createRateLimiter } from "./rateLimit";
import {
  buildRateLimitBucketsDdl,
  createMemoryRateLimitStore,
  createPostgresRateLimitStore,
  hashRateLimitBucketKey,
  type PgQueryConfig,
  type PgQueryResult,
  type PgQueryable,
} from "./rateLimitStore";

type SimulatedBucketRow = {
  bucket_key: string;
  window_start_ms: number;
  hit_count: number;
  prev_window_start_ms: number;
  prev_hit_count: number;
  last_allowed: boolean;
  expires_at_ms: number;
};

/**
 * Faithful stateful simulator for the PostgreSQL bucket table.
 * Verifies prepared statement naming, strict parameterization (zero raw key
 * interpolation), atomic rollover math, and bounded ctid batch deletes.
 */
function createFakePgDb() {
  const buckets = new Map<string, SimulatedBucketRow>();
  const recordedQueries: PgQueryConfig[] = [];
  let failNextWith: Error | null = null;

  const db: PgQueryable = {
    async query<Row extends Record<string, unknown> = Record<string, unknown>>(
      config: PgQueryConfig,
    ): Promise<PgQueryResult<Row>> {
      recordedQueries.push(config);
      if (failNextWith) {
        const err = failNextWith;
        failNextWith = null;
        throw err;
      }

      if (config.text.startsWith("INSERT INTO ")) {
        const [bucketKey, windowStartMs, expiresAtMs, limit, prevWindowStartMs, prevWeight] =
          config.values as [string, number, number, number, number, number];

        const existing = buckets.get(bucketKey);
        if (!existing) {
          const inserted: SimulatedBucketRow = {
            bucket_key: bucketKey,
            window_start_ms: windowStartMs,
            hit_count: 1,
            prev_window_start_ms: 0,
            prev_hit_count: 0,
            last_allowed: true,
            expires_at_ms: expiresAtMs,
          };
          buckets.set(bucketKey, inserted);
          return { rows: [{ ...inserted } as unknown as Row], rowCount: 1 };
        }

        const isNewWindow = existing.window_start_ms < windowStartMs;
        const effectiveCurr = isNewWindow ? 0 : existing.hit_count;
        const effectivePrev = isNewWindow
          ? existing.window_start_ms === prevWindowStartMs
            ? existing.hit_count
            : 0
          : existing.prev_window_start_ms === prevWindowStartMs
            ? existing.prev_hit_count
            : 0;
        const canAllow = effectiveCurr + effectivePrev * prevWeight + 1 <= limit;

        const updated: SimulatedBucketRow = {
          bucket_key: bucketKey,
          prev_window_start_ms: isNewWindow
            ? existing.window_start_ms
            : existing.prev_window_start_ms,
          prev_hit_count: isNewWindow ? existing.hit_count : existing.prev_hit_count,
          window_start_ms: Math.max(existing.window_start_ms, windowStartMs),
          hit_count: canAllow ? effectiveCurr + 1 : effectiveCurr,
          last_allowed: canAllow,
          expires_at_ms: Math.max(existing.expires_at_ms, expiresAtMs),
        };
        buckets.set(bucketKey, updated);
        return { rows: [{ ...updated } as unknown as Row], rowCount: 1 };
      }

      if (config.text.startsWith("DELETE FROM ")) {
        const [nowMs, batchSize] = config.values as [number, number];
        let deleted = 0;
        for (const [key, row] of buckets) {
          if (deleted >= batchSize) break;
          if (row.expires_at_ms <= nowMs) {
            buckets.delete(key);
            deleted += 1;
          }
        }
        return { rows: [], rowCount: deleted };
      }

      throw new Error(`Unexpected SQL statement: ${config.text}`);
    },
  };

  return {
    db,
    buckets,
    recordedQueries,
    failNext(error: Error) {
      failNextWith = error;
    },
  };
}

const acceptPgPoolAsQueryable = (pool: pg.Pool): PgQueryable => pool;
const acceptPgClientAsQueryable = (client: pg.PoolClient): PgQueryable => client;

describe("rateLimitStore", () => {
  it("keeps pg.Pool and pg.PoolClient structurally compatible with PgQueryable", () => {
    expect(typeof acceptPgPoolAsQueryable).toBe("function");
    expect(typeof acceptPgClientAsQueryable).toBe("function");
  });

  it("derives collision-free PII-free bucket keys across namespace boundaries", () => {
    const a = hashRateLimitBucketKey("otp-send", "user@example.test");
    const b = hashRateLimitBucketKey("otp-send", "user@example.test");
    const c = hashRateLimitBucketKey("otp-auth", "user@example.test");
    const boundary1 = hashRateLimitBucketKey("ab", "c");
    const boundary2 = hashRateLimitBucketKey("a", "bc");

    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toContain("user@example.test");
    expect(a).not.toBe(c);
    expect(boundary1).not.toBe(boundary2);
  });

  it("builds RLS-enabled DDL and rejects unsafe table/schema identifiers", () => {
    const ddl = buildRateLimitBucketsDdl({ schemaName: "public", tableName: "rate_limits" });
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS "public"."rate_limits"');
    expect(ddl).toContain('ALTER TABLE "public"."rate_limits" ENABLE ROW LEVEL SECURITY;');

    expect(() => buildRateLimitBucketsDdl({ tableName: "buckets; DROP TABLE users" })).toThrow(
      RangeError,
    );
    expect(() =>
      createPostgresRateLimitStore({
        db: createFakePgDb().db,
        schemaName: "bad-schema",
      }),
    ).toThrow(RangeError);
  });

  describe("createMemoryRateLimitStore", () => {
    it("supports fixed-window rollover with exact remaining and resetAtMs metadata", () => {
      let clock = 10_250;
      const store = createMemoryRateLimitStore({ mode: "fixed", now: () => clock });

      expect(store.consumeSync({ key: "k", limit: 2, windowMs: 1_000 })).toEqual({
        allowed: true,
        remaining: 1,
        limit: 2,
        resetAtMs: 11_000,
      });
      clock = 10_999;
      expect(store.consumeSync({ key: "k", limit: 2, windowMs: 1_000 })).toEqual({
        allowed: true,
        remaining: 0,
        limit: 2,
        resetAtMs: 11_000,
      });
      expect(store.consumeSync({ key: "k", limit: 2, windowMs: 1_000 })).toEqual({
        allowed: false,
        remaining: 0,
        limit: 2,
        resetAtMs: 11_000,
      });

      // Crossing the 11_000 boundary rolls over cleanly into a new bucket.
      clock = 11_000;
      expect(store.consumeSync({ key: "k", limit: 2, windowMs: 1_000 })).toEqual({
        allowed: true,
        remaining: 1,
        limit: 2,
        resetAtMs: 12_000,
      });
    });

    it("enforces hard bounded memory via maxKeys even under an active unique-key flood", () => {
      let clock = 1_000;
      const store = createMemoryRateLimitStore({
        mode: "sliding",
        now: () => clock,
        pruneThreshold: 2,
        maxKeys: 16,
      });

      for (let i = 0; i < 200; i += 1) {
        const decision = store.consumeSync({ key: `flood-${i}`, limit: 5, windowMs: 60_000 });
        expect(decision.allowed).toBe(true);
        expect(store.size()).toBeLessThanOrEqual(16);
      }

      // Advancing past expiry reclaims all remaining entries on explicit prune().
      clock = 70_000;
      expect(store.prune()).toBe(16);
      expect(store.size()).toBe(0);
    });

    it("denies immediately when limit <= 0 and rejects non-positive windowMs", () => {
      const store = createMemoryRateLimitStore({ now: () => 5_000 });
      expect(store.consumeSync({ key: "k", limit: 0, windowMs: 1_000 })).toEqual({
        allowed: false,
        remaining: 0,
        limit: 0,
        resetAtMs: 6_000,
      });
      expect(store.size()).toBe(0);
      expect(() => store.consumeSync({ key: "k", limit: 1, windowMs: 0 })).toThrow(RangeError);
    });
  });

  describe("createPostgresRateLimitStore", () => {
    it("shares fixed-window quotas across multiple instances using parameterized prepared queries", async () => {
      let clock = 10_100;
      const fake = createFakePgDb();

      const instanceA = createPostgresRateLimitStore({
        db: fake.db,
        mode: "fixed",
        namespace: "otp-send",
        now: () => clock,
      });
      const instanceB = createPostgresRateLimitStore({
        db: fake.db,
        mode: "fixed",
        namespace: "otp-send",
        now: () => clock,
      });

      const rawKey = "203.0.113.42; DROP TABLE users; --";
      const d1 = await instanceA.consume({ key: rawKey, limit: 3, windowMs: 1_000 });
      const d2 = await instanceB.consume({ key: rawKey, limit: 3, windowMs: 1_000 });
      const d3 = await instanceA.consume({ key: rawKey, limit: 3, windowMs: 1_000 });
      const d4 = await instanceB.consume({ key: rawKey, limit: 3, windowMs: 1_000 });

      expect(d1).toEqual({ allowed: true, remaining: 2, limit: 3, resetAtMs: 11_000 });
      expect(d2).toEqual({ allowed: true, remaining: 1, limit: 3, resetAtMs: 11_000 });
      expect(d3).toEqual({ allowed: true, remaining: 0, limit: 3, resetAtMs: 11_000 });
      expect(d4).toEqual({ allowed: false, remaining: 0, limit: 3, resetAtMs: 11_000 });

      // Denied hits must NOT inflate hit_count past limit.
      const storedRow = fake.buckets.get(hashRateLimitBucketKey("otp-send", rawKey));
      expect(storedRow?.hit_count).toBe(3);

      // Every query uses a prepared statement name <= 63 chars and never interpolates rawKey.
      expect(fake.recordedQueries).toHaveLength(4);
      for (const query of fake.recordedQueries) {
        expect(query.name).toBeTruthy();
        expect(query.name!.length).toBeLessThanOrEqual(63);
        expect(query.text).not.toContain(rawKey);
        expect(query.text).toContain("$1");
        expect(query.values?.[0]).toBe(hashRateLimitBucketKey("otp-send", rawKey));
      }

      // Window rollover resets cleanly across both instances.
      clock = 11_000;
      const d5 = await instanceB.consume({ key: rawKey, limit: 3, windowMs: 1_000 });
      expect(d5).toEqual({ allowed: true, remaining: 2, limit: 3, resetAtMs: 12_000 });
    });

    it("enforces weighted sliding-window rollover across adjacent windows without counter inflation on denials", async () => {
      let clock = 0;
      const fake = createFakePgDb();
      const store = createPostgresRateLimitStore({
        db: fake.db,
        mode: "sliding",
        namespace: "grants",
        now: () => clock,
      });

      // Fill window [0, 1000) to limit=2.
      expect((await store.consume({ key: "user-1", limit: 2, windowMs: 1_000 })).allowed).toBe(
        true,
      );
      clock = 500;
      expect((await store.consume({ key: "user-1", limit: 2, windowMs: 1_000 })).allowed).toBe(
        true,
      );
      expect((await store.consume({ key: "user-1", limit: 2, windowMs: 1_000 })).allowed).toBe(
        false,
      );

      // At t=1200 (20% into next window), prevWeight=0.8 -> 2 * 0.8 + 1 = 2.6 > 2 -> denied.
      clock = 1_200;
      const denied = await store.consume({ key: "user-1", limit: 2, windowMs: 1_000 });
      expect(denied.allowed).toBe(false);
      expect(denied.remaining).toBe(0);

      // At t=1600 (60% into next window), prevWeight=0.4 -> 0 + 2 * 0.4 + 1 = 1.8 <= 2 -> allowed!
      clock = 1_600;
      const allowed = await store.consume({ key: "user-1", limit: 2, windowMs: 1_000 });
      expect(allowed.allowed).toBe(true);
      expect(allowed.remaining).toBe(0);

      // Another hit at t=1600 -> 1 + 2 * 0.4 + 1 = 2.8 > 2 -> denied.
      expect((await store.consume({ key: "user-1", limit: 2, windowMs: 1_000 })).allowed).toBe(
        false,
      );

      // Two windows later (t=3100), prior window expired completely -> full quota available.
      clock = 3_100;
      const fresh = await store.consume({ key: "user-1", limit: 2, windowMs: 1_000 });
      expect(fresh).toEqual({ allowed: true, remaining: 1, limit: 2, resetAtMs: 4_000 });
    });

    it("honors fail-closed and fail-open failure policies and reports errors via onError", async () => {
      const fake = createFakePgDb();
      const onError = vi.fn();

      const failClosed = createPostgresRateLimitStore({
        db: fake.db,
        namespace: "auth",
        failurePolicy: "fail-closed",
        now: () => 5_000,
        onError,
      });
      const failOpen = createPostgresRateLimitStore({
        db: fake.db,
        namespace: "public-read",
        failurePolicy: "fail-open",
        now: () => 5_000,
        onError,
      });

      fake.failNext(new Error("connection pool exhausted"));
      const closedDecision = await failClosed.consume({ key: "ip-1", limit: 5, windowMs: 60_000 });
      expect(closedDecision).toEqual({
        allowed: false,
        remaining: 0,
        limit: 5,
        resetAtMs: 60_000,
        degraded: true,
      });

      fake.failNext(new Error("connection pool exhausted"));
      const openDecision = await failOpen.consume({ key: "ip-1", limit: 5, windowMs: 60_000 });
      expect(openDecision).toEqual({
        allowed: true,
        remaining: 4,
        limit: 5,
        resetAtMs: 60_000,
        degraded: true,
      });

      expect(onError).toHaveBeenCalledTimes(2);
      expect(onError).toHaveBeenNthCalledWith(1, expect.any(Error), {
        namespace: "auth",
        operation: "consume",
      });
      expect(onError).toHaveBeenNthCalledWith(2, expect.any(Error), {
        namespace: "public-read",
        operation: "consume",
      });
    });

    it("prunes expired buckets in bounded batches", async () => {
      let clock = 1_000;
      const fake = createFakePgDb();
      const store = createPostgresRateLimitStore({
        db: fake.db,
        mode: "fixed",
        namespace: "prune-test",
        pruneBatchSize: 2,
        now: () => clock,
      });

      await store.consume({ key: "k1", limit: 5, windowMs: 1_000 });
      await store.consume({ key: "k2", limit: 5, windowMs: 1_000 });
      await store.consume({ key: "k3", limit: 5, windowMs: 1_000 });
      expect(fake.buckets.size).toBe(3);

      // Not yet expired at t=1500.
      clock = 1_500;
      expect(await store.prune?.()).toBe(0);
      expect(fake.buckets.size).toBe(3);

      // Expired at t=2000; bounded batch removes 2 first, then the remaining 1.
      clock = 2_000;
      expect(await store.prune?.()).toBe(2);
      expect(fake.buckets.size).toBe(1);
      expect(await store.prune?.()).toBe(1);
      expect(fake.buckets.size).toBe(0);
    });
  });

  describe("createRateLimiter optional store wiring", () => {
    it("wires an optional PostgreSQL store into createRateLimiter without altering single-instance sync default", async () => {
      let clock = 1_000;
      const fake = createFakePgDb();
      const pgStore = createPostgresRateLimitStore({
        db: fake.db,
        mode: "fixed",
        namespace: "wired-route",
        now: () => clock,
      });

      const distributedLimiterA = createRateLimiter({
        limit: 2,
        windowMs: 10_000,
        now: () => clock,
        store: pgStore,
      });
      const distributedLimiterB = createRateLimiter({
        limit: 2,
        windowMs: 10_000,
        now: () => clock,
        store: pgStore,
      });

      expect(await distributedLimiterA.tryConsumeAsync("acct-1")).toBe(true);
      expect(await distributedLimiterB.tryConsumeAsync("acct-1")).toBe(true);
      const blocked = await distributedLimiterA.consumeAsync("acct-1");
      expect(blocked.allowed).toBe(false);
      expect(blocked.remaining).toBe(0);

      // Default single-instance limiter stays synchronous and independent.
      const localLimiter = createRateLimiter({ limit: 1, windowMs: 10_000, now: () => clock });
      expect(localLimiter.tryConsume("acct-1")).toBe(true);
      expect(localLimiter.tryConsume("acct-1")).toBe(false);
      expect(await localLimiter.tryConsumeAsync("acct-2")).toBe(true);
      expect(await localLimiter.tryConsumeAsync("acct-2")).toBe(false);

      // Fixed-window SyncRateLimitStore also supports both sync and async APIs.
      const fixedSyncLimiter = createRateLimiter({
        limit: 1,
        windowMs: 1_000,
        now: () => clock,
        store: createMemoryRateLimitStore({ mode: "fixed", now: () => clock }),
      });
      expect(fixedSyncLimiter.tryConsume("acct-3")).toBe(true);
      expect(fixedSyncLimiter.tryConsume("acct-3")).toBe(false);
      clock = 2_000;
      expect(await fixedSyncLimiter.tryConsumeAsync("acct-3")).toBe(true);
    });

    it("triggers opportunistic bounded pruning when pruneEveryNConsumes is configured", async () => {
      let clock = 1_000;
      const fake = createFakePgDb();
      const store = createPostgresRateLimitStore({
        db: fake.db,
        mode: "fixed",
        namespace: "auto-prune",
        pruneEveryNConsumes: 2,
        pruneBatchSize: 10,
        now: () => clock,
      });

      await store.consume({ key: "expired-1", limit: 5, windowMs: 1_000 });
      clock = 5_000;
      await store.consume({ key: "fresh-2", limit: 5, windowMs: 1_000 });
      // Allow the non-blocking opportunistic prune promise to settle.
      await Promise.resolve();

      expect(fake.recordedQueries.some((q) => q.text.startsWith("DELETE FROM "))).toBe(true);
      expect(fake.buckets.has(hashRateLimitBucketKey("auto-prune", "expired-1"))).toBe(false);
      expect(fake.buckets.has(hashRateLimitBucketKey("auto-prune", "fresh-2"))).toBe(true);
    });
  });
});
