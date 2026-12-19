// FILE: wave9Wiring.test.ts
// Purpose: Proves the live WS/HTTP error paths run through the server user-error bridge
//          (secrets, stack frames and paths scrubbed) without changing error codes or shapes,
//          and that the status CLI never prints secrets while reporting actionable findings.
// Layer: Server transport security regression tests

import http from "node:http";
import os from "node:os";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { WsRpcError } from "@qooqi/contracts";
import { VOICE_TRANSCRIPTION_UPLOAD_ROUTE_PATH } from "@qooqi/shared/binaryTransfer";
import { Effect, Exit, Layer, Schema, Scope } from "effect";
import { HttpRouter } from "effect/unstable/http";
import { RpcSerialization } from "effect/unstable/rpc";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ServerAuth, type ServerAuthShape } from "./auth/Services/ServerAuth";
import { ServerConfig, type ServerConfigShape } from "./config";
import { binaryUploadEffectRouteLayer } from "./http";
import { ProviderDeliveryRecoveryError } from "./orchestration/Errors";
import { ProviderAdapterRegistry } from "./provider/Services/ProviderAdapterRegistry";
import { RemoteSessionRegistryLive } from "./remoteSessions/sessionRegistry";
import { redactServerErrorText, scrubOutgoingRpcErrorMessage } from "./serverUserErrorBridge";
import {
  evaluateQooqiServerStatus,
  fetchQooqiServerStatus,
  formatQooqiServerStatus,
} from "./serverStatusCli";
import { toWsRpcError, withScrubbedWsErrors } from "./wsRpc";

// Assembled at runtime so no literal token-shaped string exists in source.
const FAKE_API_KEY = [["s", "k"].join(""), "live", "A1b2C3d4E5f6G7h8I9j0"].join("-");
const FAKE_BEARER = "Zm9vYmFyLXRva2VuLXZhbHVlLTEyMzQ1Ng";
const HOME_PATH = `${os.homedir()}/projects/private/.env`;
const STACK = "    at Object.run (/Users/someone/qooqi/apps/server/src/secret.ts:10:5)";

function leakyMessage(): string {
  return `Upstream failed with ${FAKE_API_KEY} (Bearer ${FAKE_BEARER}) reading ${HOME_PATH}\n${STACK}\n    at async Promise.all (index 0)`;
}

function expectScrubbed(text: string): void {
  expect(text).not.toContain(FAKE_API_KEY);
  expect(text).not.toContain(FAKE_BEARER);
  expect(text).not.toContain(os.homedir());
  expect(text).not.toContain("secret.ts");
  expect(text).not.toContain("at Object.run");
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("redactServerErrorText", () => {
  it("scrubs secrets, stack frames and paths but keeps benign wording and line structure", () => {
    const redacted = redactServerErrorText(leakyMessage());
    expectScrubbed(redacted);
    expect(redacted).toContain("Upstream failed with");
  });

  it("leaves ordinary client-facing messages untouched", () => {
    for (const message of [
      "Invalid bootstrap payload.",
      "Server URL must use http:// or https://.",
      "Request body too large.",
      "Thread thread.turn.start was rejected: at least one message is required",
    ]) {
      expect(redactServerErrorText(message)).toBe(message);
    }
  });
});

describe("WS error wiring", () => {
  it("keeps typed codes and shapes while scrubbing raw fallbacks", () => {
    const recovery = new ProviderDeliveryRecoveryError({ reason: "stop-required" });
    expect(toWsRpcError(recovery, "Recovery failed")).toMatchObject({
      code: "PROVIDER_DELIVERY_STOP_REQUIRED",
      retryable: false,
      message: recovery.message,
    });

    const raw = new Error(leakyMessage());
    const mapped = toWsRpcError(raw, "Fallback");
    expect(Schema.is(WsRpcError)(mapped)).toBe(true);
    expect(mapped.code).toBeUndefined();
    expectScrubbed(mapped.message);
    // The in-process cause stays intact for server-side logging.
    expect(mapped.cause).toBe(raw);
  });

  it("scrubs the encoded failure the socket would write, including the cause", () => {
    const mapped = toWsRpcError(new Error(leakyMessage()), "Fallback");
    const encoded = Schema.encodeSync(WsRpcError)(mapped);
    const wire = withScrubbedWsErrors(RpcSerialization.json)
      .makeUnsafe()
      .encode({
        _tag: "Exit",
        requestId: "1",
        exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: encoded }] },
      } as never);
    const text = String(wire);
    expectScrubbed(text);
    expect(JSON.parse(text)).toMatchObject({
      _tag: "Exit",
      exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "WsRpcError" } }] },
    });
  });

  it("preserves codes, retry hints and structured fields on the wire", () => {
    const error = new WsRpcError({
      message: "Rate limited",
      code: "BILLING_PENDING",
      retryable: true,
      retryAfterMs: 1500,
      remainingAttempts: 2,
    });
    const message = {
      _tag: "Exit",
      requestId: "7",
      exit: {
        _tag: "Failure",
        cause: [{ _tag: "Fail", error: Schema.encodeSync(WsRpcError)(error) }],
      },
    };
    const scrubbed = scrubOutgoingRpcErrorMessage(message);
    expect(scrubbed).toEqual(message);
  });

  it("scrubs protocol defects, drops stacks, and never rewrites success payloads", () => {
    const defect = scrubOutgoingRpcErrorMessage({
      _tag: "Defect",
      defect: { name: "Error", message: leakyMessage(), stack: STACK },
    });
    expectScrubbed(JSON.stringify(defect));
    expect(JSON.stringify(defect)).not.toContain('"stack"');

    const die = scrubOutgoingRpcErrorMessage({
      _tag: "Exit",
      requestId: "2",
      exit: { _tag: "Failure", cause: [{ _tag: "Die", defect: leakyMessage() }] },
    });
    expectScrubbed(JSON.stringify(die));

    const success = {
      _tag: "Chunk",
      requestId: "3",
      values: [{ note: `user text mentioning ${HOME_PATH}` }],
    };
    expect(scrubOutgoingRpcErrorMessage(success)).toBe(success);
    const exitSuccess = {
      _tag: "Exit",
      requestId: "4",
      exit: { _tag: "Success", value: { path: HOME_PATH } },
    };
    expect(scrubOutgoingRpcErrorMessage(exitSuccess)).toBe(exitSuccess);
  });
});

describe("HTTP error wiring", () => {
  it("scrubs the unhandled-error JSON body without changing its shape or status", async () => {
    const scope = await Effect.runPromise(Scope.make("sequential"));
    let nodeServer: http.Server | null = null;
    const baseDir = os.tmpdir();
    const config = {
      mode: "web",
      port: 0,
      host: "127.0.0.1",
      cwd: baseDir,
      homeDir: os.homedir(),
      baseDir,
      authToken: undefined,
    } as unknown as ServerConfigShape;
    try {
      await Effect.runPromise(
        Scope.provide(
          Effect.gen(function* () {
            const httpServer = yield* NodeHttpServer.make(
              () => {
                nodeServer = http.createServer();
                return nodeServer;
              },
              { port: 0, host: "127.0.0.1" },
            );
            yield* httpServer.serve(yield* HttpRouter.toHttpEffect(binaryUploadEffectRouteLayer));
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(ServerConfig, config),
                RemoteSessionRegistryLive,
                Layer.succeed(ServerAuth, {
                  authenticateHttpRequest: () => Effect.fail(new Error(leakyMessage())),
                } as unknown as ServerAuthShape),
                Layer.succeed(ProviderAdapterRegistry, {} as never),
                NodeHttpServer.layerHttpServices,
              ),
            ) as never,
          ),
          scope,
        ),
      );
      const address = (nodeServer as http.Server | null)?.address();
      if (!address || typeof address !== "object") throw new Error("Expected server address");
      const response = await fetch(
        `http://127.0.0.1:${address.port}${VOICE_TRANSCRIPTION_UPLOAD_ROUTE_PATH}?provider=codex`,
        {
          method: "POST",
          headers: { Authorization: "Bearer test-token" },
          body: new Uint8Array(4),
        },
      );
      const body = (await response.json()) as Record<string, unknown>;
      expect(response.status).toBe(500);
      expect(Object.keys(body)).toEqual(["error"]);
      expect(typeof body.error).toBe("string");
      expectScrubbed(String(body.error));
      expect(String(body.error)).toContain("Upstream failed with");
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });
});

describe("status diagnostics", () => {
  it("never prints credentials, tokens or paths from transport failures", async () => {
    const result = await fetchQooqiServerStatus({
      fetch: async () => {
        throw new Error(leakyMessage());
      },
    });
    expect(result.reachable).toBe(false);
    const text = formatQooqiServerStatus(result);
    expectScrubbed(JSON.stringify(result));
    expectScrubbed(text);
    expect(text).toContain("SERVER_UNREACHABLE");
  });

  it("keeps the healthy output byte-identical and adds no findings", async () => {
    const result = await fetchQooqiServerStatus({
      fetch: async () =>
        Response.json({
          status: "ok",
          startupReady: true,
          pushBusReady: true,
          projection: { state: "healthy", retryAttempts: 0, lagByProjector: { threads: 2 } },
        }),
    });
    expect(evaluateQooqiServerStatus(result)).toEqual([]);
    expect(formatQooqiServerStatus(result)).toBe(
      "Qooqi server: ready\nURL: http://127.0.0.1:3773\nProjection: healthy",
    );
  });

  it("reports actionable readiness, projection and budget findings with sanitized identifiers", async () => {
    const result = await fetchQooqiServerStatus({
      fetch: async () =>
        Response.json({
          status: "ok",
          startupReady: true,
          keybindingsReady: false,
          projection: {
            state: "degraded",
            hasFailure: true,
            retryAttempts: 5,
            missingProjectors: ["checkpoints", HOME_PATH],
            lagByProjector: { threads: 450, [HOME_PATH]: 9000 },
          },
          eventLoop: {
            available: true,
            sampleWindowMs: 30000,
            sampleCount: 100,
            delayP50Ms: 5,
            delayP99Ms: 250,
            delayMaxMs: 2500,
            utilization: 0.95,
            stallWindowCount: 3,
            maxStallMs: 2500,
            lastStall: null,
          },
        }),
    });
    const codes = evaluateQooqiServerStatus(result).map((finding) => finding.code);
    expect(codes).toEqual(
      expect.arrayContaining([
        "SUBSYSTEM_NOT_READY",
        "PROJECTION_NOT_HEALTHY",
        "PROJECTION_FAILURE",
        "PROJECTION_RETRYING",
        "PROJECTION_PROJECTORS_MISSING",
        "PROJECTION_LAG",
        "EVENT_LOOP_LATENCY",
        "EVENT_LOOP_STALL",
        "EVENT_LOOP_SATURATED",
      ]),
    );
    const text = formatQooqiServerStatus(result);
    expect(text).toContain("Next:");
    expect(text).toContain("threads (450)");
    expect(text).not.toContain(os.homedir());
  });
});
