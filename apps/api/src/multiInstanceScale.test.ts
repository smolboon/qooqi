// FILE: multiInstanceScale.test.ts
// Purpose: Unit & runtime integration tests for multi-instance PostgreSQL
//          rate-limit sharing across concurrent API instances, fail-closed vs
//          fail-open route behavior, advisory-lock single-flight execution on
//          artifactMigration and maintenance sweeps, and backward-compatible
//          default in-memory single-instance behavior (no TEST_DATABASE_URL needed).

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createMemoryAdvisoryLockCoordinator,
  createPostgresAdvisoryLockCoordinator,
  type PgAdvisoryLockClient,
  type PgAdvisoryLockPool,
} from "./advisoryLock";
import { createApp } from "./app";
import {
  ARTIFACT_SWEEP_LOCK_KEY,
  ARTIFACT_SWEEP_LOCK_NAMESPACE,
  sweepArtifactStorage,
  sweepArtifactStorageLocked,
} from "./artifactMigration";
import type { ArtifactStorage } from "./artifactStorage";
import type * as schema from "./db/schema";
import { createIdentityAdapters } from "./identity";
import {
  createPostgresRateLimitStore,
  type PgQueryConfig,
  type PgQueryResult,
  type PgQueryable,
} from "./rateLimitStore";
import { registerArtifactRoutes } from "./routes/artifacts";
import {
  AUTHORIZE_RATE_LIMIT_PER_MINUTE,
  createV1Routes,
  OTP_SEND_RATE_LIMIT_PER_MINUTE,
} from "./routes/v1";
import { startFakeWorkos, type FakeWorkos } from "./testing/fakeWorkos";

type SimulatedBucketRow = {
  bucket_key: string;
  window_start_ms: number;
  hit_count: number;
  prev_window_start_ms: number;
  prev_hit_count: number;
  last_allowed: boolean;
  expires_at_ms: number;
};

/** Stateful mocked PostgreSQL SQL client shared across simulated API instances. */
function createSharedFakePgRateLimitDb() {
  const buckets = new Map<string, SimulatedBucketRow>();
  const queries: PgQueryConfig[] = [];
  let failAllWith: Error | null = null;

  const db: PgQueryable = {
    async query<Row extends Record<string, unknown> = Record<string, unknown>>(
      config: PgQueryConfig,
    ): Promise<PgQueryResult<Row>> {
      queries.push(config);
      if (failAllWith) {
        throw failAllWith;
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
    queries,
    setFailure(error: Error | null) {
      failAllWith = error;
    },
  };
}

/** Shared mocked PostgreSQL advisory-lock pool simulating session-level locks across instances. */
function createSharedFakePgAdvisoryPool() {
  let nextClientId = 1;
  const sessionLocks = new Map<string, number>();
  let totalTryLocks = 0;
  let totalUnlocks = 0;

  const pool: PgAdvisoryLockPool = {
    async connect(): Promise<PgAdvisoryLockClient> {
      const id = nextClientId;
      nextClientId += 1;
      return {
        async query<Row extends Record<string, unknown> = Record<string, unknown>>(
          text: string,
          values: unknown[] = [],
        ) {
          const lockKey = String(values[0] ?? "");
          if (text.includes("pg_try_advisory_lock")) {
            totalTryLocks += 1;
            const holder = sessionLocks.get(lockKey);
            if (holder !== undefined && holder !== id) {
              return { rows: [{ acquired: false } as unknown as Row] };
            }
            sessionLocks.set(lockKey, id);
            return { rows: [{ acquired: true } as unknown as Row] };
          }
          if (text.includes("pg_advisory_unlock")) {
            totalUnlocks += 1;
            if (sessionLocks.get(lockKey) === id) {
              sessionLocks.delete(lockKey);
              return { rows: [{ released: true } as unknown as Row] };
            }
            return { rows: [{ released: false } as unknown as Row] };
          }
          throw new Error(`Unexpected advisory SQL: ${text}`);
        },
        release(err?: Error | boolean) {
          if (err) {
            for (const [k, owner] of sessionLocks) {
              if (owner === id) sessionLocks.delete(k);
            }
          }
        },
      };
    },
  };

  return {
    pool,
    sessionLocks,
    counts: () => ({ totalTryLocks, totalUnlocks }),
  };
}

function createFakeDrizzleDbForArtifactSweep(onUpdate: () => Promise<Array<{ key: string }>>) {
  const selectChain = {
    from: () => selectChain,
    where: () => selectChain,
    orderBy: () => selectChain,
    limit: () => selectChain,
    for: () => selectChain,
  };
  const updateChain = {
    set: () => updateChain,
    where: () => updateChain,
    returning: () => onUpdate(),
  };
  return {
    select: () => selectChain,
    update: () => updateChain,
  } as unknown as NodePgDatabase<typeof schema>;
}

const authorizeRequestBody = JSON.stringify({
  provider: "github",
  redirectUri: "http://127.0.0.1:43210/callback",
  codeChallenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
  state: "state_multi_instance_test",
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("multi-instance API scale wiring", () => {
  let workos: FakeWorkos;

  beforeAll(async () => {
    workos = await startFakeWorkos();
  });

  afterAll(async () => {
    await workos.close();
  });

  async function mountV1Instance(options?: {
    rateLimitStore?: Parameters<typeof createV1Routes>[0]["rateLimitStore"];
    trustedProxyHops?: number;
  }) {
    const config = workos.config({
      databaseUrl: "postgres://synthetic:synthetic-pw@127.0.0.1:1/unused",
    });
    const fakeDb = {} as NodePgDatabase<typeof schema>;
    const identity = await createIdentityAdapters(config, fakeDb);
    const app = new Hono();
    app.route(
      "/api/v1",
      createV1Routes({
        verifier: identity.verifier,
        grants: identity.grants,
        signing: identity.signing,
        hostKeys: identity.hostKeys,
        devices: identity.devices,
        hostGrants: identity.hostGrants,
        hostSecrets: identity.hostSecrets,
        accountBaseUrl: config.baseUrl,
        apiIssuer: config.apiPublicUrl,
        db: fakeDb,
        trustedProxyHops: options?.trustedProxyHops ?? 1,
        ...(options?.rateLimitStore ? { rateLimitStore: options.rateLimitStore } : {}),
      }),
    );
    return { app, close: () => identity.close() };
  }

  describe("multi-instance concurrent rate limiting across routes", () => {
    it("enforces exact combined quotas across two API instances sharing a mocked Postgres store and isolates route namespaces", async () => {
      const clock = 100_000;
      const sharedPg = createSharedFakePgRateLimitDb();
      const storeFactory = (namespace: string) =>
        createPostgresRateLimitStore({
          db: sharedPg.db,
          mode: "sliding",
          namespace,
          now: () => clock,
        });

      const instanceA = await mountV1Instance({ rateLimitStore: storeFactory });
      const instanceB = await mountV1Instance({ rateLimitStore: storeFactory });

      try {
        const ip = "203.0.113.55";
        const totalAttempts = AUTHORIZE_RATE_LIMIT_PER_MINUTE + 4;

        // Fire concurrent requests alternating between instance A and instance B.
        const responses = await Promise.all(
          Array.from({ length: totalAttempts }, (_, index) => {
            const target = index % 2 === 0 ? instanceA.app : instanceB.app;
            return target.request("/api/v1/auth/authorize", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-forwarded-for": ip,
              },
              body: authorizeRequestBody,
            });
          }),
        );

        const statuses = responses.map((res) => res.status);
        expect(statuses.filter((status) => status === 200)).toHaveLength(
          AUTHORIZE_RATE_LIMIT_PER_MINUTE,
        );
        expect(statuses.filter((status) => status === 429)).toHaveLength(4);
        expect(sharedPg.queries.length).toBe(totalAttempts);

        // Distinct route namespace (otp-send) must stay completely unaffected for the same IP.
        const otpStatuses: number[] = [];
        for (let i = 0; i < OTP_SEND_RATE_LIMIT_PER_MINUTE + 1; i += 1) {
          const target = i % 2 === 0 ? instanceA.app : instanceB.app;
          const res = await target.request("/api/v1/auth/otp/send", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-forwarded-for": ip,
            },
            body: JSON.stringify({ email: `multi-${i}@example.test` }),
          });
          otpStatuses.push(res.status);
        }
        expect(otpStatuses.slice(0, OTP_SEND_RATE_LIMIT_PER_MINUTE)).toEqual(
          Array.from({ length: OTP_SEND_RATE_LIMIT_PER_MINUTE }, () => 202),
        );
        expect(otpStatuses[OTP_SEND_RATE_LIMIT_PER_MINUTE]).toBe(429);
      } finally {
        await instanceA.close();
        await instanceB.close();
      }
    });

    it("enforces shared Postgres rate limits on artifact routes without breaking default sync behavior", async () => {
      const clock = 200_000;
      const sharedPg = createSharedFakePgRateLimitDb();
      const singleStore = createPostgresRateLimitStore({
        db: sharedPg.db,
        mode: "fixed",
        namespace: "shared-artifacts",
        now: () => clock,
      });

      const appA = new Hono();
      const appB = new Hono();
      const fakeDb = {} as NodePgDatabase<typeof schema>;
      const baseDeps = {
        db: fakeDb,
        apiIssuer: "https://api.example.test",
        session: async () => ({ userId: "user-1" }),
        requireAlto: async () => null,
        callerIp: () => "198.51.100.10",
        rateLimitStore: singleStore,
      };
      registerArtifactRoutes(appA, baseDeps);
      registerArtifactRoutes(appB, baseDeps);

      // 120 view quota shared across appA and appB (invalid UUID returns 404 after passing limiter).
      const results = await Promise.all(
        Array.from({ length: 122 }, (_, i) => (i % 2 === 0 ? appA : appB).request("/a/not-a-uuid")),
      );
      expect(results.filter((r) => r.status === 404)).toHaveLength(120);
      expect(results.filter((r) => r.status === 429)).toHaveLength(2);
    });

    it("preserves independent single-instance in-memory sync defaults when no rateLimitStore is passed", async () => {
      const instanceA = await mountV1Instance();
      const instanceB = await mountV1Instance();
      try {
        const ip = "203.0.113.99";
        for (let i = 0; i < AUTHORIZE_RATE_LIMIT_PER_MINUTE; i += 1) {
          const res = await instanceA.app.request("/api/v1/auth/authorize", {
            method: "POST",
            headers: { "content-type": "application/json", "x-forwarded-for": ip },
            body: authorizeRequestBody,
          });
          expect(res.status).toBe(200);
        }
        const blockedOnA = await instanceA.app.request("/api/v1/auth/authorize", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": ip },
          body: authorizeRequestBody,
        });
        expect(blockedOnA.status).toBe(429);

        // Instance B keeps its own independent in-memory quota.
        const allowedOnB = await instanceB.app.request("/api/v1/auth/authorize", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": ip },
          body: authorizeRequestBody,
        });
        expect(allowedOnB.status).toBe(200);
      } finally {
        await instanceA.close();
        await instanceB.close();
      }
    });
  });

  describe("fail-closed vs fail-open store error handling on live routes", () => {
    it("denies requests with 429 on fail-closed store errors and allows them through on fail-open", async () => {
      const sharedPg = createSharedFakePgRateLimitDb();
      sharedPg.setFailure(new Error("postgres://u:secret-dsn-token@10.0.0.1:5432/db down"));
      const onError = vi.fn();

      const failClosedInstance = await mountV1Instance({
        rateLimitStore: (namespace) =>
          createPostgresRateLimitStore({
            db: sharedPg.db,
            namespace,
            failurePolicy: "fail-closed",
            onError,
          }),
      });

      const failOpenInstance = await mountV1Instance({
        rateLimitStore: (namespace) =>
          createPostgresRateLimitStore({
            db: sharedPg.db,
            namespace,
            failurePolicy: "fail-open",
            onError,
          }),
      });

      try {
        const closedRes = await failClosedInstance.app.request("/api/v1/auth/authorize", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.1" },
          body: authorizeRequestBody,
        });
        expect(closedRes.status).toBe(429);
        const closedText = await closedRes.text();
        expect(closedText).not.toContain("secret-dsn-token");
        expect(JSON.parse(closedText)).toMatchObject({ error: "rate_limited" });

        const openRes = await failOpenInstance.app.request("/api/v1/auth/authorize", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.1" },
          body: authorizeRequestBody,
        });
        expect(openRes.status).toBe(200);
        expect(onError).toHaveBeenCalledTimes(2);
      } finally {
        await failClosedInstance.close();
        await failOpenInstance.close();
      }
    });

    it("logs only redacted namespace/operation warnings from createApp when Postgres rate-limit store degrades", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const built = await createApp({
        ...workos.config({
          databaseUrl: "postgres://owner:super-secret-pg-pass@127.0.0.1:1/unused",
        }),
        rateLimit: {
          store: "postgres",
          windowMode: "sliding",
          failurePolicy: "fail-closed",
        },
        trustedProxyHops: 1,
      });

      vi.spyOn(built.pool, "query").mockRejectedValue(
        new Error("connection failed to postgres://owner:super-secret-pg-pass@127.0.0.1:1/unused"),
      );

      try {
        const res = await built.app.request("/api/v1/auth/authorize", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.2" },
          body: authorizeRequestBody,
        });
        expect(res.status).toBe(429);
        expect(warnSpy).toHaveBeenCalledWith(
          "[api] rate-limit store consume degraded (namespace=v1:authorize)",
        );
        expect(warnSpy.mock.calls.flat().join(" ")).not.toContain("super-secret-pg-pass");
      } finally {
        await built.identity.close();
        await built.pool.end();
      }
    });
  });

  describe("advisory-lock single-flight execution for artifactMigration and sweeps", () => {
    it("skips overlapping artifact sweeps across instances while held and guarantees release on completion and error", async () => {
      const fakePool = createSharedFakePgAdvisoryPool();
      const lockA = createPostgresAdvisoryLockCoordinator({ pool: fakePool.pool });
      const lockB = createPostgresAdvisoryLockCoordinator({ pool: fakePool.pool });

      let releaseFirstSweep!: () => void;
      let sweepExecutions = 0;
      const fakeDb = createFakeDrizzleDbForArtifactSweep(async () => {
        sweepExecutions += 1;
        if (sweepExecutions === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstSweep = resolve;
          });
        }
        return [];
      });
      const fakeStorage: ArtifactStorage = {
        put: vi.fn(async () => {}),
        get: vi.fn(async () => ""),
        delete: vi.fn(async () => {}),
      };

      const firstSweep = sweepArtifactStorageLocked(fakeDb, fakeStorage, "read", {
        advisoryLock: lockA,
      });
      // Wait for firstSweep to acquire lock and enter the DB callback.
      await vi.waitFor(() => expect(sweepExecutions).toBe(1));
      expect(fakePool.sessionLocks.size).toBe(1);

      // Concurrent instance B sees the lock is held and skips without touching DB or storage.
      const contender = await sweepArtifactStorageLocked(fakeDb, fakeStorage, "read", {
        advisoryLock: lockB,
      });
      expect(contender).toEqual({ acquired: false });
      expect(sweepExecutions).toBe(1);

      releaseFirstSweep();
      expect(await firstSweep).toEqual({ acquired: true, value: undefined });
      expect(fakePool.sessionLocks.size).toBe(0);

      // Next sweep after release acquires cleanly.
      const afterRelease = await sweepArtifactStorageLocked(fakeDb, fakeStorage, "read", {
        advisoryLock: lockB,
      });
      expect(afterRelease).toEqual({ acquired: true, value: undefined });
      expect(sweepExecutions).toBe(2);
      expect(fakePool.sessionLocks.size).toBe(0);

      // Guaranteed release when sweep throws an error mid-flight.
      const failingDb = createFakeDrizzleDbForArtifactSweep(async () => {
        throw new Error("simulated DB outage");
      });
      await expect(
        sweepArtifactStorage(failingDb, fakeStorage, "read", { advisoryLock: lockA }),
      ).rejects.toThrow("Artifact storage work pending");
      expect(fakePool.sessionLocks.size).toBe(0);

      // Subsequent sweep still acquires cleanly after the failure.
      const recovered = await sweepArtifactStorageLocked(fakeDb, fakeStorage, "read", {
        advisoryLock: lockB,
      });
      expect(recovered).toEqual({ acquired: true, value: undefined });
      expect(fakePool.counts()).toEqual({ totalTryLocks: 5, totalUnlocks: 4 });
    });

    it("preserves single-flight skip-when-held behavior in default in-memory advisory lock mode", async () => {
      const memoryLock = createMemoryAdvisoryLockCoordinator();
      let releaseFirst!: () => void;
      let calls = 0;
      const fakeDb = createFakeDrizzleDbForArtifactSweep(async () => {
        calls += 1;
        if (calls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return [];
      });
      const fakeStorage: ArtifactStorage = {
        put: vi.fn(async () => {}),
        get: vi.fn(async () => ""),
        delete: vi.fn(async () => {}),
      };

      const first = sweepArtifactStorageLocked(fakeDb, fakeStorage, "read", {
        advisoryLock: memoryLock,
      });
      await vi.waitFor(() => expect(calls).toBe(1));

      const skipped = await sweepArtifactStorageLocked(fakeDb, fakeStorage, "read", {
        advisoryLock: memoryLock,
      });
      expect(skipped).toEqual({ acquired: false });
      expect(calls).toBe(1);

      releaseFirst();
      await first;

      const followUp = await sweepArtifactStorageLocked(fakeDb, fakeStorage, "read", {
        advisoryLock: memoryLock,
      });
      expect(followUp).toEqual({ acquired: true, value: undefined });
      expect(calls).toBe(2);
    });

    it("guards createApp cleanup with advisory locks so concurrent sweeps skip when held and prunes rate-limit buckets", async () => {
      const advisoryLock = createMemoryAdvisoryLockCoordinator();
      const prune = vi.fn(async () => 3);
      const fakeStore = {
        mode: "fixed" as const,
        consume: async () => ({
          allowed: true,
          remaining: 1,
          limit: 2,
          resetAtMs: Date.now() + 60_000,
        }),
        prune,
      };
      const built = await createApp(
        workos.config({ databaseUrl: "postgres://u:p@127.0.0.1:1/unused" }),
        {
          advisoryLock,
          rateLimitStore: fakeStore,
        },
      );

      try {
        // Hold the cleanup lock externally: built.cleanup() must skip cleanly without touching DB.
        const held = await advisoryLock.tryAcquire("api:maintenance", "cleanup");
        expect(held).not.toBeNull();
        await expect(built.cleanup()).resolves.toBeUndefined();
        expect(prune).not.toHaveBeenCalled();

        // Artifact lock key is distinct from cleanup lock key.
        const artifactLease = await advisoryLock.tryAcquire(
          ARTIFACT_SWEEP_LOCK_NAMESPACE,
          ARTIFACT_SWEEP_LOCK_KEY,
        );
        expect(artifactLease).not.toBeNull();
        await artifactLease!.release();
        await held!.release();

        // When lock is free and DB cleanup fails, finally still runs rate-limit pruning
        // and releases the advisory lock so subsequent sweeps can acquire.
        vi.spyOn(built.pool, "query").mockRejectedValue(new Error("db offline"));
        await expect(built.cleanup()).rejects.toThrow();
        expect(prune).toHaveBeenCalledTimes(1);

        const reacquired = await advisoryLock.tryAcquire("api:maintenance", "cleanup");
        expect(reacquired).not.toBeNull();
        await reacquired!.release();
      } finally {
        await built.identity.close();
        await built.pool.end();
      }
    });
  });
});
