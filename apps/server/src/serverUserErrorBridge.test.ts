// FILE: serverUserErrorBridge.test.ts
// Purpose: Unit tests for the server-side userErrors + runtime secret redaction bridge.
// Layer: Server transport security tests

import {
  decodeErrorRefCarrier,
  encodeErrorRefCarrier,
  isValidErrorRefId,
} from "@qooqi/shared/userErrors";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { clearRegisteredSecrets, registerSecretValue } from "./secrets/runtimeSecretRedaction.ts";
import {
  bridgeServerUserError,
  decodeServerUserErrorCarrier,
  defaultHttpStatusForUserErrorCode,
  scrubServerErrorMessage,
  toServerHttpErrorResponse,
  toServerRpcUserError,
  toServerUserErrorPayload,
} from "./serverUserErrorBridge.ts";

describe("serverUserErrorBridge", () => {
  beforeEach(() => {
    clearRegisteredSecrets();
  });

  afterEach(() => {
    clearRegisteredSecrets();
  });

  it("converts raw internal errors into safe structured payloads with Error[ref:<id>] and zero leaked secrets, paths, or stacks", () => {
    const runtimeSecret = "qooqi-runtime-tenant-secret-847291";
    const explicitSecret = "whsec_c2VjcmV0S2V5VmFsdWUxMjM0NTY3ODkw";
    registerSecretValue(runtimeSecret);

    const rawError = new Error(
      [
        `SQLITE_BUSY: failed opening /Users/alice/projects/qooqi/state.sqlite with ${runtimeSecret} and ${explicitSecret} (url-encoded: ${encodeURIComponent(runtimeSecret)})`,
        "    at openDatabase (file:///Users/alice/projects/qooqi/apps/server/src/persistence/db.ts:104:17)",
        "    at async main (/opt/qooqi/server/index.mjs:42:9)",
      ].join("\n"),
    );
    (rawError as NodeJS.ErrnoException).code = "SQLITE_BUSY";

    const payload = toServerUserErrorPayload(rawError, {
      homeDir: "/Users/alice",
      extraSecrets: [explicitSecret],
    });

    expect(Object.keys(payload).toSorted()).toEqual([
      "category",
      "code",
      "message",
      "refId",
      "retryable",
    ]);
    expect(payload.code).toBe("DISK_BUSY");
    expect(payload.category).toBe("disk");
    expect(payload.retryable).toBe(true);
    expect(isValidErrorRefId(payload.refId)).toBe(true);
    expect(payload.message.startsWith(`Error[ref:${payload.refId}]: `)).toBe(true);

    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain(runtimeSecret);
    expect(serialized).not.toContain(explicitSecret);
    expect(serialized).not.toContain("/Users/alice");
    expect(serialized).not.toContain("state.sqlite");
    expect(serialized).not.toContain("openDatabase");
    expect(serialized).not.toContain("/opt/qooqi");
    expect(serialized).not.toContain("db.ts");
    expect(serialized).not.toContain("\n");

    const decoded = decodeErrorRefCarrier(payload.message);
    expect(decoded).not.toBeNull();
    expect(decoded?.refId).toBe(payload.refId);
    expect(decoded?.message).toContain("[redacted]");
    expect(decoded?.message).toContain("<path>");
  });

  it("scrubs Windows paths, UNC paths, file URIs, relative source paths, PEM blocks, and provider tokens", () => {
    const groqKey = "gsk_1234567890abcdefghijkl";
    const hfToken = "hf_1234567890abcdefghijkl";
    const raw = [
      `Read failed at C:\\Users\\bob\\AppData\\qooqi\\secret.env and \\\\fileserver\\share\\keys.pem`,
      `with ${groqKey} ${hfToken} and apps/server/src/http.ts:812:4 at file:///var/run/qooqi.sock`,
      "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqSECRET\n-----END PRIVATE KEY-----",
    ].join(" ");

    const scrubbed = scrubServerErrorMessage(raw, { homeDir: "C:\\Users\\bob" });
    expect(scrubbed).not.toContain("C:\\Users\\bob");
    expect(scrubbed).not.toContain("secret.env");
    expect(scrubbed).not.toContain("fileserver");
    expect(scrubbed).not.toContain("keys.pem");
    expect(scrubbed).not.toContain(groqKey);
    expect(scrubbed).not.toContain(hfToken);
    expect(scrubbed).not.toContain("apps/server/src/http.ts");
    expect(scrubbed).not.toContain("/var/run/qooqi.sock");
    expect(scrubbed).not.toContain("MIIEvQIBADANBgkqSECRET");
    expect(scrubbed).not.toContain("BEGIN PRIVATE KEY");
  });

  it("preserves existing Error[ref:<id>] correlation IDs while scrubbing registered secrets inside carriers", () => {
    const secret = "runtime-bearer-token-99887766";
    registerSecretValue(secret);

    const upstream = new Error(
      `Error invoking remote method 'voice:transcribe': Error: Error[ref:corr_42ef]: Upstream rejected ${secret} at /etc/qooqi/voice.json`,
    );
    (upstream as { status?: number }).status = 401;

    const bridged = bridgeServerUserError(upstream);
    expect(bridged.refId).toBe("corr_42ef");
    expect(bridged.code).toBe("AUTH_REQUIRED");
    expect(bridged.category).toBe("auth");
    expect(bridged.httpStatus).toBe(401);
    expect(bridged.message).not.toContain(secret);
    expect(bridged.message).not.toContain("/etc/qooqi");
    expect(bridged.message).toContain("Error[ref:corr_42ef]: ");

    const decoded = decodeServerUserErrorCarrier(
      encodeErrorRefCarrier("corr_42ef", `Failed using ${secret} in /tmp/work/file.txt`),
    );
    expect(decoded).not.toBeNull();
    expect(decoded?.refId).toBe("corr_42ef");
    expect(decoded?.message).not.toContain(secret);
    expect(decoded?.message).not.toContain("/tmp/work");
  });

  it("regenerates refId if an upstream carrier accidentally places a registered secret in refId", () => {
    const secretLikeRef = "secret_ref_value_123456";
    registerSecretValue(secretLikeRef);

    const bridged = bridgeServerUserError(new Error(`Error[ref:${secretLikeRef}]: Boom`));
    expect(bridged.refId).not.toBe(secretLikeRef);
    expect(isValidErrorRefId(bridged.refId)).toBe(true);
    expect(bridged.message).not.toContain(secretLikeRef);
  });

  it("supports preferGenericMessage for untrusted public endpoints without echoing internal detail", () => {
    const secret = "internal-db-secret-44332211";
    registerSecretValue(secret);
    const raw = Object.assign(new Error(`Internal panic for ${secret} at /srv/db/prod.sqlite`), {
      httpStatus: 500,
    });

    const payload = toServerUserErrorPayload(raw, {
      refId: "pub_01",
      preferGenericMessage: true,
      fallbackMessage: "Webhook delivery failed.",
    });

    expect(payload).toEqual({
      code: "INTERNAL_ERROR",
      category: "internal",
      retryable: false,
      refId: "pub_01",
      message: "Error[ref:pub_01]: Webhook delivery failed.",
    });
  });

  it("creates clean RPC errors without attaching unsanitized cause objects", () => {
    const secret = "rpc-internal-secret-909090";
    registerSecretValue(secret);
    const raw = Object.assign(new Error(`Rate limit hit for ${secret}`), { status: 429 });

    const rpcError = toServerRpcUserError(raw, { refId: "rpc_77" });
    expect(rpcError).toBeInstanceOf(Error);
    expect(rpcError.code).toBe("RATE_LIMITED");
    expect(rpcError.category).toBe("quota");
    expect(rpcError.retryable).toBe(true);
    expect(rpcError.refId).toBe("rpc_77");
    expect(rpcError.message).toContain("Error[ref:rpc_77]: ");
    expect(rpcError.message).not.toContain(secret);
    expect((rpcError as { cause?: unknown }).cause).toBeUndefined();
  });

  it("builds no-store Effect HTTP error responses with safe JSON body and ref header", () => {
    const secret = "http-secret-token-776655";
    registerSecretValue(secret);
    const err = Object.assign(new Error(`Gateway timeout with ${secret}`), { statusCode: 504 });

    const response = toServerHttpErrorResponse(err, { refId: "http_504" });
    expect(response.status).toBe(504);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["x-qooqi-error-ref"]).toBe("http_504");

    const bodyBytes = response.body._tag === "Uint8Array" ? response.body.body : new Uint8Array();
    const parsed = JSON.parse(new TextDecoder().decode(bodyBytes)) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      code: "TIMEOUT",
      category: "timeout",
      retryable: true,
      refId: "http_504",
    });
    expect(String(parsed.message)).toContain("Error[ref:http_504]: ");
    expect(String(parsed.message)).not.toContain(secret);
  });

  it("maps default HTTP statuses deterministically for every user error category", () => {
    expect(defaultHttpStatusForUserErrorCode("AUTH_REQUIRED")).toBe(401);
    expect(defaultHttpStatusForUserErrorCode("QUOTA_EXCEEDED")).toBe(402);
    expect(defaultHttpStatusForUserErrorCode("PERMISSION_DENIED")).toBe(403);
    expect(defaultHttpStatusForUserErrorCode("DISK_NOT_FOUND")).toBe(404);
    expect(defaultHttpStatusForUserErrorCode("VALIDATION_ERROR")).toBe(400);
    expect(defaultHttpStatusForUserErrorCode("RATE_LIMITED")).toBe(429);
    expect(defaultHttpStatusForUserErrorCode("NETWORK_TLS_ERROR")).toBe(502);
    expect(defaultHttpStatusForUserErrorCode("NETWORK_UPSTREAM_UNAVAILABLE")).toBe(503);
    expect(defaultHttpStatusForUserErrorCode("TIMEOUT")).toBe(504);
    expect(defaultHttpStatusForUserErrorCode("DISK_FULL")).toBe(507);
    expect(defaultHttpStatusForUserErrorCode("INTERNAL_ERROR")).toBe(500);
  });
});
