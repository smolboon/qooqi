import { afterEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "./db/schema";
import { createBillingService } from "./billing/service";
import type { BillingProvider } from "./billing/polar";
import { createDeviceRegistry } from "./identity/deviceRegistry";
import {
  clearOrgCache,
  ensurePersonalOrg,
  listUserOrganizations,
  ORG_CACHE_MAX_ENTRIES,
  orgCacheSize,
} from "./identity/orgProvisioning";
import {
  clearUserCache,
  getCachedUser,
  USER_CACHE_MAX_ENTRIES,
  userCacheSize,
} from "./identity/userCache";
import { findSourceTurn, runPoolTransaction } from "./liveActivities/service";
import { createPerfRecorder, MAX_PERF_BUCKETS } from "./perf";
import { createMemoryRateLimitStore } from "./rateLimitStore";
import {
  createInMemoryWebhookRouteRegistry,
  defaultWebhookTunnelForwarder,
  WEBHOOK_REGISTRY_DEFAULT_MAX_ACTIVE,
  WEBHOOK_REGISTRY_DEFAULT_MAX_TOMBSTONES,
} from "./webhookRelay";

afterEach(() => {
  clearUserCache();
  clearOrgCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("rateLimitStore saturated eviction hardening", () => {
  it("reclaims expired keys before evicting live ones when capacity is reached", () => {
    let now = 1_000;
    const store = createMemoryRateLimitStore({
      mode: "sliding",
      maxKeys: 4,
      pruneThreshold: 100,
      now: () => now,
    });

    // Two keys with short windows (expire at t=1_100) and two with long windows (expire at t=11_000).
    store.consumeSync({ key: "short-1", limit: 5, windowMs: 100, nowMs: now });
    store.consumeSync({ key: "short-2", limit: 5, windowMs: 100, nowMs: now });
    store.consumeSync({ key: "long-1", limit: 5, windowMs: 10_000, nowMs: now });
    store.consumeSync({ key: "long-2", limit: 5, windowMs: 10_000, nowMs: now });
    expect(store.size?.()).toBe(4);

    // Advance past the short window; inserting a new key must trigger expiry scan and preserve long keys.
    now = 1_200;
    store.consumeSync({ key: "new-1", limit: 5, windowMs: 10_000, nowMs: now });
    expect(store.size?.()).toBe(3);

    // Live long keys retained their hit count (remaining = 3 after second hit).
    expect(
      store.consumeSync({ key: "long-1", limit: 5, windowMs: 10_000, nowMs: now }).remaining,
    ).toBe(3);
    expect(
      store.consumeSync({ key: "long-2", limit: 5, windowMs: 10_000, nowMs: now }).remaining,
    ).toBe(3);
  });

  it("evicts in O(1) when saturated with live keys (no O(maxKeys) scan per flooded key)", () => {
    const now = 10_000;
    const maxKeys = 2_000;
    const store = createMemoryRateLimitStore({
      mode: "sliding",
      maxKeys,
      pruneThreshold: maxKeys + 1,
      now: () => now,
    });

    // Fill to capacity with live keys.
    for (let i = 0; i < maxKeys; i += 1) {
      store.consumeSync({ key: `seed-${i}`, limit: 10, windowMs: 60_000, nowMs: now });
    }
    expect(store.size?.()).toBe(maxKeys);

    // Flood 5,000 more unique keys inside the same live window; must stay strictly capped and fast.
    const startedAt = performance.now();
    for (let i = 0; i < 5_000; i += 1) {
      const decision = store.consumeSync({
        key: `flood-${i}`,
        limit: 10,
        windowMs: 60_000,
        nowMs: now,
      });
      expect(decision.allowed).toBe(true);
    }
    const elapsedMs = performance.now() - startedAt;

    expect(store.size?.()).toBe(maxKeys);
    // O(1) per insert finishes in a few milliseconds; O(N * maxKeys) took hundreds of ms.
    expect(elapsedMs).toBeLessThan(1_000);
  });

  it("tracks shrinking expiry when clock moves backwards in fixed mode", () => {
    const store = createMemoryRateLimitStore({
      mode: "fixed",
      maxKeys: 2,
      pruneThreshold: 100,
    });

    store.consumeSync({ key: "a", limit: 2, windowMs: 1_000, nowMs: 5_000 });
    store.consumeSync({ key: "b", limit: 2, windowMs: 1_000, nowMs: 2_000 });
    expect(store.size?.()).toBe(2);

    // At t=3_500, "b" (expires at 3_000) is expired while "a" (expires at 6_000) is live.
    store.consumeSync({ key: "c", limit: 2, windowMs: 1_000, nowMs: 3_500 });
    expect(store.size?.()).toBe(2);
    // "a" must still be present with remaining 0 on its 2nd hit.
    expect(store.consumeSync({ key: "a", limit: 2, windowMs: 1_000, nowMs: 5_100 }).remaining).toBe(
      0,
    );
  });
});

describe("identity caches bounded memory", () => {
  it("caps userCache size and reclaims expired entries before evicting live entries", async () => {
    expect(USER_CACHE_MAX_ENTRIES).toBe(10_000);
    let now = 1_000;
    const getUser = vi.fn(async (userId: string) => ({
      id: userId,
      email: `${userId}@example.com`,
      name: userId,
    }));
    const deps = { getUser, now: () => now, maxEntries: 3 };

    await getCachedUser(deps, "u1");
    await getCachedUser(deps, "u2");
    await getCachedUser(deps, "u3");
    expect(userCacheSize()).toBe(3);

    // Within TTL, adding a 4th user evicts oldest (u1) and keeps size <= 3.
    await getCachedUser(deps, "u4");
    expect(userCacheSize()).toBe(3);

    // u2..u4 stay cached; u1 requires a new provider lookup.
    getUser.mockClear();
    await getCachedUser(deps, "u2");
    await getCachedUser(deps, "u3");
    await getCachedUser(deps, "u4");
    expect(getUser).not.toHaveBeenCalled();

    // Advance past STALE_IF_ERROR_MS (10 min): expired entries are reclaimed first.
    now += 11 * 60_000;
    await getCachedUser(deps, "u5");
    expect(userCacheSize()).toBe(1);
  });

  it("incrementally prunes expired orgProvisioning entries and enforces maxEntries cap", async () => {
    expect(ORG_CACHE_MAX_ENTRIES).toBe(10_000);
    let now = 1_000;
    const listUserOrganizationMemberships = vi.fn(async (userId: string) => [
      { orgId: `org-${userId}`, orgName: `Org ${userId}` },
    ]);
    const deps = {
      listUserOrganizationMemberships,
      createOrganization: vi.fn(),
      createOrganizationMembership: vi.fn(),
      now: () => now,
      maxEntries: 5,
    };

    // Fill 5 entries.
    for (let i = 0; i < 5; i += 1) {
      await listUserOrganizations(deps, `u${i}`);
    }
    expect(orgCacheSize()).toBe(5);

    // Adding a 6th entry within TTL enforces cap <= 5.
    await ensurePersonalOrg(deps, "u5", "u5@example.com");
    expect(orgCacheSize()).toBe(5);

    // Advance past 60s TTL: incremental pruning reclaims all expired entries on next lookup.
    now += 61_000;
    await listUserOrganizations(deps, "u6");
    expect(orgCacheSize()).toBe(1);
  });
});

describe("webhookRelay hardening", () => {
  it("caps active and tombstone maps in createInMemoryWebhookRouteRegistry", async () => {
    expect(WEBHOOK_REGISTRY_DEFAULT_MAX_ACTIVE).toBe(10_000);
    expect(WEBHOOK_REGISTRY_DEFAULT_MAX_TOMBSTONES).toBe(50_000);

    const registry = createInMemoryWebhookRouteRegistry({ maxActive: 2, maxTombstones: 2 });
    registry.register({ routeId: "r1", hostId: "h1", endpointUrl: "https://h1.example/wh" });
    registry.register({ routeId: "r2", hostId: "h2", endpointUrl: "https://h2.example/wh" });
    registry.register({ routeId: "r3", hostId: "h3", endpointUrl: "https://h3.example/wh" });

    // r1 evicted; r2 and r3 remain active.
    expect(await registry.resolve("r1")).toEqual({ status: "not_found" });
    expect((await registry.resolve("r2")).status).toBe("active");
    expect((await registry.resolve("r3")).status).toBe("active");

    registry.revoke("tok-1", "2026-01-01T00:00:00.000Z");
    registry.revoke("tok-2", "2026-01-01T00:00:01.000Z");
    registry.revoke("tok-3", "2026-01-01T00:00:02.000Z");

    // Oldest tombstone tok-1 evicted; tok-2 and tok-3 remain revoked.
    expect(await registry.resolve("tok-1")).toEqual({ status: "not_found" });
    expect((await registry.resolve("tok-2")).status).toBe("revoked");
    expect((await registry.resolve("tok-3")).status).toBe("revoked");
  });

  it("cancels upstream response body on 502/503/504 offline responses to prevent socket leaks", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(stream, { status: 503, headers: { "retry-after": "15" } })),
    );

    const result = await defaultWebhookTunnelForwarder({
      routeId: "route-1",
      target: { routeId: "route-1", hostId: "host-1", endpointUrl: "https://host.example/hook" },
      rawBody: new Uint8Array([123, 125]),
      headers: { "content-type": "application/json" },
      signal: new AbortController().signal,
    });

    expect(result).toEqual({ kind: "offline", retryAfterSeconds: 15 });
    expect(cancelled).toBe(true);
  });
});

describe("liveActivities & billing pool transaction hardening", () => {
  it("findSourceTurn matches JSON tuple key equivalence including delimiter edge cases", () => {
    const turns = [
      { threadId: 'a","b', turnId: "c", state: "running" as const },
      { threadId: "a", turnId: 'b","c', state: "ready" as const },
      { threadId: "thread-1", turnId: "turn-1", state: "failed" as const },
    ];
    for (const candidate of [
      { threadId: 'a","b', turnId: "c" },
      { threadId: "a", turnId: 'b","c' },
      { threadId: "a", turnId: "c" },
      { threadId: "thread-1", turnId: "turn-1" },
    ]) {
      const expected = turns.find(
        (turn) =>
          JSON.stringify([turn.threadId, turn.turnId]) ===
          JSON.stringify([candidate.threadId, candidate.turnId]),
      );
      expect(findSourceTurn(turns, candidate)).toBe(expected);
    }
    expect(findSourceTurn(undefined, { threadId: "a", turnId: "b" })).toBeUndefined();
  });

  it("runPoolTransaction preserves original error and destroys client when ROLLBACK fails", async () => {
    const originalError = new Error("query failed");
    const rollbackError = new Error("connection terminated");
    const release = vi.fn();
    const client = {
      query: vi.fn(async (sqlText: string) => {
        if (sqlText === "ROLLBACK") throw rollbackError;
        return { rows: [], rowCount: 0 };
      }),
      release,
    } as unknown as pg.PoolClient;
    const pool = { connect: vi.fn(async () => client) };

    await expect(
      runPoolTransaction(pool, async () => {
        throw originalError;
      }),
    ).rejects.toBe(originalError);

    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(rollbackError);
  });

  it("runPoolTransaction releases client cleanly when ROLLBACK succeeds", async () => {
    const originalError = new Error("domain error");
    const release = vi.fn();
    const client = {
      query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
      release,
    } as unknown as pg.PoolClient;
    const pool = { connect: vi.fn(async () => client) };

    await expect(
      runPoolTransaction(pool, async () => {
        throw originalError;
      }),
    ).rejects.toBe(originalError);

    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(undefined);
  });

  it("billing service preserves original error and destroys client when ROLLBACK fails", async () => {
    const queryError = new Error("billing statement failed");
    const rollbackError = new Error("socket closed");
    const release = vi.fn();
    const client = {
      query: vi.fn(async (sqlText: string) => {
        if (sqlText === "ROLLBACK") throw rollbackError;
        if (sqlText.includes("FOR UPDATE")) throw queryError;
        return { rows: [], rowCount: 0 };
      }),
      release,
    } as unknown as pg.PoolClient;
    const pool = {
      connect: vi.fn(async () => client),
      query: vi.fn(async () => ({ rows: [{ environment: "sandbox" }], rowCount: 1 })),
    } as unknown as pg.Pool;

    const provider = {
      environment: "sandbox",
      plans: vi.fn(async () => []),
      state: vi.fn(async () => null),
      productId: vi.fn(() => "prod_1"),
      preflightCheckout: vi.fn(async () => {}),
      recoverCheckout: vi.fn(async () => null),
      checkout: vi.fn(),
      portal: vi.fn(),
      revokeSubscriptions: vi.fn(),
    } as unknown as BillingProvider;
    const service = createBillingService({ pool, provider });

    await expect(service.cleanupDeletedAccount("user-1")).rejects.toBe(queryError);
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(rollbackError);
  });
});

describe("deviceRegistry.list parallel query & O(N) grouping", () => {
  it("groups revocation deliveries per device via Map and executes both queries in parallel", async () => {
    const createdAt = new Date("2026-01-01T00:00:00.000Z");
    const confirmedAt = new Date("2026-01-02T00:00:00.000Z");
    let activeQueries = 0;
    let maxConcurrent = 0;

    const fakeDb = {
      select: vi.fn((fields?: Record<string, unknown>) => {
        const isDeliveries = fields !== undefined;
        const makeResult = async () => {
          activeQueries += 1;
          maxConcurrent = Math.max(maxConcurrent, activeQueries);
          await Promise.resolve();
          activeQueries -= 1;
          if (isDeliveries) {
            return [
              { deviceId: "d1", hostId: "h1", hostName: "Alpha", confirmedAt },
              { deviceId: "d1", hostId: "h2", hostName: "Beta", confirmedAt: null },
            ];
          }
          return [
            {
              id: "d1",
              userId: "u1",
              name: "Phone",
              jkt: "jkt-1",
              publicKeyJwk: { kty: "OKP" },
              createdAt,
              revokedAt: null,
            },
            {
              id: "d2",
              userId: "u1",
              name: "Laptop",
              jkt: "jkt-2",
              publicKeyJwk: { kty: "OKP" },
              createdAt,
              revokedAt: null,
            },
          ];
        };
        const chain = {
          from: () => chain,
          innerJoin: () => chain,
          where: () => makeResult(),
        };
        return chain;
      }),
    } as unknown as NodePgDatabase<typeof schema>;

    const registry = createDeviceRegistry(fakeDb, "https://api.example");
    const listed = await registry.list("u1");

    expect(maxConcurrent).toBe(2);
    expect(listed).toHaveLength(2);
    expect(listed[0]?.revocationDeliveries).toEqual([
      { hostId: "h1", hostName: "Alpha", confirmedAt: confirmedAt.toISOString() },
      { hostId: "h2", hostName: "Beta", confirmedAt: null },
    ]);
    expect(listed[1]?.revocationDeliveries).toEqual([]);
  });
});

describe("perf recorder cardinality cap", () => {
  it("folds distinct keys past MAX_PERF_BUCKETS into the overflow bucket", async () => {
    let clock = 0;
    const recorder = createPerfRecorder(() => (clock += 1));

    for (let i = 0; i < MAX_PERF_BUCKETS + 25; i += 1) {
      await recorder.job(`task-${i}`, async () => {});
    }

    const snap = recorder.snapshot();
    expect(snap.rows.length).toBe(MAX_PERF_BUCKETS + 1);
    const overflow = snap.rows.find((row) => row.key === "other");
    expect(overflow?.count).toBe(25);
    const totalCount = snap.rows.reduce((sum, row) => sum + row.count, 0);
    expect(totalCount).toBe(MAX_PERF_BUCKETS + 25);
  });
});
