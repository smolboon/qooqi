// FILE: boundedStructures.ts
// Purpose: Internal bounded O(1) data structures and abort-safe timer helpers shared across
//          Qooqi's External Channels subsystem (ring buffers, monotonic TTL+LRU dedup sets,
//          32-bit timer clamping, and unref'd abort-safe sleep).
// Layer: Server external channels internal utilities

/**
 * Node.js `setTimeout` / `setInterval` uses a signed 32-bit integer for delays.
 * Delays above `2^31 - 1` ms (~24.85 days) emit `TimeoutOverflowWarning` and wrap to 1ms.
 */
export const MAX_SAFE_TIMEOUT_MS = 2_147_483_647;

/**
 * Clamps a timer delay into `[minMs, MAX_SAFE_TIMEOUT_MS]` so invalid or oversized
 * durations never trigger a 1ms Node timer overflow flood.
 */
export function clampTimerDelayMs(delayMs: number, minMs = 0): number {
  const safeMin = Math.max(0, Math.min(MAX_SAFE_TIMEOUT_MS, Math.floor(minMs)));
  if (!Number.isFinite(delayMs)) return safeMin;
  return Math.max(safeMin, Math.min(MAX_SAFE_TIMEOUT_MS, Math.round(delayMs)));
}

/**
 * Abort-safe, `.unref()`'d sleep helper shared by external channel drivers.
 * Always rejects immediately if `signal` is already aborted (even when `ms <= 0`),
 * clears the timer on abort, and detaches the abort listener on normal completion.
 */
export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error("Aborted"));
  }
  if (!Number.isFinite(ms) || ms <= 0) {
    return Promise.resolve();
  }
  const boundedMs = Math.min(MAX_SAFE_TIMEOUT_MS, Math.ceil(ms));
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, boundedMs);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Fixed-capacity circular ring buffer with O(1) append and eviction (no `Array.shift` or `splice`).
 */
export class BoundedRingBuffer<T> {
  private readonly capacity: number;
  private readonly slots: Array<T | undefined>;
  private head = 0;
  private count = 0;

  constructor(capacity: number) {
    this.capacity = Math.max(1, Math.floor(capacity));
    this.slots = Array.from<T | undefined>({ length: this.capacity });
  }

  get length(): number {
    return this.count;
  }

  push(item: T): void {
    if (this.count < this.capacity) {
      const idx = (this.head + this.count) % this.capacity;
      this.slots[idx] = item;
      this.count += 1;
      return;
    }
    this.slots[this.head] = item;
    this.head = (this.head + 1) % this.capacity;
  }

  toArray(): T[] {
    if (this.count === 0) return [];
    const out: T[] = [];
    for (let i = 0; i < this.count; i += 1) {
      out.push(this.slots[(this.head + i) % this.capacity]!);
    }
    return out;
  }

  clear(): void {
    this.slots.fill(undefined);
    this.head = 0;
    this.count = 0;
  }
}

/**
 * Bounded LRU + TTL key deduplication set with O(1) amortized TTL pruning under monotonic clocks.
 *
 * Maintains two synchronized Maps:
 * - `lruMap`: insertion/touch recency order (`keys().next()` is least-recently-used).
 * - `expiryOrder`: original `seenAtMs` insertion order (never reordered on LRU hits),
 *   allowing `pruneExpired(nowMs)` to stop at the first non-expired key instead of
 *   scanning all `N` entries on every message.
 */
export class BoundedTtlLruSet {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly lruMap = new Map<string, number>();
  private readonly expiryOrder = new Map<string, number>();
  private expiryOrderMonotonic = true;
  private lastInsertedSeenAtMs = Number.NEGATIVE_INFINITY;
  private minSeenAtMs = Number.POSITIVE_INFINITY;

  constructor(maxEntries: number, ttlMs: number) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
    this.ttlMs = Math.max(1, Math.floor(ttlMs));
  }

  get size(): number {
    return this.lruMap.size;
  }

  /** Removes all entries whose age `nowMs - seenAtMs >= ttlMs`. O(1) fast path when unexpired. */
  pruneExpired(nowMs: number): number {
    if (this.expiryOrder.size === 0 || nowMs - this.minSeenAtMs < this.ttlMs) {
      return 0;
    }

    let removed = 0;
    if (this.expiryOrderMonotonic) {
      let nextMin = Number.POSITIVE_INFINITY;
      for (const [key, seenAtMs] of this.expiryOrder) {
        if (nowMs - seenAtMs >= this.ttlMs) {
          this.expiryOrder.delete(key);
          this.lruMap.delete(key);
          removed += 1;
        } else {
          nextMin = seenAtMs;
          break;
        }
      }
      this.minSeenAtMs = nextMin;
      if (this.expiryOrder.size === 0) {
        this.lastInsertedSeenAtMs = Number.NEGATIVE_INFINITY;
      }
      return removed;
    }

    let prev = Number.NEGATIVE_INFINITY;
    let nextMin = Number.POSITIVE_INFINITY;
    let isMonotonic = true;
    for (const [key, seenAtMs] of this.expiryOrder) {
      if (nowMs - seenAtMs >= this.ttlMs) {
        this.expiryOrder.delete(key);
        this.lruMap.delete(key);
        removed += 1;
      } else {
        if (seenAtMs < prev) {
          isMonotonic = false;
        }
        if (seenAtMs < nextMin) {
          nextMin = seenAtMs;
        }
        prev = seenAtMs;
      }
    }
    this.expiryOrderMonotonic = isMonotonic;
    this.lastInsertedSeenAtMs = prev;
    this.minSeenAtMs = nextMin;
    return removed;
  }

  /**
   * Returns `true` if `key` is present and unexpired, refreshing its LRU recency without
   * extending its original TTL expiration timestamp. Deletes expired keys on hit.
   */
  hasAndTouch(key: string, nowMs: number): boolean {
    const seenAt = this.lruMap.get(key);
    if (seenAt === undefined) return false;
    if (nowMs - seenAt >= this.ttlMs) {
      this.lruMap.delete(key);
      this.expiryOrder.delete(key);
      return false;
    }
    this.lruMap.delete(key);
    this.lruMap.set(key, seenAt);
    return true;
  }

  /**
   * Inserts or updates `key` with timestamp `nowMs`, enforcing the `maxEntries` LRU bound.
   */
  record(key: string, nowMs: number): void {
    this.lruMap.delete(key);
    this.lruMap.set(key, nowMs);

    this.expiryOrder.delete(key);
    this.expiryOrder.set(key, nowMs);
    if (nowMs < this.minSeenAtMs) {
      this.minSeenAtMs = nowMs;
    }
    if (nowMs < this.lastInsertedSeenAtMs) {
      this.expiryOrderMonotonic = false;
    } else {
      this.lastInsertedSeenAtMs = nowMs;
    }

    this.enforceCapacity();
  }

  /**
   * Hydrates entries from persisted storage, preserving LRU ordering while sorting
   * `expiryOrder` by timestamp ascending so subsequent prunes run in O(1) amortized time.
   */
  loadEntries(entries: Iterable<readonly [string, number]>, nowMs: number): void {
    for (const [key, seenAtMs] of entries) {
      if (nowMs - seenAtMs < this.ttlMs) {
        this.lruMap.delete(key);
        this.lruMap.set(key, seenAtMs);
      }
    }
    this.enforceLruOnly();

    const byTime = [...this.lruMap.entries()].toSorted((a, b) => a[1] - b[1]);
    this.expiryOrder.clear();
    let maxSeenAt = Number.NEGATIVE_INFINITY;
    let minSeenAt = Number.POSITIVE_INFINITY;
    for (const [key, seenAtMs] of byTime) {
      this.expiryOrder.set(key, seenAtMs);
      if (seenAtMs > maxSeenAt) {
        maxSeenAt = seenAtMs;
      }
      if (seenAtMs < minSeenAt) {
        minSeenAt = seenAtMs;
      }
    }
    this.expiryOrderMonotonic = true;
    this.lastInsertedSeenAtMs = maxSeenAt;
    this.minSeenAtMs = minSeenAt;
  }

  entries(): Array<readonly [string, number]> {
    return [...this.lruMap.entries()];
  }

  clear(): void {
    this.lruMap.clear();
    this.expiryOrder.clear();
    this.expiryOrderMonotonic = true;
    this.lastInsertedSeenAtMs = Number.NEGATIVE_INFINITY;
    this.minSeenAtMs = Number.POSITIVE_INFINITY;
  }

  private enforceLruOnly(): void {
    while (this.lruMap.size > this.maxEntries) {
      const oldest = this.lruMap.keys().next().value;
      if (oldest === undefined) break;
      this.lruMap.delete(oldest);
    }
  }

  private enforceCapacity(): void {
    while (this.lruMap.size > this.maxEntries) {
      const oldest = this.lruMap.keys().next().value;
      if (oldest === undefined) break;
      this.lruMap.delete(oldest);
      this.expiryOrder.delete(oldest);
    }
    if (this.expiryOrder.size === 0) {
      this.expiryOrderMonotonic = true;
      this.lastInsertedSeenAtMs = Number.NEGATIVE_INFINITY;
      this.minSeenAtMs = Number.POSITIVE_INFINITY;
    }
  }
}

/**
 * Sets a key in a Map while enforcing a strict FIFO maximum entry cap.
 */
export function setBoundedMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number,
): void {
  if (!map.has(key)) {
    while (map.size >= maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  map.set(key, value);
}
