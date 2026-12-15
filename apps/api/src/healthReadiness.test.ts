// FILE: healthReadiness.test.ts
// Purpose: Unit and app-wired tests for /health, /livez, and /readyz covering
//          bounded DB ping timeouts, memory/postgres rate-limit & advisory-lock
//          readiness, HTTP 200/503 semantics, Cache-Control: no-store, and
//          strict zero-leakage of DSNs, credentials, and stack traces.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createMemoryAdvisoryLockCoordinator,
  createPostgresAdvisoryLockCoordinator,
  type AdvisoryLockCoordinator,
  type PgAdvisoryLockClient,
  type PgAdvisoryLockPool,
} from "./advisoryLock";
import { createApp } from "./app";
import {
  createHealthReadinessRoutes,
  evaluateReadiness,
  type HealthReadinessOptions,
} from "./healthReadiness";
import type { PgQueryConfig, PgQueryResult, PgQueryable } from "./rateLimitStore";
import { startFakeWorkos, type FakeWorkos } from "./testing/fakeWorkos";

function createFakePgAdvisoryPool(options?: {
  readonly failConnectWith?: Error;
  readonly delayConnectMs?: number;
}) {
  let nextId = 1;
  const heldLocks = new Map<string, number>();
  const events: string[] = [];

  const pool: PgAdvisoryLockPool = {
    async connect(): Promise<PgAdvisoryLockClient> {
      if (options?.delayConnectMs) {
        await new Promise((resolve) => setTimeout(resolve, options.delayConnectMs));
      }
      if (options?.failConnectWith) {
        throw options.failConnectWith;
      }
      const id = nextId;
      nextId += 1;
      events.push(`connect:${id}`);
      return {
        async query<Row extends Record<string, unknown> = Record<string, unknown>>(
          text: string,
          values: unknown[] = [],
        ) {
          const key = String(values[0] ?? "");
          if (text.includes("pg_try_advisory_lock")) {
            events.push(`lock:${id}`);
            if (heldLocks.has(key) && heldLocks.get(key) !== id) {
              return { rows: [{ acquired: false } as unknown as Row] };
            }
            heldLocks.set(key, id);
            return { rows: [{ acquired: true } as unknown as Row] };
          }
          if (text.includes("pg_advisory_unlock")) {
            events.push(`unlock:${id}`);
            const owned = heldLocks.get(key) === id;
            if (owned) heldLocks.delete(key);
            return { rows: [{ released: owned } as unknown as Row] };
          }
          throw new Error(`Unexpected SQL: ${text}`);
        },
        release() {
          events.push(`release:${id}`);
        },
      };
    },
  };

  return { pool, heldLocks, events };
}

function createOkDb(): { readonly db: PgQueryable; readonly queries: PgQueryConfig[] } {
  const queries: PgQueryConfig[] = [];
  const db: PgQueryable = {
    async query<Row extends Record<string, unknown> = Record<string, unknown>>(
      config: PgQueryConfig,
    ): Promise<PgQueryResult<Row>> {
      queries.push(config);
      return { rows: [{ ok: 1 } as unknown as Row], rowCount: 1 };
    },
  };
  return { db, queries };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("healthReadiness", () => {
  it("serves dependency-free /health and /livez with Cache-Control: no-store even when DB fails", async () => {
    const dbQuery = vi.fn(async () => {
      throw new Error("database down");
    });
    const app = createHealthReadinessRoutes({
      db: { query: dbQuery },
      rateLimitStoreMode: "memory",
      advisoryLockMode: "memory",
      now: () => Date.UTC(2026, 11, 14, 12, 0, 0),
    });

    for (const path of ["/health", "/livez"]) {
      const res = await app.request(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await res.json()).toEqual({
        status: "ok",
        service: "qooqi-api",
        timestamp: "2026-12-14T12:00:00.000Z",
      });
    }
    expect(dbQuery).not.toHaveBeenCalled();
  });

  it("returns 200 ready in single-instance memory mode with DB ping metadata", async () => {
    const { db, queries } = createOkDb();
    const advisoryLock = createMemoryAdvisoryLockCoordinator();
    const app = createHealthReadinessRoutes({
      db,
      rateLimitStoreMode: "memory",
      advisoryLockMode: "memory",
      advisoryLock,
      now: () => Date.UTC(2026, 11, 14, 12, 30, 0),
    });

    const res = await app.request("/readyz");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(queries).toEqual([{ text: "SELECT 1 AS ok" }]);
    expect(await res.json()).toEqual({
      status: "ready",
      service: "qooqi-api",
      timestamp: "2026-12-14T12:30:00.000Z",
      checks: {
        database: { status: "ok", ready: true, latencyMs: 0 },
        rateLimit: {
          mode: "memory",
          windowMode: "sliding",
          failurePolicy: "fail-closed",
          status: "ok",
          ready: true,
        },
        advisoryLock: {
          mode: "memory",
          status: "ok",
          ready: true,
          latencyMs: 0,
        },
      },
    });
  });

  it("verifies postgres advisory lock acquisition & release without concurrent probe contention", async () => {
    const { db } = createOkDb();
    const fakePool = createFakePgAdvisoryPool();
    const advisoryLock = createPostgresAdvisoryLockCoordinator({ pool: fakePool.pool });
    const checkRateLimitStore = vi.fn(async () => true);

    const app = createHealthReadinessRoutes({
      db,
      rateLimitStoreMode: "postgres",
      rateLimitWindowMode: "fixed",
      rateLimitFailurePolicy: "fail-closed",
      checkRateLimitStore,
      advisoryLockMode: "postgres",
      advisoryLock,
    });

    const responses = await Promise.all([
      app.request("/readyz"),
      app.request("/readyz"),
      app.request("/readyz"),
    ]);

    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const body = (await res.json()) as Awaited<ReturnType<typeof evaluateReadiness>>["body"];
      expect(body.status).toBe("ready");
      expect(body.checks.database.ready).toBe(true);
      expect(body.checks.rateLimit).toEqual({
        mode: "postgres",
        windowMode: "fixed",
        failurePolicy: "fail-closed",
        status: "ok",
        ready: true,
      });
      expect(body.checks.advisoryLock).toMatchObject({
        mode: "postgres",
        status: "ok",
        ready: true,
      });
    }

    expect(checkRateLimitStore).toHaveBeenCalledTimes(3);
    expect(fakePool.heldLocks.size).toBe(0);
    expect(fakePool.events.filter((e) => e.startsWith("unlock:"))).toHaveLength(3);
    expect(fakePool.events.filter((e) => e.startsWith("release:"))).toHaveLength(3);
  });

  it("enforces bounded DB ping timeout and handles late rejections without crashing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let rejectLate!: (error: Error) => void;
    const hangingDb: PgQueryable = {
      query: () =>
        new Promise((_, reject) => {
          rejectLate = reject;
        }),
    };
    const advisoryLockSpy = vi.fn();
    const advisoryLock: AdvisoryLockCoordinator = {
      tryAcquire: advisoryLockSpy,
      withLock: advisoryLockSpy,
    };

    const pending = evaluateReadiness({
      db: hangingDb,
      rateLimitStoreMode: "postgres",
      rateLimitFailurePolicy: "fail-closed",
      advisoryLockMode: "postgres",
      advisoryLock,
      dbPingTimeoutMs: 100,
    });

    await vi.advanceTimersByTimeAsync(110);
    const result = await pending;

    expect(result.httpStatus).toBe(503);
    expect(result.body.status).toBe("not_ready");
    expect(result.body.checks.database).toMatchObject({
      status: "unavailable",
      ready: false,
      reason: "timeout",
    });
    expect(result.body.checks.rateLimit).toEqual({
      mode: "postgres",
      windowMode: "sliding",
      failurePolicy: "fail-closed",
      status: "unavailable",
      ready: false,
      reason: "database_unavailable",
    });
    expect(result.body.checks.advisoryLock).toEqual({
      mode: "postgres",
      status: "unavailable",
      ready: false,
      reason: "database_unavailable",
    });
    // Skips advisory lock probe when database ping already failed.
    expect(advisoryLockSpy).not.toHaveBeenCalled();

    // Late rejection after timeout must be safely absorbed (no unhandled rejection).
    rejectLate(new Error("postgres://user:late-secret@10.0.0.9:5432/db connection reset"));
    await Promise.resolve();
  });

  it("distinguishes fail-closed vs fail-open rate-limit probe failures on /readyz", async () => {
    const { db } = createOkDb();
    const baseOptions: Omit<HealthReadinessOptions, "rateLimitFailurePolicy"> = {
      db,
      rateLimitStoreMode: "postgres",
      checkRateLimitStore: async () => false,
      advisoryLockMode: "memory",
      advisoryLock: createMemoryAdvisoryLockCoordinator(),
    };

    const failClosed = await evaluateReadiness({
      ...baseOptions,
      rateLimitFailurePolicy: "fail-closed",
    });
    expect(failClosed.httpStatus).toBe(503);
    expect(failClosed.body.status).toBe("not_ready");
    expect(failClosed.body.checks.rateLimit).toEqual({
      mode: "postgres",
      windowMode: "sliding",
      failurePolicy: "fail-closed",
      status: "unavailable",
      ready: false,
      reason: "unavailable",
    });

    const failOpen = await evaluateReadiness({
      ...baseOptions,
      rateLimitFailurePolicy: "fail-open",
    });
    expect(failOpen.httpStatus).toBe(200);
    expect(failOpen.body.status).toBe("ready");
    expect(failOpen.body.checks.rateLimit).toEqual({
      mode: "postgres",
      windowMode: "sliding",
      failurePolicy: "fail-open",
      status: "degraded",
      ready: true,
      reason: "unavailable",
    });
  });

  it("returns 503 when postgres advisory lock probe fails or times out", async () => {
    const { db } = createOkDb();
    const secretDsn = "postgres://admin:super_secret_pw_999@10.20.30.40:5432/qooqi_prod";
    const failingPool = createFakePgAdvisoryPool({
      failConnectWith: new Error(`ECONNREFUSED connecting to ${secretDsn}`),
    });

    const app = createHealthReadinessRoutes({
      db,
      rateLimitStoreMode: "postgres",
      advisoryLockMode: "postgres",
      advisoryLock: createPostgresAdvisoryLockCoordinator({ pool: failingPool.pool }),
    });

    const res = await app.request("/readyz");
    expect(res.status).toBe(503);
    const rawText = await res.text();
    expect(rawText).not.toContain("super_secret_pw_999");
    expect(rawText).not.toContain("postgres://");
    expect(rawText).not.toContain("10.20.30.40");
    expect(rawText).not.toContain("ECONNREFUSED");

    const parsed = JSON.parse(rawText) as Awaited<ReturnType<typeof evaluateReadiness>>["body"];
    expect(parsed.status).toBe("not_ready");
    expect(parsed.checks.database.ready).toBe(true);
    expect(parsed.checks.advisoryLock).toMatchObject({
      mode: "postgres",
      status: "unavailable",
      ready: false,
      reason: "unavailable",
    });
  });

  it("never leaks DSNs, credentials, secrets, or stack traces from DB or store errors", async () => {
    const dsnSecret = "postgres://qooqi_owner:hunter2_secret_pass@db.internal.local:5432/accounts";
    const sensitiveErr = new Error(`password authentication failed for ${dsnSecret}`);
    sensitiveErr.stack = `Error: ${dsnSecret}\n    at Pool.connect (/app/secret/path.ts:42:11)`;

    const app = createHealthReadinessRoutes({
      db: {
        query: async () => {
          throw sensitiveErr;
        },
      },
      rateLimitStoreMode: "postgres",
      rateLimitFailurePolicy: "fail-open",
      advisoryLockMode: "postgres",
    });

    const res = await app.request("/readyz");
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const raw = await res.text();

    for (const forbidden of [
      "postgres://",
      "hunter2_secret_pass",
      "qooqi_owner",
      "db.internal.local",
      "password authentication failed",
      "/app/secret/path.ts",
      "Pool.connect",
    ]) {
      expect(raw).not.toContain(forbidden);
    }

    const parsed = JSON.parse(raw) as Awaited<ReturnType<typeof evaluateReadiness>>["body"];
    expect(parsed.status).toBe("not_ready");
    expect(parsed.checks.database.reason).toBe("unavailable");
    expect(parsed.checks.rateLimit.status).toBe("degraded");
    expect(parsed.checks.advisoryLock.status).toBe("unavailable");
  });

  describe("wired into createApp without requiring TEST_DATABASE_URL", () => {
    let workos: FakeWorkos;

    beforeAll(async () => {
      workos = await startFakeWorkos();
    });

    afterAll(async () => {
      await workos.close();
    });

    it("mounts /health, /livez, and /readyz on createApp without altering / or /api/v1/instance", async () => {
      const { db } = createOkDb();
      const fakeAdvisory = createFakePgAdvisoryPool();
      const built = await createApp(
        {
          ...workos.config({
            databaseUrl: "postgres://user:app-secret-pw@127.0.0.1:1/unused",
          }),
          rateLimit: {
            store: "postgres",
            windowMode: "sliding",
            failurePolicy: "fail-closed",
          },
          advisoryLock: { mode: "postgres" },
          readiness: { dbPingTimeoutMs: 500 },
        },
        {
          advisoryLock: createPostgresAdvisoryLockCoordinator({ pool: fakeAdvisory.pool }),
          readiness: { db },
        },
      );

      try {
        expect(built.rateLimitStoreMode).toBe("postgres");
        expect(built.advisoryLockMode).toBe("postgres");

        // Root path preserves existing plain-text contract.
        const root = await built.app.request("/");
        expect(root.status).toBe(200);
        expect(await root.text()).toContain("Qooqi account API");

        // Existing /api/v1/instance contract stays unchanged.
        const instance = await built.app.request("/api/v1/instance");
        expect(instance.status).toBe(200);
        expect(instance.headers.get("cache-control")).toBe("no-store");

        // /health and /readyz answer with Cache-Control: no-store and expected modes.
        const health = await built.app.request("/health");
        expect(health.status).toBe(200);
        expect(health.headers.get("cache-control")).toBe("no-store");

        const ready = await built.app.request("/readyz");
        expect(ready.status).toBe(200);
        expect(ready.headers.get("cache-control")).toBe("no-store");
        const readyBody = (await ready.json()) as Awaited<
          ReturnType<typeof evaluateReadiness>
        >["body"];
        expect(readyBody.status).toBe("ready");
        expect(readyBody.checks.rateLimit.mode).toBe("postgres");
        expect(readyBody.checks.advisoryLock.mode).toBe("postgres");
        expect(JSON.stringify(readyBody)).not.toContain("app-secret-pw");
      } finally {
        await built.identity.close();
        await built.pool.end();
      }
    });
  });
});
