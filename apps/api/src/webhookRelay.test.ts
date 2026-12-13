import { AUTOMATION_WEBHOOK_MAX_BODY_BYTES, type WebhookRelayErrorBody } from "@qooqi/contracts";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  WEBHOOK_RELAY_DEFAULT_RETRY_AFTER_SECONDS,
  createInMemoryWebhookRouteRegistry,
  createWebhookRelayRoutes,
  type WebhookRelayAuditEvent,
  type WebhookTunnelForwardRequest,
} from "./webhookRelay";

describe("POST /api/v1/webhooks/ingress/:routeId", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function mountRelay(options: Parameters<typeof createWebhookRelayRoutes>[0] = {}) {
    const app = new Hono();
    app.route("/api/v1/webhooks", createWebhookRelayRoutes(options));
    return app;
  }

  it("forwards exact raw bytes and allowlisted signature headers untouched while stripping cookies/auth and never logging secrets or bodies", async () => {
    const registry = createInMemoryWebhookRouteRegistry();
    registry.register({
      routeId: "whr_route_alpha1",
      hostId: "host-mac-1",
      endpointUrl: "https://host-mac-1.tunnel.example/webhooks/ingress/whr_route_alpha1",
      online: true,
    });

    const forwardedRequests: WebhookTunnelForwardRequest[] = [];
    const auditEvents: WebhookRelayAuditEvent[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const app = mountRelay({
      resolveRoute: registry.resolve,
      onAuditEvent: (event) => auditEvents.push(event),
      forwardToHost: async (req) => {
        forwardedRequests.push(req);
        return {
          kind: "response",
          status: 202,
          contentType: "application/json; charset=utf-8",
          body: JSON.stringify({ accepted: true, status: "dispatched" }),
        };
      },
    });

    // Deliberately non-canonical whitespace + secret marker to prove byte-exact pass-through & zero logging
    const secretPayloadText =
      '{  "event" : "push",\n  "secret_marker" : "TOP_SECRET_PAYLOAD_VALUE"  }';
    const rawBytes = new TextEncoder().encode(secretPayloadText);
    const sigHeaderValue = `sha256=${"ab".repeat(32)}`;

    const res = await app.request("/api/v1/webhooks/ingress/whr_route_alpha1", {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-qooqi-signature-256": sigHeaderValue,
        "x-qooqi-timestamp": "1765000000",
        "x-qooqi-delivery-id": "deliv_exact_1",
        "webhook-id": "msg_svix_1",
        "webhook-timestamp": "1765000000",
        "webhook-signature": "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        cookie: "session=must-never-be-forwarded",
        authorization: "Bearer must-never-be-forwarded",
      },
      body: rawBytes,
    });

    expect(res.status).toBe(202);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.json()).toEqual({ accepted: true, status: "dispatched" });

    expect(forwardedRequests).toHaveLength(1);
    const forwarded = forwardedRequests[0]!;
    expect(Buffer.compare(Buffer.from(forwarded.rawBody), Buffer.from(rawBytes))).toBe(0);
    expect(forwarded.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(forwarded.headers["x-qooqi-signature-256"]).toBe(sigHeaderValue);
    expect(forwarded.headers["x-qooqi-timestamp"]).toBe("1765000000");
    expect(forwarded.headers["x-qooqi-delivery-id"]).toBe("deliv_exact_1");
    expect(forwarded.headers["webhook-signature"]).toBe(
      "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    );
    expect(forwarded.headers["cookie"]).toBeUndefined();
    expect(forwarded.headers["authorization"]).toBeUndefined();

    // Verify ZERO console logs and ZERO secret/body leakage in audit events
    expect(logSpy).not.toHaveBeenCalled();
    expect(infoSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();

    const serializedAudit = JSON.stringify(auditEvents);
    expect(serializedAudit).not.toContain("TOP_SECRET_PAYLOAD_VALUE");
    expect(serializedAudit).not.toContain(sigHeaderValue);
    expect(serializedAudit).not.toContain("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
    expect(auditEvents).toEqual([
      {
        routeId: "whr_route_alpha1",
        outcome: "forwarded",
        status: 202,
        bodyBytes: rawBytes.byteLength,
        hostId: "host-mac-1",
      },
    ]);
  });

  it("returns 400 Bad Request for malformed routeId values without invoking resolver or forwarder", async () => {
    const resolveRoute = vi.fn(() => ({ status: "not_found" as const }));
    const forwardToHost = vi.fn();
    const app = mountRelay({ resolveRoute, forwardToHost });

    for (const badRoute of ["abc", "bad$char", "-starts-with-dash", "has.dot", "a".repeat(129)]) {
      const res = await app.request(`/api/v1/webhooks/ingress/${encodeURIComponent(badRoute)}`, {
        method: "POST",
        body: "{}",
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as WebhookRelayErrorBody;
      expect(body.error).toBe("invalid_route_id");
    }

    expect(resolveRoute).not.toHaveBeenCalled();
    expect(forwardToHost).not.toHaveBeenCalled();
  });

  it("returns 404 Not Found for unknown routes and 410 Gone for revoked/tombstoned routes", async () => {
    const registry = createInMemoryWebhookRouteRegistry();
    registry.register({
      routeId: "whr_revocable_1",
      hostId: "host-1",
      endpointUrl: "https://host-1.tunnel.example/ingress",
      online: true,
    });
    registry.revoke("whr_revocable_1");

    const forwardToHost = vi.fn();
    const app = mountRelay({
      resolveRoute: registry.resolve,
      forwardToHost,
    });

    const unknownRes = await app.request("/api/v1/webhooks/ingress/whr_does_not_exist", {
      method: "POST",
      body: "{}",
    });
    expect(unknownRes.status).toBe(404);
    expect(((await unknownRes.json()) as WebhookRelayErrorBody).error).toBe("route_not_found");

    const revokedRes = await app.request("/api/v1/webhooks/ingress/whr_revocable_1", {
      method: "POST",
      body: "{}",
    });
    expect(revokedRes.status).toBe(410);
    expect(((await revokedRes.json()) as WebhookRelayErrorBody).error).toBe("route_revoked");
    expect(forwardToHost).not.toHaveBeenCalled();
  });

  it("enforces the 1 MiB body limit (413) for both declared Content-Length and chunked streams while admitting exact 1 MiB bodies", async () => {
    const registry = createInMemoryWebhookRouteRegistry();
    registry.register({
      routeId: "whr_size_test_1",
      hostId: "host-size",
      endpointUrl: "https://host-size.tunnel.example/ingress",
      online: true,
    });

    let lastForwardedSize = -1;
    const app = mountRelay({
      resolveRoute: registry.resolve,
      forwardToHost: async (req) => {
        lastForwardedSize = req.rawBody.byteLength;
        return { kind: "response", status: 202, body: '{"accepted":true}' };
      },
    });

    // 1. Exact 1 MiB is allowed
    const exactLimitBody = new Uint8Array(AUTOMATION_WEBHOOK_MAX_BODY_BYTES);
    exactLimitBody.fill(0x61);
    const exactRes = await app.request("/api/v1/webhooks/ingress/whr_size_test_1", {
      method: "POST",
      body: exactLimitBody,
    });
    expect(exactRes.status).toBe(202);
    expect(lastForwardedSize).toBe(AUTOMATION_WEBHOOK_MAX_BODY_BYTES);

    // 2. Declared Content-Length > 1 MiB rejected up front with 413
    const declaredTooBig = await app.request("/api/v1/webhooks/ingress/whr_size_test_1", {
      method: "POST",
      headers: { "content-length": String(AUTOMATION_WEBHOOK_MAX_BODY_BYTES + 1) },
      body: "{}",
    });
    expect(declaredTooBig.status).toBe(413);
    expect(((await declaredTooBig.json()) as WebhookRelayErrorBody).error).toBe(
      "payload_too_large",
    );

    // 3. Streaming body > 1 MiB without Content-Length rejected with 413
    const chunkSize = 256 * 1024;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        // 5 * 256 KiB = 1.25 MiB > 1 MiB
        for (let i = 0; i < 5; i += 1) {
          controller.enqueue(new Uint8Array(chunkSize));
        }
        controller.close();
      },
    });
    const streamReq = new Request("http://localhost/api/v1/webhooks/ingress/whr_size_test_1", {
      method: "POST",
      body: stream,
      duplex: "half",
    });
    const streamRes = await app.fetch(streamReq);
    expect(streamRes.status).toBe(413);
    expect(((await streamRes.json()) as WebhookRelayErrorBody).error).toBe("payload_too_large");
  });

  it("returns 503 Service Unavailable with Retry-After when host tunnel is offline or transport fails", async () => {
    const registry = createInMemoryWebhookRouteRegistry();
    registry.register({
      routeId: "whr_offline_flag",
      hostId: "host-asleep",
      endpointUrl: "https://host-asleep.tunnel.example/ingress",
      online: false,
    });
    registry.register({
      routeId: "whr_offline_transport",
      hostId: "host-unreachable",
      endpointUrl: "https://host-unreachable.tunnel.example/ingress",
      online: true,
    });

    const app = mountRelay({
      resolveRoute: registry.resolve,
      retryAfterSeconds: 45,
      forwardToHost: async (req) => {
        if (req.routeId === "whr_offline_transport") {
          return { kind: "offline", retryAfterSeconds: 60 };
        }
        return { kind: "response", status: 200 };
      },
    });

    const asleepRes = await app.request("/api/v1/webhooks/ingress/whr_offline_flag", {
      method: "POST",
      body: '{"ping":true}',
    });
    expect(asleepRes.status).toBe(503);
    expect(asleepRes.headers.get("retry-after")).toBe("45");
    expect(await asleepRes.json()).toEqual({
      error: "host_offline",
      message: "Target host tunnel is currently offline",
      retryAfterSeconds: 45,
    });

    const unreachableRes = await app.request("/api/v1/webhooks/ingress/whr_offline_transport", {
      method: "POST",
      body: '{"ping":true}',
    });
    expect(unreachableRes.status).toBe(503);
    expect(unreachableRes.headers.get("retry-after")).toBe("60");
    expect(((await unreachableRes.json()) as WebhookRelayErrorBody).error).toBe("host_offline");

    // Default forwarder rejects non-HTTPS targets fail-closed with 503 + default Retry-After
    const insecureRegistry = createInMemoryWebhookRouteRegistry();
    insecureRegistry.register({
      routeId: "whr_insecure_http",
      hostId: "host-http",
      endpointUrl: "http://127.0.0.1:9999/ingress",
      online: true,
    });
    const insecureApp = mountRelay({ resolveRoute: insecureRegistry.resolve });
    const insecureRes = await insecureApp.request("/api/v1/webhooks/ingress/whr_insecure_http", {
      method: "POST",
      body: "{}",
    });
    expect(insecureRes.status).toBe(503);
    expect(insecureRes.headers.get("retry-after")).toBe(
      String(WEBHOOK_RELAY_DEFAULT_RETRY_AFTER_SECONDS),
    );
  });

  it("rejects non-POST HTTP methods cleanly", async () => {
    const app = mountRelay();
    const res = await app.request("/api/v1/webhooks/ingress/whr_valid_route_1", { method: "GET" });
    expect(res.status).toBe(404);
  });
});
