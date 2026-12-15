// FILE: perfWave12WebRpc.test.ts
// Purpose: Wave 12 parity, leak-bound, and micro-benchmark tests for non-UI web RPC/transport/lib hot paths.
// Layer: Web transport & lib algorithmic tests

import { performance } from "node:perf_hooks";

import { ThreadId, WS_CHANNELS, type OrchestrationEvent } from "@qooqi/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ProductTurnObserver } from "./productAnalytics";
import { RpcRequestQueue, RpcRequestQueueWaitExpiredError } from "./rpcRequestQueue";
import {
  MAX_SITE_FAVICON_STATUS_CACHE_ENTRIES,
  probeSiteFavicon,
  siteFaviconStatusCache,
} from "./siteFavicon";
import {
  createWsNativeApi,
  MAX_FALLBACK_BROWSER_STATES,
  resetWsNativeApiForTest,
} from "../wsNativeApi";
import { WsTransport } from "../wsTransport";

afterEach(async () => {
  await resetWsNativeApiForTest();
  siteFaviconStatusCache.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Wave 12 RpcRequestQueue O(1) FIFO & abort parity", () => {
  it("preserves exact FIFO grant order with middle/head/tail aborts and expiry", async () => {
    vi.useFakeTimers();
    const queue = new RpcRequestQueue({ lane: 1 });
    const release0 = await queue.acquire("lane");

    const acHead = new AbortController();
    const acMid = new AbortController();
    const acTail = new AbortController();
    const order: string[] = [];

    const pHead = queue.acquire("lane", { signal: acHead.signal });
    const p1 = queue.acquire("lane").then((rel) => {
      order.push("w1");
      return rel;
    });
    const pMid = queue.acquire("lane", { signal: acMid.signal });
    const pExpire = queue.acquire("lane", { maxWaitMs: 50 });
    const p2 = queue.acquire("lane").then((rel) => {
      order.push("w2");
      return rel;
    });
    const pTail = queue.acquire("lane", { signal: acTail.signal });

    acHead.abort(new Error("abort-head"));
    acMid.abort(new Error("abort-mid"));
    acTail.abort(new Error("abort-tail"));

    await expect(pHead).rejects.toThrow("abort-head");
    await expect(pMid).rejects.toThrow("abort-mid");
    await expect(pTail).rejects.toThrow("abort-tail");

    vi.advanceTimersByTime(50);
    await expect(pExpire).rejects.toBeInstanceOf(RpcRequestQueueWaitExpiredError);

    release0();
    const release1 = await p1;
    release1();
    const release2 = await p2;
    release2();

    expect(order).toEqual(["w1", "w2"]);
  });

  it("handles high-concurrency enqueue, middle aborts, and drain in linear time", async () => {
    const queue = new RpcRequestQueue({ burst: 1 });
    const initialRelease = await queue.acquire("burst");
    const totalWaiters = 4_000;
    const controllers: AbortController[] = [];
    const promises: Promise<(() => void) | "aborted">[] = [];

    const start = performance.now();
    for (let i = 0; i < totalWaiters; i += 1) {
      if (i % 4 === 0) {
        const controller = new AbortController();
        controllers.push(controller);
        promises.push(
          queue.acquire("burst", { signal: controller.signal }).catch(() => "aborted" as const),
        );
      } else {
        promises.push(queue.acquire("burst"));
      }
    }

    for (const controller of controllers) {
      controller.abort(new Error("cancelled"));
    }

    let granted = 0;
    initialRelease();
    for (const promise of promises) {
      const result = await promise;
      if (typeof result === "function") {
        granted += 1;
        result();
      }
    }
    const elapsedMs = performance.now() - start;

    expect(granted).toBe(totalWaiters - controllers.length);
    // O(1) linked queue drains 4k waiters + 1k aborts in a few milliseconds.
    expect(elapsedMs).toBeLessThan(2_000);
  });
});

describe("Wave 12 ProductTurnObserver hot-path guard", () => {
  it("skips Date.parse for non-turn.completed thread.activity-appended events", () => {
    const observer = new ProductTurnObserver();
    const parseSpy = vi.spyOn(Date, "parse");
    const nonCompletionEvent = {
      type: "thread.activity-appended",
      sequence: 1,
      occurredAt: new Date().toISOString(),
      payload: {
        threadId: ThreadId.makeUnsafe("thread-wave12-analytics"),
        activity: {
          id: "act-1",
          kind: "tool.started",
          createdAt: new Date().toISOString(),
          payload: {},
        },
      },
    } as unknown as OrchestrationEvent;

    const start = performance.now();
    for (let i = 0; i < 10_000; i += 1) {
      observer.observe(nonCompletionEvent, "local");
    }
    const elapsedMs = performance.now() - start;

    expect(parseSpy).not.toHaveBeenCalled();
    expect(elapsedMs).toBeLessThan(500);
  });
});

function stubMinimalWindow(): void {
  vi.stubGlobal("window", {
    location: {
      protocol: "http:",
      hostname: "127.0.0.1",
      port: "3773",
      origin: "http://127.0.0.1:3773",
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
  });
}

describe("Wave 12 bounded web caches", () => {
  it("caps siteFaviconStatusCache at MAX_SITE_FAVICON_STATUS_CACHE_ENTRIES with LRU eviction", async () => {
    class MockImage {
      private listeners = new Map<string, Set<() => void>>();
      addEventListener(type: string, cb: () => void) {
        const set = this.listeners.get(type) ?? new Set();
        set.add(cb);
        this.listeners.set(type, set);
      }
      set src(_value: string) {
        queueMicrotask(() => {
          for (const cb of this.listeners.get("load") ?? []) cb();
        });
      }
    }
    vi.stubGlobal("Image", MockImage);

    const total = MAX_SITE_FAVICON_STATUS_CACHE_ENTRIES + 64;
    for (let i = 0; i < total; i += 1) {
      const status = await probeSiteFavicon(`https://example-${i}.test/favicon.ico`);
      expect(status).toBe("ok");
    }

    expect(siteFaviconStatusCache.size).toBe(MAX_SITE_FAVICON_STATUS_CACHE_ENTRIES);
    // Oldest entries were evicted, newest entries are retained.
    expect(siteFaviconStatusCache.has("https://example-0.test/favicon.ico")).toBe(false);
    expect(siteFaviconStatusCache.has(`https://example-${total - 1}.test/favicon.ico`)).toBe(true);
  });

  it("caps fallbackBrowserStates in wsNativeApi at MAX_FALLBACK_BROWSER_STATES", async () => {
    stubMinimalWindow();
    const api = createWsNativeApi();
    const firstId = ThreadId.makeUnsafe("thread-browser-0");
    await api.browser.open({ threadId: firstId, initialUrl: "https://first.example" });

    for (let i = 1; i <= MAX_FALLBACK_BROWSER_STATES + 10; i += 1) {
      const threadId = ThreadId.makeUnsafe(`thread-browser-${i}`);
      await api.browser.open({ threadId, initialUrl: `https://site-${i}.example` });
    }

    // First thread's state was evicted, so getState returns a fresh default closed state.
    const evictedState = await api.browser.getState({ threadId: firstId });
    expect(evictedState.open).toBe(false);
    expect(evictedState.tabs).toHaveLength(0);

    // Most recent thread's state is still retained.
    const latestId = ThreadId.makeUnsafe(`thread-browser-${MAX_FALLBACK_BROWSER_STATES + 10}`);
    const retainedState = await api.browser.getState({ threadId: latestId });
    expect(retainedState.open).toBe(true);
    expect(retainedState.tabs).toHaveLength(1);
  });
});

describe("Wave 12 WsTransport listener and timer leak bounds", () => {
  it("prunes empty accessErrorListeners entries on unsubscribe and clears maps/timers on dispose", async () => {
    vi.useFakeTimers();
    stubMinimalWindow();
    const transport = new WsTransport("ws://127.0.0.1:1");
    const internal = transport as unknown as {
      accessErrorListeners: Map<string, Set<(error: unknown) => void>>;
      channelStartRetryTimers: Map<string, number>;
      streamReconnectRetryTimers: Map<string, number>;
      latestPushByChannel: Map<string, unknown>;
      clearChannelStartRetryTimer: (channel: string) => void;
      clearStreamReconnectRetryTimer: (key: string) => void;
    };

    const unsub = transport.subscribe(WS_CHANNELS.matesEvent, () => undefined, {
      onAccessError: () => undefined,
    });
    expect(internal.accessErrorListeners.get(WS_CHANNELS.matesEvent)?.size).toBe(1);

    unsub();
    expect(internal.accessErrorListeners.has(WS_CHANNELS.matesEvent)).toBe(false);

    // Seed synthetic retry timers & push cache and verify dispose() cancels and clears them.
    let channelTimerFired = false;
    let streamTimerFired = false;
    internal.channelStartRetryTimers.set(
      WS_CHANNELS.serverConfigUpdated,
      window.setTimeout(() => {
        channelTimerFired = true;
      }, 500),
    );
    internal.streamReconnectRetryTimers.set(
      "orchestration.shell",
      window.setTimeout(() => {
        streamTimerFired = true;
      }, 500),
    );
    internal.latestPushByChannel.set(WS_CHANNELS.serverWelcome, { type: "push" });

    await transport.dispose();
    vi.advanceTimersByTime(1_000);

    expect(channelTimerFired).toBe(false);
    expect(streamTimerFired).toBe(false);
    expect(internal.channelStartRetryTimers.size).toBe(0);
    expect(internal.streamReconnectRetryTimers.size).toBe(0);
    expect(internal.accessErrorListeners.size).toBe(0);
    expect(internal.latestPushByChannel.size).toBe(0);
  });

  it("fast-paths hasPendingAdmissionRetries() when healthy and resets when armed", async () => {
    stubMinimalWindow();
    const transport = new WsTransport("ws://127.0.0.1:1");
    const internal = transport as unknown as {
      hasPendingAdmissionRetries: () => boolean;
      streamCapacityRetries: Map<string, number>;
      resetStreamRetries: (key: string, reset: "streamEvent") => void;
    };

    expect(internal.hasPendingAdmissionRetries()).toBe(false);
    internal.streamCapacityRetries.set("orchestration.shell", 2);
    expect(internal.hasPendingAdmissionRetries()).toBe(true);
    internal.resetStreamRetries("orchestration.shell", "streamEvent");
    expect(internal.hasPendingAdmissionRetries()).toBe(false);
    await transport.dispose();
  });
});
