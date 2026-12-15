// FILE: rateLimit.ts
// Purpose: Sliding/fixed-window rate limiter with default process-local in-memory
//          state and optional pluggable RateLimitStore for multi-instance deployments.
// Layer: API support
// Depends on: rateLimitStore.ts.

import {
  createMemoryRateLimitStore,
  type RateLimitConsumeInput,
  type RateLimitDecision,
  type RateLimitStore,
  type SyncRateLimitStore,
} from "./rateLimitStore";

/**
 * Factory creating a namespace-isolated {@link RateLimitStore} per route budget
 * so distinct endpoints never collide on shared PostgreSQL tables.
 */
export type RateLimitStoreFactory = (namespace: string) => RateLimitStore;

export type AsyncRateLimiter = {
  /** Async allowance check backed by any synchronous or distributed store. */
  tryConsumeAsync(key: string): Promise<boolean>;
  /** Full rate-limit decision (allowed, remaining, limit, resetAtMs, degraded). */
  consumeAsync(key: string): Promise<RateLimitDecision>;
};

export type RateLimiter = AsyncRateLimiter & {
  /** True when this key is still under its allowance; records the hit. */
  tryConsume(key: string): boolean;
};

type BaseRateLimiterOptions = {
  limit: number;
  windowMs: number;
  now?: () => number;
  pruneThreshold?: number;
  maxKeys?: number;
};

export type SyncRateLimiterOptions = BaseRateLimiterOptions & {
  store?: SyncRateLimitStore;
};

export type AsyncRateLimiterOptions = BaseRateLimiterOptions & {
  store: RateLimitStore;
};

/**
 * Sliding/fixed-window rate limiter.
 *
 * When `store` is omitted, defaults to a process-local bounded sliding-window
 * store (`createMemoryRateLimitStore`), preserving exact single-instance
 * synchronous `tryConsume(key)` semantics.
 *
 * Pass a distributed {@link RateLimitStore} (such as `createPostgresRateLimitStore`)
 * and call `tryConsumeAsync(key)` / `consumeAsync(key)` to share quotas across
 * multiple API instances.
 */
export function createRateLimiter(options: SyncRateLimiterOptions): RateLimiter;
export function createRateLimiter(options: AsyncRateLimiterOptions): AsyncRateLimiter;
export function createRateLimiter(
  options: SyncRateLimiterOptions | AsyncRateLimiterOptions,
): RateLimiter | AsyncRateLimiter {
  const { limit, windowMs } = options;
  const now = options.now ?? Date.now;
  const store: RateLimitStore =
    options.store ??
    createMemoryRateLimitStore({
      mode: "sliding",
      now,
      ...(options.pruneThreshold !== undefined ? { pruneThreshold: options.pruneThreshold } : {}),
      ...(options.maxKeys !== undefined ? { maxKeys: options.maxKeys } : {}),
    });

  const consumeAsync = async (key: string): Promise<RateLimitDecision> =>
    await store.consume({ key, limit, windowMs, nowMs: now() });

  const tryConsumeAsync = async (key: string): Promise<boolean> =>
    (await consumeAsync(key)).allowed;

  if (typeof store.consumeSync === "function") {
    const consumeSync = store.consumeSync;
    return {
      tryConsume(key) {
        return consumeSync({ key, limit, windowMs, nowMs: now() }).allowed;
      },
      tryConsumeAsync,
      consumeAsync,
    };
  }

  return {
    tryConsumeAsync,
    consumeAsync,
  };
}

/**
 * Wraps a single {@link RateLimitStore} with injective length-prefixed namespace
 * framing so multiple route budgets can share one injected store without key
 * collisions.
 */
export function scopeRateLimitStore(store: RateLimitStore, namespace: string): RateLimitStore {
  const prefix = `${namespace.length}:${namespace}:`;
  const scopeInput = (input: RateLimitConsumeInput): RateLimitConsumeInput => ({
    ...input,
    key: `${prefix}${input.key}`,
  });

  return {
    mode: store.mode,
    consume: (input) => store.consume(scopeInput(input)),
    ...(store.consumeSync ? { consumeSync: (input) => store.consumeSync!(scopeInput(input)) } : {}),
    ...(store.prune ? { prune: (nowMs) => store.prune!(nowMs) } : {}),
  };
}

/** Normalizes an optional store or factory into a {@link RateLimitStoreFactory}. */
export function resolveRateLimitStoreFactory(
  storeOrFactory?: RateLimitStore | RateLimitStoreFactory,
): RateLimitStoreFactory | undefined {
  if (!storeOrFactory) return undefined;
  if (typeof storeOrFactory === "function") return storeOrFactory;
  return (namespace) => scopeRateLimitStore(storeOrFactory, namespace);
}

/** Type guard distinguishing fast synchronous limiters from async-only stores. */
export function isSyncRateLimiter(limiter: RateLimiter | AsyncRateLimiter): limiter is RateLimiter {
  return "tryConsume" in limiter && typeof limiter.tryConsume === "function";
}

/**
 * Consumes a token using the zero-allocation sync fast path when backed by an
 * in-memory/synchronous store, and `tryConsumeAsync` when backed by an
 * asynchronous distributed store (such as PostgreSQL).
 */
export function consumeRateLimit(
  limiter: RateLimiter | AsyncRateLimiter,
  key: string,
): boolean | Promise<boolean> {
  return isSyncRateLimiter(limiter) ? limiter.tryConsume(key) : limiter.tryConsumeAsync(key);
}

export type NamespacedRateLimiterOptions = BaseRateLimiterOptions & {
  namespace: string;
  storeFactory?: RateLimitStoreFactory | undefined;
};

/**
 * Builds a route-scoped rate limiter backed by `storeFactory(namespace)` when
 * provided, or the default process-local synchronous sliding-window limiter
 * when omitted.
 */
export function createNamespacedRateLimiter(
  options: NamespacedRateLimiterOptions,
): RateLimiter | AsyncRateLimiter {
  const { namespace, storeFactory, ...base } = options;
  if (storeFactory) {
    return createRateLimiter({
      ...base,
      store: storeFactory(namespace),
    });
  }
  return createRateLimiter(base);
}
