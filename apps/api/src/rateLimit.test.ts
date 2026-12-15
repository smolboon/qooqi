import { describe, expect, it } from "vitest";
import {
  consumeRateLimit,
  createNamespacedRateLimiter,
  createRateLimiter,
  isSyncRateLimiter,
  resolveRateLimitStoreFactory,
  scopeRateLimitStore,
} from "./rateLimit";
import { createMemoryRateLimitStore, type RateLimitStore } from "./rateLimitStore";

describe("createRateLimiter", () => {
  it("allows up to the limit and then refuses", () => {
    const limiter = createRateLimiter({ limit: 3, windowMs: 60_000, now: () => 1_000 });

    expect(limiter.tryConsume("a")).toBe(true);
    expect(limiter.tryConsume("a")).toBe(true);
    expect(limiter.tryConsume("a")).toBe(true);
    expect(limiter.tryConsume("a")).toBe(false);
  });

  it("tracks keys independently", () => {
    const limiter = createRateLimiter({ limit: 1, windowMs: 60_000, now: () => 1_000 });

    expect(limiter.tryConsume("a")).toBe(true);
    expect(limiter.tryConsume("a")).toBe(false);
    expect(limiter.tryConsume("b")).toBe(true);
  });

  it("slides: hits older than the window stop counting", () => {
    let clock = 0;
    const limiter = createRateLimiter({ limit: 2, windowMs: 1_000, now: () => clock });

    expect(limiter.tryConsume("a")).toBe(true);
    clock = 500;
    expect(limiter.tryConsume("a")).toBe(true);
    expect(limiter.tryConsume("a")).toBe(false);

    // The first hit has aged out; the second (at 500) has not.
    clock = 1_100;
    expect(limiter.tryConsume("a")).toBe(true);
    expect(limiter.tryConsume("a")).toBe(false);

    clock = 2_200;
    expect(limiter.tryConsume("a")).toBe(true);
  });

  // The prune is amortized: limiting stays correct while a large expired
  // burst is reclaimed piecemeal by the requests that follow it, and a key
  // deleted mid-pass that comes back is limited afresh.
  it("keeps limiting correct while an expired burst is reclaimed incrementally", () => {
    let clock = 0;
    const limiter = createRateLimiter({
      limit: 2,
      windowMs: 1_000,
      now: () => clock,
      pruneThreshold: 4,
    });

    for (let i = 0; i < 100; i += 1) {
      expect(limiter.tryConsume(`burst-${i}`)).toBe(true);
    }
    clock = 5_000;
    expect(limiter.tryConsume("live")).toBe(true);
    expect(limiter.tryConsume("live")).toBe(true);
    expect(limiter.tryConsume("live")).toBe(false);

    // Burst keys aged out: each is allowed again, and re-limited, regardless
    // of whether the incremental prune has reached it yet.
    for (let i = 0; i < 100; i += 1) {
      expect(limiter.tryConsume(`burst-${i}`)).toBe(true);
    }
    expect(limiter.tryConsume("live")).toBe(false);
  });

  it("isolates namespaces cleanly with scopeRateLimitStore and preserves sync vs async fast paths", async () => {
    const syncStore = createMemoryRateLimitStore({ mode: "fixed", now: () => 1_000 });
    const scopedA = scopeRateLimitStore(syncStore, "ab");
    const scopedB = scopeRateLimitStore(syncStore, "a");

    const limiterA = createRateLimiter({
      limit: 1,
      windowMs: 60_000,
      now: () => 1_000,
      store: scopedA,
    });
    const limiterB = createRateLimiter({
      limit: 1,
      windowMs: 60_000,
      now: () => 1_000,
      store: scopedB,
    });
    expect(isSyncRateLimiter(limiterA)).toBe(true);
    expect(consumeRateLimit(limiterA, "c")).toBe(true);
    expect(consumeRateLimit(limiterA, "c")).toBe(false);
    // Boundary permutation ("a", "bc") must not collide with ("ab", "c").
    expect(consumeRateLimit(limiterB, "bc")).toBe(true);

    const seenKeys: string[] = [];
    const asyncOnlyStore: RateLimitStore = {
      mode: "fixed",
      async consume(input) {
        seenKeys.push(input.key);
        return {
          allowed: seenKeys.filter((k) => k === input.key).length <= input.limit,
          remaining: 0,
          limit: input.limit,
          resetAtMs: 61_000,
        };
      },
    };
    const factory = resolveRateLimitStoreFactory(asyncOnlyStore);
    expect(factory).toBeTypeOf("function");
    const asyncLimiter = createNamespacedRateLimiter({
      namespace: "v1:test",
      limit: 1,
      windowMs: 60_000,
      storeFactory: factory,
    });
    expect(isSyncRateLimiter(asyncLimiter)).toBe(false);
    expect(await consumeRateLimit(asyncLimiter, "ip-1")).toBe(true);
    expect(await consumeRateLimit(asyncLimiter, "ip-1")).toBe(false);
  });
});
