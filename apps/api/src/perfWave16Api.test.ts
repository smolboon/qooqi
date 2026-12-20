import { EventEmitter } from "node:events";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAvatarStorage } from "./avatarStorage";
import { mergeUniqueStrings, stringArraysEqual } from "./billing/service";
import type { AvatarStorageConfig, WorkosApiConfig } from "./config";
import {
  discardResponseBody,
  readResponseBytesWithinLimit,
  readResponseJsonWithinLimit,
  readResponseTextWithinLimit,
  ResponseBodyTooLargeError,
  withRequestDeadline,
} from "./httpResponseBounds";
import { clearOrgCache, listUserOrganizations, orgCacheSize } from "./identity/orgProvisioning";
import { clearUserCache, getCachedUser, userCacheSize } from "./identity/userCache";
import {
  createWorkosIdentityProvider,
  WORKOS_DISCOVERY_MAX_BYTES,
  WORKOS_ERROR_BODY_MAX_BYTES,
  WORKOS_MAX_MEMBERSHIP_PAGES,
  WORKOS_RESPONSE_MAX_BYTES,
} from "./identity/workos";
import { createApnsSender } from "./liveActivities/apns";
import { liveActivityContent } from "./liveActivities/presentation";
import { hasMatchingSource, uniqueHostIds } from "./liveActivities/service";
import { createPerfRecorder, MAX_PERF_RESPONSE_MEASURE_BYTES } from "./perf";
import { createMemoryRateLimitStore, createPostgresRateLimitStore } from "./rateLimitStore";
import { CLOUDFLARE_MAX_RESPONSE_BYTES, createCloudflareClient } from "./remote/cloudflare";
import { createV1Routes, encodeRecapCursor, parseRecapCursor } from "./routes/v1";
import { defaultWebhookTunnelForwarder } from "./webhookRelay";

const http2Wire = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("node:http2", () => ({ connect: http2Wire.connect }));

afterEach(() => {
  clearUserCache();
  clearOrgCache();
  http2Wire.connect.mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function makeCancelTrackStream(chunks: Uint8Array[] = [new Uint8Array([1, 2, 3])]) {
  let cancelled = false;
  let reads = 0;
  let index = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        reads += 1;
        if (index < chunks.length) {
          controller.enqueue(chunks[index]!);
          index += 1;
        } else {
          controller.close();
        }
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    get cancelled() {
      return cancelled;
    },
    get reads() {
      return reads;
    },
  };
}

function workosConfig(overrides: Partial<WorkosApiConfig> = {}): WorkosApiConfig {
  return {
    identityProvider: "workos",
    databaseUrl: "postgres://localhost/unused",
    baseUrl: "https://app.example.test",
    apiPublicUrl: "https://api.example.test/api/v1",
    apiSigningKey: Buffer.alloc(32, 1).toString("base64url"),
    port: 0,
    trustedProxyHops: 0,
    workosApiKey: "test-workos-key",
    workosClientId: "client_test_123",
    workosApiUrl: "https://api.workos.test",
    workosRequestTimeoutMs: 5_000,
    workosGrantTimeoutMs: 10_000,
    ...overrides,
  };
}

describe("httpResponseBounds guards", () => {
  it("combines caller signal with a hard deadline", () => {
    const caller = new AbortController();
    const combined = withRequestDeadline(caller.signal, 60_000);
    expect(combined.aborted).toBe(false);
    caller.abort(new Error("caller-cancelled"));
    expect(combined.aborted).toBe(true);
  });

  it("discards unread bodies safely and never throws when cancel rejects", async () => {
    const tracked = makeCancelTrackStream();
    const res = new Response(tracked.stream, { status: 500 });
    await discardResponseBody(res);
    expect(tracked.cancelled).toBe(true);

    // Already consumed or bodiless responses are clean no-ops.
    const consumed = new Response("ok");
    await consumed.text();
    await expect(discardResponseBody(consumed)).resolves.toBeUndefined();
    await expect(discardResponseBody(new Response(null, { status: 204 }))).resolves.toBeUndefined();

    // A rejecting cancel must never mask caller error handling.
    const broken = new Response(
      new ReadableStream({
        cancel() {
          throw new Error("socket already closed");
        },
      }),
    );
    await expect(discardResponseBody(broken)).resolves.toBeUndefined();
  });

  it("rejects declared Content-Length and streamed overflows while cancelling the stream", async () => {
    const declared = makeCancelTrackStream([new Uint8Array(10)]);
    const declaredRes = new Response(declared.stream, {
      status: 200,
      headers: { "content-length": "1025" },
    });
    await expect(readResponseBytesWithinLimit(declaredRes, 1024)).rejects.toBeInstanceOf(
      ResponseBodyTooLargeError,
    );
    expect(declared.cancelled).toBe(true);
    expect(declared.reads).toBe(0);

    const streamed = makeCancelTrackStream([new Uint8Array(600), new Uint8Array(600)]);
    const streamedRes = new Response(streamed.stream, { status: 200 });
    await expect(readResponseTextWithinLimit(streamedRes, 1024)).rejects.toBeInstanceOf(
      ResponseBodyTooLargeError,
    );
    expect(streamed.cancelled).toBe(true);

    const okRes = new Response(JSON.stringify({ ok: true }), { status: 200 });
    await expect(readResponseJsonWithinLimit(okRes, 1024)).resolves.toEqual({ ok: true });
  });
});

describe("WorkOS outbound HTTP bounds and unread-body release", () => {
  it("discards unread bodies on revokeSession and deleteUser for both 2xx and error statuses", async () => {
    const trackedStreams: ReturnType<typeof makeCancelTrackStream>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const tracked = makeCancelTrackStream([new TextEncoder().encode('{"ok":true}')]);
        trackedStreams.push(tracked);
        const status = trackedStreams.length % 2 === 1 ? 200 : 503;
        return new Response(tracked.stream, { status });
      }),
    );

    const { verifier } = createWorkosIdentityProvider(workosConfig());
    await verifier.revokeSession("session_1");
    await expect(verifier.revokeSession("session_2")).rejects.toMatchObject({
      name: "IdentityProviderError",
      status: 503,
    });
    await verifier.deleteUser!("user_1");
    await expect(verifier.deleteUser!("user_2")).rejects.toMatchObject({
      name: "IdentityProviderError",
      status: 503,
    });

    expect(trackedStreams).toHaveLength(4);
    expect(trackedStreams.every((entry) => entry.cancelled)).toBe(true);
  });

  it("discards unread discovery error bodies and rejects oversized discovery metadata", async () => {
    const errorStream = makeCancelTrackStream([new TextEncoder().encode("bad gateway")]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(errorStream.stream, { status: 502 })),
    );

    const { verifier } = createWorkosIdentityProvider(workosConfig());
    await expect(verifier.verifyAccessToken("a.b.c")).rejects.toMatchObject({
      name: "IdentityProviderError",
      status: 503,
    });
    expect(errorStream.cancelled).toBe(true);

    const oversized = makeCancelTrackStream();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(oversized.stream, {
            status: 200,
            headers: { "content-length": String(WORKOS_DISCOVERY_MAX_BYTES + 1) },
          }),
      ),
    );
    await expect(verifier.verifyAccessToken("a.b.c")).rejects.toMatchObject({
      name: "IdentityProviderError",
      status: 503,
    });
    expect(oversized.cancelled).toBe(true);
  });

  it("bounds workosFetch/sensitiveFetch responses, caps error bodies, and maps body-read timeouts to 504", async () => {
    // 1. Oversized 200 JSON on workosFetch -> 502 IdentityProviderError + stream cancelled
    const oversizedUser = makeCancelTrackStream();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(oversizedUser.stream, {
            status: 200,
            headers: { "content-length": String(WORKOS_RESPONSE_MAX_BYTES + 1) },
          }),
      ),
    );
    const { verifier } = createWorkosIdentityProvider(workosConfig());
    await expect(verifier.getUser("user_1")).rejects.toMatchObject({
      name: "IdentityProviderError",
      status: 502,
    });
    expect(oversizedUser.cancelled).toBe(true);

    // 2. Oversized error body on workosFetch -> cancelled & not buffered into error message
    const hugeError = makeCancelTrackStream();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(hugeError.stream, {
            status: 500,
            headers: { "content-length": String(WORKOS_ERROR_BODY_MAX_BYTES + 1) },
          }),
      ),
    );
    const caughtErr = await verifier.getUser("user_1").catch((err: unknown) => err);
    expect(caughtErr).toMatchObject({
      name: "IdentityProviderError",
      status: 500,
      message: "WorkOS /user_management/users/user_1 failed with 500",
    });
    expect(hugeError.cancelled).toBe(true);

    // 3. Body-read timeout on sensitiveFetch -> 504 IdentityProviderError without leaking credentials
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull() {
                return Promise.reject(new DOMException("The operation timed out", "TimeoutError"));
              },
            }),
            { status: 200 },
          ),
      ),
    );
    await expect(verifier.createOtpChallenge({ email: "ada@example.test" })).rejects.toMatchObject({
      name: "IdentityProviderError",
      status: 504,
      message: "WorkOS /user_management/magic_auth timed out",
    });
  });

  it("enforces WORKOS_MAX_MEMBERSHIP_PAGES ceiling against infinite pagination loops", async () => {
    let page = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        page += 1;
        return Response.json({
          data: [{ organization_id: `org_${page}`, organization_name: `Org ${page}` }],
          list_metadata: { after: `cursor_${page}` },
        });
      }),
    );

    const { organizations } = createWorkosIdentityProvider(workosConfig());
    await expect(organizations.listUserOrganizationMemberships("user_1")).rejects.toMatchObject({
      name: "IdentityProviderError",
      status: 502,
    });
    expect(page).toBe(WORKOS_MAX_MEMBERSHIP_PAGES);
  });
});

describe("Cloudflare, avatarStorage, webhookRelay, and APNs hardening", () => {
  it("Cloudflare client rejects oversized Content-Length upfront and preserves status when error body cancel fails", async () => {
    const cfConfig = {
      accountId: "a".repeat(32),
      zoneId: "b".repeat(32),
      apiToken: "cf-test-token",
      domain: "example.test",
    };

    const oversized = makeCancelTrackStream();
    const cfOversized = createCloudflareClient(
      cfConfig,
      async () =>
        new Response(oversized.stream, {
          status: 200,
          headers: { "content-length": String(CLOUDFLARE_MAX_RESPONSE_BYTES + 1) },
        }),
    );
    await expect(cfOversized.findTunnel("test-tunnel")).rejects.toMatchObject({ status: 502 });
    expect(oversized.cancelled).toBe(true);
    expect(oversized.reads).toBe(0);

    const cfBrokenCancel = createCloudflareClient(
      cfConfig,
      async () =>
        new Response(
          new ReadableStream({
            cancel() {
              throw new Error("broken stream");
            },
          }),
          { status: 429 },
        ),
    );
    await expect(cfBrokenCancel.findTunnel("test-tunnel")).rejects.toMatchObject({ status: 429 });
  });

  it("avatarStorage discards response bodies on PUT/DELETE (2xx, 404, 5xx) and disables redirects", async () => {
    const config: AvatarStorageConfig = {
      endpoint: "https://storage.example.test",
      region: "auto",
      bucket: "avatars",
      accessKeyId: "test-access",
      secretAccessKey: "test-secret",
      publicBaseUrl: "https://avatars.example.test",
    };
    const tracked: ReturnType<typeof makeCancelTrackStream>[] = [];
    const redirects: Array<RequestInit["redirect"]> = [];
    const statuses = [200, 404, 500];
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      redirects.push(init?.redirect);
      const entry = makeCancelTrackStream([new TextEncoder().encode("<xml/>")]);
      tracked.push(entry);
      return new Response(entry.stream, { status: statuses[tracked.length - 1] ?? 500 });
    }) as unknown as typeof fetch;

    const storage = createAvatarStorage(config, fetcher, 5_000);
    await storage.put("avatars/u/a.png", new Uint8Array([1, 2]), "image/png");
    await storage.delete("avatars/u/a.png");
    await expect(storage.put("avatars/u/b.png", new Uint8Array([3]), "image/png")).rejects.toThrow(
      /failed with status 500/,
    );

    expect(redirects).toEqual(["error", "error", "error"]);
    expect(tracked.every((entry) => entry.cancelled)).toBe(true);
  });

  it("webhookRelay forwarder rejects declared oversized upstream responses upfront and cancels stream", async () => {
    const oversized = makeCancelTrackStream([new Uint8Array(1024)]);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(oversized.stream, {
            status: 200,
            headers: { "content-length": String(64 * 1024 + 1) },
          }),
      ),
    );

    const result = await defaultWebhookTunnelForwarder({
      routeId: "route-1",
      target: { routeId: "route-1", hostId: "host-1", endpointUrl: "https://host.example/hook" },
      rawBody: new Uint8Array([123, 125]),
      headers: { "content-type": "application/json" },
      signal: new AbortController().signal,
    });

    expect(result).toEqual({ kind: "response", status: 502 });
    expect(oversized.cancelled).toBe(true);
    expect(oversized.reads).toBe(0);
  });

  it("APNs sender settles promptly on HTTP/2 stream abort/close and imports keys lazily", async () => {
    // Malformed key must not reject at construction time.
    const badSender = createApnsSender({
      privateKey: "not-a-valid-pem",
      keyId: "ABCD123456",
      teamId: "TEAM123456",
      bundleId: "com.example.qooqi",
      environment: "sandbox",
    });
    await expect(
      badSender({
        environment: "sandbox",
        token: "a".repeat(64),
        activityId: "act-1",
        timestamp: 1790000000,
        event: "update",
        contentState: {},
      }),
    ).rejects.toThrow();

    // RST_STREAM ("aborted") settles immediately as "retry" without hitting the 8s timeout.
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    http2Wire.connect.mockImplementation(() => {
      const session = new EventEmitter() as EventEmitter & {
        request: () => unknown;
        destroy: () => void;
      };
      session.destroy = vi.fn();
      session.request = () => {
        const stream = new EventEmitter() as EventEmitter & { end: () => void };
        stream.end = () => {
          queueMicrotask(() => stream.emit("aborted"));
        };
        return stream;
      };
      queueMicrotask(() => session.emit("connect"));
      return session;
    });

    const send = createApnsSender({
      privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      keyId: "ABCD123456",
      teamId: "TEAM123456",
      bundleId: "com.example.qooqi",
      environment: "sandbox",
    });
    const result = await send({
      environment: "sandbox",
      token: "b".repeat(64),
      activityId: "act-rst",
      timestamp: 1790000000,
      event: "update",
      contentState: {},
    });
    expect(result).toBe("retry");
  });
});

describe("Hot-path allocations, comparisons, and schema hoisting", () => {
  it("billing stringArraysEqual & mergeUniqueStrings match JSON/Set semantics with zero-alloc steady state", () => {
    expect(stringArraysEqual([], null)).toBe(true);
    expect(stringArraysEqual([], undefined)).toBe(true);
    expect(stringArraysEqual(["p1", "p2"], ["p1", "p2"])).toBe(true);
    expect(stringArraysEqual(["p1", "p2"], ["p2", "p1"])).toBe(false);
    expect(stringArraysEqual(["p1"], ["p1", "p2"])).toBe(false);

    const existing = ["prod_monthly", "prod_yearly"];
    // Zero-allocation reuse when already unique and all additions are present.
    expect(mergeUniqueStrings(existing, ["prod_monthly"])).toBe(existing);
    expect(mergeUniqueStrings(existing, [])).toBe(existing);
    expect(mergeUniqueStrings(existing, undefined)).toBe(existing);
    expect(mergeUniqueStrings(["a", "a", "b"], ["b", "c", "a"])).toEqual(["a", "b", "c"]);

    // Large union (> 8 items) matches Set order.
    const manyExisting = Array.from({ length: 10 }, (_, i) => `p${i}`);
    const manyAdditions = ["p5", "p10", "p11", "p10"];
    expect(mergeUniqueStrings(manyExisting, manyAdditions)).toEqual([
      ...new Set([...manyExisting, ...manyAdditions]),
    ]);
  });

  it("liveActivities uniqueHostIds, hasMatchingSource, and liveActivityContent match exact tuple semantics", () => {
    const sources = [
      { hostId: 'h","1', threadId: "t1", turnId: "u1" },
      { hostId: "h", threadId: '1","t1', turnId: "u1" },
      { hostId: 'h","1', threadId: "t2", turnId: "u2" },
    ];
    expect(uniqueHostIds([])).toEqual([]);
    expect(uniqueHostIds([sources[0]!])).toEqual(['h","1']);
    expect(uniqueHostIds(sources)).toEqual(['h","1', "h"]);

    for (const candidate of [
      { hostId: 'h","1', threadId: "t1", turnId: "u1" },
      { hostId: "h", threadId: '1","t1', turnId: "u1" },
      { hostId: 'h","1', threadId: '1","t1', turnId: "u1" },
    ]) {
      const expected = sources.some(
        (s) =>
          JSON.stringify([s.hostId, s.threadId, s.turnId]) ===
          JSON.stringify([candidate.hostId, candidate.threadId, candidate.turnId]),
      );
      expect(hasMatchingSource(sources, candidate)).toBe(expected);
    }

    const content = liveActivityContent([
      { id: "r1", state: "running", startedAt: 978307210 },
      { id: "c1", state: "ready" },
      { id: "f1", state: "failed" },
      { id: "f2", state: "failed" },
    ]);
    expect(content.ongoing).toBe(true);
    expect(content.content.runningConversations).toHaveLength(1);
    expect(content.content.completedConversations).toHaveLength(1);
    expect(content.content.failedConversations).toHaveLength(1);
  });

  it("in-place rateLimitStore preserves sliding/fixed parity across monotonic slides, compaction, and backwards clocks", () => {
    let now = 1_000;
    const sliding = createMemoryRateLimitStore({ mode: "sliding", now: () => now });

    // Drive > 40 window slides to exercise head advancement and in-place compaction.
    for (let step = 0; step < 50; step += 1) {
      now = 1_000 + step * 100;
      const d1 = sliding.consumeSync({ key: "hot", limit: 3, windowMs: 250, nowMs: now });
      expect(d1.allowed).toBe(true);
    }
    // Verify exact sliding quota at latest timestamp.
    const blocked = sliding.consumeSync({ key: "hot", limit: 3, windowMs: 250, nowMs: now });
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);

    // Backwards clock step switches to non-monotonic compaction and still preserves exact count.
    const backStore = createMemoryRateLimitStore({ mode: "sliding" });
    expect(
      backStore.consumeSync({ key: "k", limit: 3, windowMs: 1_000, nowMs: 5_000 }).remaining,
    ).toBe(2);
    expect(
      backStore.consumeSync({ key: "k", limit: 3, windowMs: 1_000, nowMs: 4_500 }).remaining,
    ).toBe(1);
    expect(
      backStore.consumeSync({ key: "k", limit: 3, windowMs: 1_000, nowMs: 4_800 }).remaining,
    ).toBe(0);
    expect(
      backStore.consumeSync({ key: "k", limit: 3, windowMs: 1_000, nowMs: 4_900 }).allowed,
    ).toBe(false);
    // Advance past 4_500 + 1_000 = 5_500 so 4_500 expires while 5_000 and 4_800 remain live.
    const recovered = backStore.consumeSync({ key: "k", limit: 3, windowMs: 1_000, nowMs: 5_600 });
    expect(recovered.allowed).toBe(true);
    expect(recovered.remaining).toBe(0);
  });

  it("Postgres rateLimitStore avoids overlapping opportunistic background prunes", async () => {
    let releasePrune!: () => void;
    let pruneCalls = 0;
    const store = createPostgresRateLimitStore({
      db: {
        async query(config) {
          if (config.text.startsWith("DELETE FROM ")) {
            pruneCalls += 1;
            await new Promise<void>((resolve) => {
              releasePrune = resolve;
            });
            return { rows: [], rowCount: 1 };
          }
          return {
            rows: [
              {
                window_start_ms: 0,
                hit_count: 1,
                prev_window_start_ms: 0,
                prev_hit_count: 0,
                last_allowed: true,
              } as never,
            ],
            rowCount: 1,
          };
        },
      },
      pruneEveryNConsumes: 1,
    });

    await store.consume({ key: "a", limit: 10, windowMs: 1_000, nowMs: 1_000 });
    await store.consume({ key: "b", limit: 10, windowMs: 1_000, nowMs: 1_000 });
    await store.consume({ key: "c", limit: 10, windowMs: 1_000, nowMs: 1_000 });
    expect(pruneCalls).toBe(1);

    releasePrune();
    await Promise.resolve();
    await Promise.resolve();
    await store.consume({ key: "d", limit: 10, windowMs: 1_000, nowMs: 1_000 });
    expect(pruneCalls).toBe(2);
  });

  it("perf recorder bounds JSON response byte measurement and skips duplicate pool instrumentation", async () => {
    let clock = 0;
    const perf = createPerfRecorder(() => (clock += 1));
    const app = new Hono();
    app.use("*", perf.middleware);
    app.get("/huge-json", () => {
      const chunks = [
        new Uint8Array(MAX_PERF_RESPONSE_MEASURE_BYTES / 2),
        new Uint8Array(MAX_PERF_RESPONSE_MEASURE_BYTES / 2),
        new Uint8Array(1024),
      ];
      let idx = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (idx < chunks.length) {
            controller.enqueue(chunks[idx]!);
            idx += 1;
          } else {
            controller.close();
          }
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const res = await app.request("/huge-json");
    expect(res.status).toBe(200);
    await discardResponseBody(res);
    const snap = perf.snapshot();
    expect(snap.rows[0]?.bytesOut).toBe(MAX_PERF_RESPONSE_MEASURE_BYTES);

    const onSpy = vi.fn();
    const fakePool = { on: onSpy, connect: vi.fn() } as unknown as Parameters<
      typeof perf.instrumentPool
    >[0];
    perf.instrumentPool(fakePool);
    perf.instrumentPool(fakePool);
    expect(onSpy).toHaveBeenCalledTimes(1);
  });

  it("recap cursor encode/parse round-trips valid cursors and rejects invalid inputs", () => {
    const id = randomUUID();
    const savedAt = "2026-12-20T12:34:56.789Z";
    const encoded = encodeRecapCursor(savedAt, id);
    expect(parseRecapCursor(encoded)).toEqual({ savedAt: new Date(savedAt), id });

    expect(parseRecapCursor("")).toBeNull();
    expect(parseRecapCursor("a".repeat(513))).toBeNull();
    expect(parseRecapCursor("not+valid/base64url!")).toBeNull();
    expect(
      parseRecapCursor(Buffer.from(JSON.stringify([savedAt, "not-a-uuid"])).toString("base64url")),
    ).toBeNull();
    expect(
      parseRecapCursor(Buffer.from(JSON.stringify(["2026-12-20", id])).toString("base64url")),
    ).toBeNull();
  });

  it("PUT /live-activities verifies the session token and fence once per request (no duplicate auth round trip)", async () => {
    const verifyAccessToken = vi.fn(async () => ({
      userId: "user_1",
      sessionId: "session_1",
      orgId: "org_1",
    }));
    const isSessionFenced = vi.fn(async () => false);
    const register = vi.fn(async () => {});
    const app = new Hono().route(
      "/api/v1",
      createV1Routes({
        verifier: {
          verifyAccessToken,
          getUser: async () => ({ id: "user_1", email: "ada@example.test" }),
        },
        grants: {
          resolveEnvironmentScope: async () => ({
            kind: "scoped",
            organization: { orgId: "org_1", orgName: "Personal" },
          }),
        },
        accountDeletion: { isSessionFenced },
        liveActivities: { register },
      } as unknown as Parameters<typeof createV1Routes>[0]),
    );

    const res = await app.request("/api/v1/live-activities", {
      method: "PUT",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        activityId: randomUUID(),
        deviceJkt: "d".repeat(43),
        revision: 1,
        token: "a".repeat(64),
        environment: "sandbox",
        sources: [
          {
            hostId: randomUUID(),
            threadId: "thread-1",
            turnId: "turn-1",
            displayId: "disp-1",
          },
        ],
      }),
    });
    expect(res.status).toBe(200);
    expect(verifyAccessToken).toHaveBeenCalledTimes(1);
    expect(isSessionFenced).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user_1", orgId: "org_1", sessionId: "session_1" }),
      expect.anything(),
    );
  });
});

describe("Identity caches O(1) saturated eviction", () => {
  it("userCache evicts in O(1) under saturated unique-user flood while reclaiming expired or backwards-clock entries", async () => {
    let now = 10_000;
    const maxEntries = 2_000;
    const deps = {
      getUser: async (userId: string) => ({ id: userId, email: `${userId}@example.test` }),
      now: () => now,
      maxEntries,
    };

    for (let i = 0; i < maxEntries; i += 1) {
      await getCachedUser(deps, `seed-${i}`);
    }
    expect(userCacheSize()).toBe(maxEntries);

    const startedAt = performance.now();
    for (let i = 0; i < 3_000; i += 1) {
      await getCachedUser(deps, `flood-${i}`);
    }
    const elapsedMs = performance.now() - startedAt;
    expect(userCacheSize()).toBe(maxEntries);
    expect(elapsedMs).toBeLessThan(2_000);

    // Backwards-clock reclamation at capacity: fill 6 live entries ahead of 6
    // future-stamped entries (maxEntries = 12). After stepping the clock back,
    // inserting 6 new keys must reclaim all 6 future-stamped entries and preserve
    // all 6 live entries with zero provider refetches.
    clearUserCache();
    const smallMax = 12;
    const getSmallUser = vi.fn(async (userId: string) => ({
      id: userId,
      email: `${userId}@example.test`,
    }));
    const smallDeps = { getUser: getSmallUser, now: () => now, maxEntries: smallMax };
    now = 5_000;
    for (let i = 0; i < 6; i += 1) {
      await getCachedUser(smallDeps, `live-${i}`);
    }
    now = 50_000;
    for (let i = 0; i < 6; i += 1) {
      await getCachedUser(smallDeps, `future-${i}`);
    }
    expect(userCacheSize()).toBe(smallMax);

    now = 6_000;
    for (let i = 0; i < 6; i += 1) {
      await getCachedUser(smallDeps, `new-${i}`);
    }
    expect(userCacheSize()).toBe(smallMax);
    getSmallUser.mockClear();
    for (let i = 0; i < 6; i += 1) {
      await getCachedUser(smallDeps, `live-${i}`);
    }
    expect(getSmallUser).not.toHaveBeenCalled();
  });

  it("orgProvisioning cache evicts in O(1) under saturated unique-user flood while reclaiming expired entries", async () => {
    let now = 10_000;
    const maxEntries = 2_000;
    const deps = {
      listUserOrganizationMemberships: async (userId: string) => [
        { orgId: `org-${userId}`, orgName: `Org ${userId}` },
      ],
      createOrganization: vi.fn(),
      createOrganizationMembership: vi.fn(),
      now: () => now,
      maxEntries,
    };

    for (let i = 0; i < maxEntries; i += 1) {
      await listUserOrganizations(deps, `seed-${i}`);
    }
    expect(orgCacheSize()).toBe(maxEntries);

    const startedAt = performance.now();
    for (let i = 0; i < 3_000; i += 1) {
      await listUserOrganizations(deps, `flood-${i}`);
    }
    const elapsedMs = performance.now() - startedAt;
    expect(orgCacheSize()).toBe(maxEntries);
    expect(elapsedMs).toBeLessThan(2_000);

    // When capacity is reached with live entries ahead of stale entries in
    // insertion order, inserting 6 new entries must reclaim all 6 stale entries
    // rather than evicting any of the 6 live entries.
    clearOrgCache();
    const smallMax = 12;
    const listSmallOrgs = vi.fn(async (userId: string) => [
      { orgId: `org-${userId}`, orgName: `Org ${userId}` },
    ]);
    const smallDeps = {
      ...deps,
      listUserOrganizationMemberships: listSmallOrgs,
      maxEntries: smallMax,
    };
    now = 100_000;
    for (let i = 0; i < 6; i += 1) {
      await listUserOrganizations(smallDeps, `fresh-${i}`);
    }
    now = 10_000;
    for (let i = 0; i < 6; i += 1) {
      await listUserOrganizations(smallDeps, `stale-${i}`);
    }
    expect(orgCacheSize()).toBe(smallMax);

    now = 105_000;
    for (let i = 0; i < 6; i += 1) {
      await listUserOrganizations(smallDeps, `new-${i}`);
    }
    expect(orgCacheSize()).toBe(smallMax);
    listSmallOrgs.mockClear();
    for (let i = 0; i < 6; i += 1) {
      await listUserOrganizations(smallDeps, `fresh-${i}`);
    }
    expect(listSmallOrgs).not.toHaveBeenCalled();
  });
});
