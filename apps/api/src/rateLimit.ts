// FILE: rateLimit.ts
// Purpose: Sliding/fixed-window rate limiter with default process-local in-memory
//          state and optional pluggable RateLimitStore for multi-instance deployments.
// Layer: API support
// Depends on: rateLimitStore.ts.

import {
  createMemoryRateLimitStore,
  type RateLimitDecision,
  type RateLimitStore,
  type SyncRateLimitStore,
} from "./rateLimitStore";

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
