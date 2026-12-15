// FILE: rpcRequestQueue.ts
// Purpose: Client-side FIFO slots per unary RPC class, mirroring server admission.
// Layer: Web transport helper
// Why: The server rejects a request when its class budget is in use, and the
//      transport used to re-send every 250 ms until a slot freed, so each waiting
//      caller cost about four rejected round trips a second. Waiting here sends
//      nothing, and slots are granted in arrival order.
//      Written from scratch: @tanstack/pacer's AsyncQueuer has no acquire/release
//      or per-waiter abort, and Effect's Semaphore does not grant in FIFO order.

export class RpcRequestQueueWaitExpiredError extends Error {
  constructor(readonly lane: string) {
    super(`No ${lane} request slot became free in time.`);
    this.name = "RpcRequestQueueWaitExpiredError";
  }
}

interface Waiter {
  readonly grant: (release: () => void) => void;
  readonly fail: (reason: unknown) => void;
  prev: Waiter | null;
  next: Waiter | null;
  queued: boolean;
}

interface Lane {
  readonly limit: number;
  active: number;
  head: Waiter | null;
  tail: Waiter | null;
}

function enqueueWaiter(lane: Lane, waiter: Waiter): void {
  waiter.prev = lane.tail;
  waiter.next = null;
  waiter.queued = true;
  if (lane.tail) {
    lane.tail.next = waiter;
  } else {
    lane.head = waiter;
  }
  lane.tail = waiter;
}

function dequeueWaiter(lane: Lane): Waiter | null {
  const waiter = lane.head;
  if (!waiter) return null;
  lane.head = waiter.next;
  if (lane.head) {
    lane.head.prev = null;
  } else {
    lane.tail = null;
  }
  waiter.prev = null;
  waiter.next = null;
  waiter.queued = false;
  return waiter;
}

function unlinkWaiter(lane: Lane, waiter: Waiter): boolean {
  if (!waiter.queued) return false;
  if (waiter.prev) {
    waiter.prev.next = waiter.next;
  } else {
    lane.head = waiter.next;
  }
  if (waiter.next) {
    waiter.next.prev = waiter.prev;
  } else {
    lane.tail = waiter.prev;
  }
  waiter.prev = null;
  waiter.next = null;
  waiter.queued = false;
  return true;
}

export class RpcRequestQueue<K extends string> {
  private readonly lanes = new Map<K, Lane>();
  private closedReason: { readonly reason: unknown } | null = null;

  constructor(limits: Readonly<Record<K, number>>) {
    for (const key of Object.keys(limits) as K[]) {
      this.lanes.set(key, {
        limit: Math.max(1, limits[key]),
        active: 0,
        head: null,
        tail: null,
      });
    }
  }

  /**
   * Resolves with a release function once a slot in `key` is free. Rejects with the
   * signal's reason when aborted while waiting, with RpcRequestQueueWaitExpiredError
   * after `maxWaitMs`, or with the close reason once the queue is closed. While
   * `canExpire` returns false the wait limit starts over instead of expiring.
   */
  acquire(
    key: K,
    options?: {
      readonly signal?: AbortSignal | undefined;
      readonly maxWaitMs?: number | undefined;
      readonly canExpire?: (() => boolean) | undefined;
    },
  ): Promise<() => void> {
    const lane = this.lanes.get(key);
    if (!lane) return Promise.reject(new Error(`Unknown request lane: ${key}`));
    if (this.closedReason) return Promise.reject(this.closedReason.reason);
    const signal = options?.signal;
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (lane.active < lane.limit && lane.head === null) {
      lane.active += 1;
      return Promise.resolve(this.releaseFor(lane));
    }
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const leave = (reason: unknown) => {
        if (!unlinkWaiter(lane, waiter)) return;
        cleanup();
        reject(reason);
      };
      const onAbort = () => leave(signal?.reason);
      const waiter: Waiter = {
        grant: (release) => {
          cleanup();
          resolve(release);
        },
        fail: (reason) => {
          cleanup();
          reject(reason);
        },
        prev: null,
        next: null,
        queued: false,
      };
      enqueueWaiter(lane, waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
      const maxWaitMs = options?.maxWaitMs;
      if (maxWaitMs !== undefined) {
        const armExpiry = () => {
          timer = setTimeout(
            () => {
              if (options?.canExpire?.() === false) armExpiry();
              else leave(new RpcRequestQueueWaitExpiredError(key));
            },
            Math.max(0, maxWaitMs),
          );
        };
        armExpiry();
      }
    });
  }

  /** Rejects every waiter and every later acquire; holders still release normally. */
  close(reason: unknown): void {
    if (this.closedReason) return;
    this.closedReason = { reason };
    for (const lane of this.lanes.values()) {
      let waiter = dequeueWaiter(lane);
      while (waiter !== null) {
        waiter.fail(reason);
        waiter = dequeueWaiter(lane);
      }
    }
  }

  private releaseFor(lane: Lane): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      lane.active -= 1;
      // Count the slot before resolving so no caller arriving meanwhile can take it.
      while (lane.active < lane.limit && lane.head !== null) {
        const next = dequeueWaiter(lane)!;
        lane.active += 1;
        next.grant(this.releaseFor(lane));
      }
    };
  }
}
