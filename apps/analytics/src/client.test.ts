// FILE: src/client.test.ts
// Purpose: Unit coverage for DOM-free client helpers — debounce timing,
// filter picking, login error copy, and hash parsing. Runs in plain vitest.

import { afterEach, describe, expect, it, vi } from "vitest";

import { createDebounced } from "./debounce";
import {
  ANALYTICS_MAX_RESPONSE_BYTES,
  api,
  AuthError,
  EMPTY_FILTERS,
  pickFilters,
  type Filters,
} from "./api";
import { parseHash, routeHash } from "./filters";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("createDebounced", () => {
  it("commits once after the quiet period, latest value wins", () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const debounced = createDebounced((v: string) => calls.push(v), 300);
    debounced("a");
    debounced("ab");
    vi.advanceTimersByTime(299);
    expect(calls).toEqual([]);
    debounced("abc");
    vi.advanceTimersByTime(300);
    expect(calls).toEqual(["abc"]);
    vi.useRealTimers();
  });

  it("cancel drops a pending commit", () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const debounced = createDebounced((v: string) => calls.push(v), 300);
    debounced("x");
    debounced.cancel();
    vi.advanceTimersByTime(1000);
    expect(calls).toEqual([]);
    vi.useRealTimers();
  });
});

describe("pickFilters", () => {
  const full: Filters = {
    days: 30,
    version: "0.9.4-beta.1",
    platform: "darwin",
    flavor: "remote",
    kind: "crash",
    q: "quota",
  };

  it("keeps only the view's exposed params plus days", () => {
    expect(pickFilters(full, ["flavor", "version", "platform", "kind", "q"])).toEqual(full);
    expect(pickFilters(full, ["version", "platform"])).toEqual({
      ...EMPTY_FILTERS,
      days: 30,
      version: "0.9.4-beta.1",
      platform: "darwin",
    });
    expect(pickFilters(full, ["platform"])).toEqual({
      ...EMPTY_FILTERS,
      days: 30,
      platform: "darwin",
    });
  });
});

describe("parseHash", () => {
  it("round-trips product section links and keeps invalid sections in Product", () => {
    for (const section of ["overview", "providers", "tokens", "reliability"] as const) {
      const route = { view: "product", section } as const;
      expect(parseHash(routeHash(route, EMPTY_FILTERS)).route).toEqual(route);
    }
    expect(parseHash("#/product/not-a-section").route).toEqual({ view: "product" });
    expect(parseHash("#/product/providers?days=14").filters.days).toBe(14);
  });

  it("clamps days into the supported range", () => {
    expect(parseHash("#/?days=0").filters.days).toBe(7);
    expect(parseHash("#/?days=14").filters.days).toBe(14);
    expect(parseHash("#/?days=9999").filters.days).toBe(365);
  });

  it("ignores params the client no longer parses", () => {
    const { filters } = parseHash("#/?days=14&source=gpu&platform=darwin");
    expect(filters.days).toBe(14);
    expect(filters.platform).toBe("darwin");
    expect("source" in filters).toBe(false);
  });
});

describe("api outbound HTTP hardening", () => {
  it("attaches a deadline signal and cancels unread bodies on 401 and 500 responses", async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    const cancelled: number[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string, init?: RequestInit) => {
        signals.push(init?.signal);
        const status = signals.length === 1 ? 401 : 500;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("error body"));
          },
          cancel() {
            cancelled.push(status);
          },
        });
        return new Response(stream, { status });
      }),
    );

    await expect(api.session()).rejects.toBeInstanceOf(AuthError);
    await expect(api.status()).rejects.toThrow("/api/status -> 500");

    expect(signals).toHaveLength(2);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[1]).toBeInstanceOf(AbortSignal);
    expect(cancelled).toEqual([401, 500]);
  });

  it("rejects oversized declared Content-Length and cancels the unread stream", async () => {
    let streamCancelled = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const stream = new ReadableStream<Uint8Array>({
          cancel() {
            streamCancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-length": String(ANALYTICS_MAX_RESPONSE_BYTES + 1) },
        });
      }),
    );

    await expect(api.status()).rejects.toThrow(/exceeded/);
    expect(streamCancelled).toBe(true);
  });

  it("attaches deadlines and discards unread bodies on login and logout", async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    let cancelledCount = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string, init?: RequestInit) => {
        signals.push(init?.signal);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("{}"));
          },
          cancel() {
            cancelledCount += 1;
          },
        });
        return new Response(stream, { status: 200 });
      }),
    );

    const loginRes = await api.login("secret");
    expect(loginRes.ok).toBe(true);
    const logoutRes = await api.logout();
    expect(logoutRes.ok).toBe(true);
    expect(signals).toHaveLength(2);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[1]).toBeInstanceOf(AbortSignal);
    expect(cancelledCount).toBe(2);
  });

  it("URL-encodes issues status and sort parameters", async () => {
    const requested: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        requested.push(input);
        return Response.json({ issues: [] });
      }),
    );

    await api.issues(EMPTY_FILTERS, "open&x=1", "events desc");
    expect(requested[0]).toContain("status=open%26x%3D1&sort=events%20desc");
  });
});
