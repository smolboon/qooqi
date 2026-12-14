// FILE: httpRoute.test.ts
// Purpose: Integration and security unit tests for POST /api/webhooks/ingress/:webhookId,
//          verifying Stable beta-gate refusal (zero body/disk I/O), streaming <= 1 MiB
//          413 cutoff, pre-JSON.parse constant-time HMAC-SHA256 verification, typed
//          HTTP outcome mapping, and zero secret/payload echo.
// Layer: Server automation webhooks HTTP tests

import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { AUTOMATION_WEBHOOK_MAX_BODY_BYTES } from "@qooqi/contracts";
import {
  QOOQI_DESKTOP_BUNDLE_ID_ENV,
  QOOQI_PRODUCTION_BUNDLE_ID,
  QOOQI_REMOTE_BUNDLE_ID,
} from "@qooqi/shared/desktopIdentity";
import { Effect, Exit, Layer, Option, Scope, Stream } from "effect";
import { HttpRouter, HttpServerRequest } from "effect/unstable/http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearRegisteredSecrets, registerSecretValue } from "../secrets/runtimeSecretRedaction.ts";
import {
  makeAutomationWebhookServiceLayer,
  type MakeAutomationWebhookServiceOptions,
} from "./Layers/AutomationWebhookService.ts";
import {
  AutomationWebhookService,
  type WebhookAutomationDispatchInput,
} from "./Services/AutomationWebhookService.ts";
import {
  AUTOMATION_WEBHOOK_INGRESS_ROUTE_PREFIX,
  handleAutomationWebhookHttpRequest,
  makeAutomationWebhookEffectRouteLayer,
  readRawWebhookBody,
  type AutomationWebhookHttpRouteOptions,
} from "./httpRoute.ts";
import {
  QOOQI_WEBHOOK_DELIVERY_ID_HEADER,
  QOOQI_WEBHOOK_SIGNATURE_HEADER,
  QOOQI_WEBHOOK_TIMESTAMP_HEADER,
  signQooqiWebhook,
  signStandardWebhook,
} from "./webhookSignature.ts";

describe("automationWebhooks httpRoute", () => {
  const FIXED_NOW_MS = 1_765_000_000_000;
  const FIXED_NOW_SEC = Math.floor(FIXED_NOW_MS / 1_000);

  let tempHome: string;

  beforeEach(async () => {
    clearRegisteredSecrets();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-webhooks-http-route-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    clearRegisteredSecrets();
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  async function withWebhookHttpServer(
    config: {
      readonly routeOptions?: AutomationWebhookHttpRouteOptions;
      readonly serviceOptions?: Omit<
        MakeAutomationWebhookServiceOptions,
        "qooqiHome" | "rootDir"
      > | null;
      readonly setup?: (
        service: AutomationWebhookService["Service"],
      ) => Effect.Effect<void, unknown>;
    },
    run: (origin: string) => Promise<void>,
  ): Promise<void> {
    const scope = await Effect.runPromise(Scope.make("sequential"));
    let nodeServer: http.Server | null = null;

    const serviceLayer =
      config.serviceOptions === null
        ? Layer.empty
        : makeAutomationWebhookServiceLayer({
            qooqiHome: tempHome,
            nowMs: () => FIXED_NOW_MS,
            ...config.serviceOptions,
          });

    try {
      await Effect.runPromise(
        Scope.provide(
          Effect.gen(function* () {
            if (config.setup) {
              const serviceOption = yield* Effect.serviceOption(AutomationWebhookService);
              if (Option.isSome(serviceOption)) {
                yield* config.setup(serviceOption.value);
              }
            }
            const httpServer = yield* NodeHttpServer.make(
              () => {
                nodeServer = http.createServer();
                return nodeServer;
              },
              { port: 0, host: "127.0.0.1" },
            );
            const routeLayer = makeAutomationWebhookEffectRouteLayer(config.routeOptions);
            yield* httpServer.serve(yield* HttpRouter.toHttpEffect(routeLayer));
          }).pipe(Effect.provide(Layer.mergeAll(serviceLayer, NodeHttpServer.layerHttpServices))),
          scope,
        ),
      );
      const address = (nodeServer as http.Server | null)?.address();
      if (!address || typeof address !== "object") {
        throw new Error("Expected bound server address");
      }
      await run(`http://127.0.0.1:${address.port}`);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  }

  it("refuses requests on Stable (production) with 403 and zero body reads or disk I/O", async () => {
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_PRODUCTION_BUNDLE_ID);

    let streamPulled = false;
    const syntheticRequest = {
      method: "POST",
      headers: {},
      stream: Stream.fromAsyncIterable(
        (async function* () {
          streamPulled = true;
          yield new Uint8Array([1, 2, 3]);
        })(),
        (cause) => cause,
      ),
    } as unknown as HttpServerRequest.HttpServerRequest;

    // Directly prove handleAutomationWebhookHttpRequest refuses on Stable with ZERO stream pulls!
    const directResponse = await Effect.runPromise(
      handleAutomationWebhookHttpRequest().pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, syntheticRequest),
      ) as Effect.Effect<import("effect/unstable/http").HttpServerResponse.HttpServerResponse>,
    );
    expect(directResponse.status).toBe(403);
    expect(streamPulled).toBe(false);

    // End-to-end HTTP test on Stable with zero disk I/O
    const webhookRoot = path.join(tempHome, "userdata", "automation-webhooks");
    await withWebhookHttpServer(
      {
        serviceOptions: {
          desktopFlavor: "production",
        },
      },
      async (origin) => {
        const response = await fetch(
          `${origin}${AUTOMATION_WEBHOOK_INGRESS_ROUTE_PREFIX}/wh_stable`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ secret: "should-never-be-read" }),
          },
        );

        expect(response.status).toBe(403);
        expect(response.headers.get("cache-control")).toBe("no-store");
        const body = (await response.json()) as Record<string, unknown>;
        expect(body.error).toBe("feature_disabled");
        expect(JSON.stringify(body)).not.toContain("should-never-be-read");
      },
    );

    await expect(fs.access(webhookRoot)).rejects.toThrow();
  });

  it("returns 404 when AutomationWebhookService is not mounted and 405 on non-POST methods", async () => {
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_REMOTE_BUNDLE_ID);

    await withWebhookHttpServer({ serviceOptions: null }, async (origin) => {
      const missingService = await fetch(
        `${origin}${AUTOMATION_WEBHOOK_INGRESS_ROUTE_PREFIX}/wh_any`,
        {
          method: "POST",
          body: "{}",
        },
      );
      expect(missingService.status).toBe(404);

      const badMethod = await fetch(`${origin}${AUTOMATION_WEBHOOK_INGRESS_ROUTE_PREFIX}/wh_any`, {
        method: "GET",
      });
      expect(badMethod.status).toBe(405);
      expect(badMethod.headers.get("allow")).toBe("POST");
    });
  });

  it("enforces streaming <= 1 MiB body cap immediately (413) without buffering remaining chunks", async () => {
    const chunkSize = 256 * 1024;
    let pulledChunks = 0;
    const oversizedChunkedStream = Stream.fromAsyncIterable(
      (async function* () {
        for (let index = 0; index < 16; index += 1) {
          pulledChunks += 1;
          yield new Uint8Array(chunkSize);
        }
      })(),
      (cause) => cause,
    );

    const fakeRequest = {
      method: "POST",
      headers: {}, // No Content-Length (Transfer-Encoding: chunked simulation)
      stream: oversizedChunkedStream,
    } as unknown as HttpServerRequest.HttpServerRequest;

    const readResult = await Effect.runPromise(
      readRawWebhookBody(fakeRequest, AUTOMATION_WEBHOOK_MAX_BODY_BYTES),
    );
    expect(readResult).toEqual({ kind: "too-large" });
    // 4 chunks == 1 MiB; 5th chunk crosses 1 MiB and aborts immediately without pulling chunks 6..16!
    expect(pulledChunks).toBe(5);

    // Exact 1 MiB body succeeds without exceeding cap.
    const exactLimitStream = Stream.fromAsyncIterable(
      (async function* () {
        for (let index = 0; index < 4; index += 1) {
          yield new Uint8Array(chunkSize);
        }
      })(),
      (cause) => cause,
    );
    const exactLimitResult = await Effect.runPromise(
      readRawWebhookBody(
        {
          method: "POST",
          headers: {},
          stream: exactLimitStream,
        } as unknown as HttpServerRequest.HttpServerRequest,
        AUTOMATION_WEBHOOK_MAX_BODY_BYTES,
      ),
    );
    expect(exactLimitResult.kind).toBe("ok");
    if (exactLimitResult.kind === "ok") {
      expect(exactLimitResult.rawBody.byteLength).toBe(AUTOMATION_WEBHOOK_MAX_BODY_BYTES);
    }

    // Also verify declared Content-Length > 1 MiB short-circuits with zero chunks pulled.
    let declaredPulled = 0;
    const declaredOversized = {
      method: "POST",
      headers: { "content-length": String(AUTOMATION_WEBHOOK_MAX_BODY_BYTES + 1) },
      stream: Stream.fromEffect(
        Effect.sync(() => {
          declaredPulled += 1;
          return new Uint8Array(16);
        }),
      ),
    } as unknown as HttpServerRequest.HttpServerRequest;
    const declaredResult = await Effect.runPromise(readRawWebhookBody(declaredOversized));
    expect(declaredResult).toEqual({ kind: "too-large" });
    expect(declaredPulled).toBe(0);

    // End-to-end HTTP 413 over TCP for > 1 MiB body
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_REMOTE_BUNDLE_ID);
    await withWebhookHttpServer(
      {
        serviceOptions: { enabled: true },
        setup: (svc) =>
          Effect.asVoid(
            svc.registerWebhook({
              id: "wh_size_guard",
              automationId: "auto-size",
              projectId: "proj-1",
              name: "Size Guard",
              secrets: ["size-guard-secret-123456"],
            }),
          ),
      },
      async (origin) => {
        const oversizedBody = new Uint8Array(AUTOMATION_WEBHOOK_MAX_BODY_BYTES + 1);
        oversizedBody.fill(0x61);
        const res = await fetch(
          `${origin}${AUTOMATION_WEBHOOK_INGRESS_ROUTE_PREFIX}/wh_size_guard`,
          {
            method: "POST",
            body: oversizedBody,
          },
        );
        expect(res.status).toBe(413);
        const body = (await res.json()) as Record<string, unknown>;
        expect(body.error).toBe("payload_too_large");
      },
    );
  });

  it("verifies constant-time HMAC-SHA256 strictly BEFORE JSON.parse and maps 202/200/401/403/404/410/422 cleanly with zero echo", async () => {
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_REMOTE_BUNDLE_ID);

    const secret = "webhook-hmac-signing-secret-987654321";
    const svixSecret = `whsec_${Buffer.from("svix-signing-key-material-123456").toString("base64")}`;
    const secretInPayload = "sk-live-secret-payload-never-echo-9999";
    const dispatches: WebhookAutomationDispatchInput[] = [];

    await withWebhookHttpServer(
      {
        serviceOptions: {
          enabled: true,
          dispatchAutomation: (d) => {
            dispatches.push(d);
          },
        },
        setup: (svc) =>
          Effect.gen(function* () {
            yield* svc.registerWebhook({
              id: "wh_active",
              automationId: "auto-1",
              projectId: "proj-1",
              name: "Active Hook",
              secrets: [secret],
              filter: {
                match: "all",
                rules: [{ pointer: "/event", operator: "equals", value: "deploy.succeeded" }],
              },
            });
            yield* svc.registerWebhook({
              id: "wh_svix",
              automationId: "auto-2",
              projectId: "proj-1",
              name: "Svix Hook",
              signatureScheme: "standard-webhooks",
              secrets: [svixSecret],
            });
            yield* svc.registerWebhook({
              id: "wh_disabled",
              automationId: "auto-3",
              projectId: "proj-1",
              name: "Disabled Hook",
              enabled: false,
              secrets: [secret],
            });
            yield* svc.registerWebhook({
              id: "wh_revoked",
              automationId: "auto-4",
              projectId: "proj-1",
              name: "Revoked Hook",
              secrets: [secret],
            });
            yield* svc.revokeWebhook("wh_revoked" as never);
          }),
      },
      async (origin) => {
        // 1. Invalid signature on malformed JSON -> 401 BEFORE JSON.parse on payload
        const parseSpy = vi.spyOn(JSON, "parse");
        const badSigRes = await fetch(
          `${origin}${AUTOMATION_WEBHOOK_INGRESS_ROUTE_PREFIX}/wh_active`,
          {
            method: "POST",
            headers: {
              [QOOQI_WEBHOOK_SIGNATURE_HEADER]: `sha256=${"0".repeat(64)}`,
              [QOOQI_WEBHOOK_TIMESTAMP_HEADER]: String(FIXED_NOW_SEC),
              [QOOQI_WEBHOOK_DELIVERY_ID_HEADER]: "deliv_bad_sig",
            },
            body: `<<<MALFORMED_JSON_${secretInPayload}>>>`,
          },
        );
        expect(badSigRes.status).toBe(401);
        // JSON.parse may have been used only to load configs.json/secrets.json, never on malformed payload!
        for (const call of parseSpy.mock.calls) {
          expect(String(call[0])).not.toContain("MALFORMED_JSON");
        }
        parseSpy.mockRestore();
        const badSigText = await badSigRes.text();
        expect(badSigText).not.toContain(secret);
        expect(badSigText).not.toContain(secretInPayload);

        // 2. Expired timestamp -> 401 Unauthorized
        const validPayloadBytes = new TextEncoder().encode(
          JSON.stringify({ event: "deploy.succeeded", secretToken: secretInPayload }),
        );
        const expired = signQooqiWebhook({
          rawBody: validPayloadBytes,
          secret,
          timestampSeconds: FIXED_NOW_SEC - 305,
          deliveryId: "deliv_expired",
        });
        const expiredRes = await fetch(
          `${origin}${AUTOMATION_WEBHOOK_INGRESS_ROUTE_PREFIX}/wh_active`,
          {
            method: "POST",
            headers: expired.headers,
            body: validPayloadBytes,
          },
        );
        expect(expiredRes.status).toBe(401);

        // 3. Valid signature on malformed JSON -> 422 Unprocessable Entity (zero echo!)
        const malformedBytes = new TextEncoder().encode(`{not-json-${secretInPayload}`);
        const signedMalformed = signQooqiWebhook({
          rawBody: malformedBytes,
          secret,
          timestampSeconds: FIXED_NOW_SEC,
          deliveryId: "deliv_bad_json",
        });
        const malformedRes = await fetch(
          `${origin}${AUTOMATION_WEBHOOK_INGRESS_ROUTE_PREFIX}/wh_active`,
          {
            method: "POST",
            headers: signedMalformed.headers,
            body: malformedBytes,
          },
        );
        expect(malformedRes.status).toBe(422);
        const malformedText = await malformedRes.text();
        expect(JSON.parse(malformedText)).toMatchObject({ error: "invalid_json" });
        expect(malformedText).not.toContain(secretInPayload);
        expect(malformedText).not.toContain(secret);

        // 4. Valid signed matching payload -> 202 Accepted (unauthenticated by cookie, zero payload/secret echo!)
        const signedMatch = signQooqiWebhook({
          rawBody: validPayloadBytes,
          secret,
          timestampSeconds: FIXED_NOW_SEC,
          deliveryId: "deliv_ok_1",
        });
        const dispatchedRes = await fetch(
          `${origin}${AUTOMATION_WEBHOOK_INGRESS_ROUTE_PREFIX}/wh_active`,
          {
            method: "POST",
            headers: signedMatch.headers,
            body: validPayloadBytes,
          },
        );
        expect(dispatchedRes.status).toBe(202);
        const dispatchedText = await dispatchedRes.text();
        const dispatchedJson = JSON.parse(dispatchedText) as Record<string, unknown>;
        expect(dispatchedJson).toMatchObject({
          accepted: true,
          status: "dispatched",
          deliveryId: "deliv_ok_1",
        });
        expect(typeof dispatchedJson.receiptId).toBe("string");
        expect(dispatchedText).not.toContain(secret);
        expect(dispatchedText).not.toContain(secretInPayload);
        expect(dispatches).toHaveLength(1);

        // 5. Duplicate delivery replay -> 200 OK (idempotent, no second dispatch!)
        const duplicateRes = await fetch(
          `${origin}${AUTOMATION_WEBHOOK_INGRESS_ROUTE_PREFIX}/wh_active`,
          {
            method: "POST",
            headers: signedMatch.headers,
            body: validPayloadBytes,
          },
        );
        expect(duplicateRes.status).toBe(200);
        await expect(duplicateRes.json()).resolves.toMatchObject({
          accepted: true,
          status: "duplicate",
          deliveryId: "deliv_ok_1",
        });
        expect(dispatches).toHaveLength(1);

        // 6. Filtered-out payload -> 200 OK (recorded receipt, no dispatch)
        const nonMatchBytes = new TextEncoder().encode(
          JSON.stringify({ event: "deploy.ignored", secretToken: secretInPayload }),
        );
        const signedFiltered = signQooqiWebhook({
          rawBody: nonMatchBytes,
          secret,
          timestampSeconds: FIXED_NOW_SEC,
          deliveryId: "deliv_filtered_1",
        });
        const filteredRes = await fetch(
          `${origin}${AUTOMATION_WEBHOOK_INGRESS_ROUTE_PREFIX}/wh_active`,
          {
            method: "POST",
            headers: signedFiltered.headers,
            body: nonMatchBytes,
          },
        );
        expect(filteredRes.status).toBe(200);
        const filteredText = await filteredRes.text();
        expect(JSON.parse(filteredText)).toMatchObject({
          accepted: true,
          status: "filtered",
          deliveryId: "deliv_filtered_1",
        });
        expect(filteredText).not.toContain(secretInPayload);
        expect(dispatches).toHaveLength(1);

        // 7. Standard Webhooks (Svix) signed delivery -> 202 Accepted
        const svixBytes = new TextEncoder().encode(JSON.stringify({ event: "issue.opened" }));
        const svixSigned = signStandardWebhook({
          rawBody: svixBytes,
          secret: svixSecret,
          timestampSeconds: FIXED_NOW_SEC,
          webhookId: "msg_svix_http_1",
        });
        const svixRes = await fetch(`${origin}${AUTOMATION_WEBHOOK_INGRESS_ROUTE_PREFIX}/wh_svix`, {
          method: "POST",
          headers: svixSigned.headers,
          body: svixBytes,
        });
        expect(svixRes.status).toBe(202);
        await expect(svixRes.json()).resolves.toMatchObject({
          accepted: true,
          status: "dispatched",
          deliveryId: "msg_svix_http_1",
        });
        expect(dispatches).toHaveLength(2);

        // 8. Disabled -> 403, Unknown -> 404, Invalid ID -> 404, Revoked -> 410
        const disabledRes = await fetch(
          `${origin}${AUTOMATION_WEBHOOK_INGRESS_ROUTE_PREFIX}/wh_disabled`,
          { method: "POST", headers: signedMatch.headers, body: validPayloadBytes },
        );
        expect(disabledRes.status).toBe(403);

        const unknownRes = await fetch(
          `${origin}${AUTOMATION_WEBHOOK_INGRESS_ROUTE_PREFIX}/wh_does_not_exist`,
          { method: "POST", headers: signedMatch.headers, body: validPayloadBytes },
        );
        expect(unknownRes.status).toBe(404);

        const invalidIdRes = await fetch(
          `${origin}${AUTOMATION_WEBHOOK_INGRESS_ROUTE_PREFIX}/bad%2Eid`,
          { method: "POST", body: "{}" },
        );
        expect(invalidIdRes.status).toBe(404);

        const revokedRes = await fetch(
          `${origin}${AUTOMATION_WEBHOOK_INGRESS_ROUTE_PREFIX}/wh_revoked`,
          { method: "POST", headers: signedMatch.headers, body: validPayloadBytes },
        );
        expect(revokedRes.status).toBe(410);
      },
    );
  });

  it("maps internal dispatch failures to 500 with Error[ref:<id>] and zero leaked secrets or paths", async () => {
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_REMOTE_BUNDLE_ID);
    const runtimeSecret = "runtime-dispatch-secret-55443322";
    registerSecretValue(runtimeSecret);
    const secret = "webhook-dispatch-fail-secret-1234";

    await withWebhookHttpServer(
      {
        serviceOptions: {
          enabled: true,
          dispatchAutomation: async () => {
            throw new Error(
              `Database crash at /Users/alice/qooqi/state.sqlite with ${runtimeSecret}\n    at dispatch (/app/src/automation.ts:42:5)`,
            );
          },
        },
        setup: (svc) =>
          Effect.asVoid(
            svc.registerWebhook({
              id: "wh_fail",
              automationId: "auto-fail",
              projectId: "proj-1",
              name: "Failing Hook",
              secrets: [secret],
            }),
          ),
      },
      async (origin) => {
        const body = new TextEncoder().encode(JSON.stringify({ event: "boom" }));
        const signed = signQooqiWebhook({
          rawBody: body,
          secret,
          timestampSeconds: FIXED_NOW_SEC,
          deliveryId: "deliv_dispatch_fail",
        });
        const res = await fetch(`${origin}${AUTOMATION_WEBHOOK_INGRESS_ROUTE_PREFIX}/wh_fail`, {
          method: "POST",
          headers: signed.headers,
          body,
        });
        expect(res.status).toBe(500);
        const refHeader = res.headers.get("x-qooqi-error-ref");
        expect(refHeader).toBeTruthy();

        const rawText = await res.text();
        const parsed = JSON.parse(rawText) as Record<string, unknown>;
        expect(parsed.error).toBe("internal_error");
        expect(parsed.refId).toBe(refHeader);
        expect(String(parsed.message)).toContain(`Error[ref:${refHeader}]: `);
        expect(rawText).not.toContain(runtimeSecret);
        expect(rawText).not.toContain(secret);
        expect(rawText).not.toContain("/Users/alice");
        expect(rawText).not.toContain("state.sqlite");
        expect(rawText).not.toContain("automation.ts");
      },
    );
  });
});
