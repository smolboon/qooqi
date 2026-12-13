// FILE: userErrors.test.ts
// Purpose: Unit tests for structured user error classification and secret-safe Error[ref:...] IPC carrier.
// Layer: Shared utility tests

import { describe, expect, it } from "vitest";

import {
  classifyUserError,
  createErrorWithRefCarrier,
  decodeErrorRefCarrier,
  encodeErrorRefCarrier,
  generateErrorRefId,
  isValidErrorRefId,
  USER_ERROR_CATEGORIES,
} from "./userErrors.ts";

function errnoError(code: string, message = `failed: ${code}`): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

describe("userErrors IPC ref carrier", () => {
  it("round-trips a refId and safe message cleanly", () => {
    const encoded = encodeErrorRefCarrier("err_a1b2c3d4", "Rate limit exceeded");
    expect(encoded).toBe("Error[ref:err_a1b2c3d4]: Rate limit exceeded");
    expect(decodeErrorRefCarrier(encoded)).toEqual({
      refId: "err_a1b2c3d4",
      message: "Rate limit exceeded",
    });
  });

  it("supports ref-only encoding when message is omitted or blank", () => {
    const encoded = encodeErrorRefCarrier("req-99", "   ");
    expect(encoded).toBe("Error[ref:req-99]");
    expect(decodeErrorRefCarrier(encoded)).toEqual({
      refId: "req-99",
      message: "",
    });
  });

  it("decodes ref carriers wrapped by Electron IPC invoke prefixes and nested causes", () => {
    const ipcWrapped = new Error(
      "Error invoking remote method 'skills:install': Error: Error[ref:ipc_42ab]: Archive validation failed",
    );
    expect(decodeErrorRefCarrier(ipcWrapped)).toEqual({
      refId: "ipc_42ab",
      message: "Archive validation failed",
    });

    const inner = createErrorWithRefCarrier("nested-7f", "Disk full");
    const outer = new Error("RPC failed", { cause: inner });
    expect(decodeErrorRefCarrier(outer)).toEqual({
      refId: "nested-7f",
      message: "Disk full",
    });
  });

  it("scrubs stack traces, home paths, PEM keys, bearer tokens, and secrets when encoding", () => {
    const leakyMessage = [
      "Failed reading /Users/alice/secrets/.env with Bearer sk-ant-secret12345678901234567890 and api_key=supersecretvalue12345",
      "    at readSecret (file:///Users/alice/app/server.ts:42:11)",
    ].join("\n");
    const encoded = encodeErrorRefCarrier("ref_sec01", leakyMessage, {
      homeDir: "/Users/alice",
    });

    expect(encoded).toContain("Error[ref:ref_sec01]: ");
    expect(encoded).not.toContain("/Users/alice");
    expect(encoded).not.toContain("sk-ant-secret");
    expect(encoded).not.toContain("supersecretvalue");
    expect(encoded).not.toContain("readSecret");
    expect(encoded).not.toContain("\n");

    const pemMessage =
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAsecret\n-----END RSA PRIVATE KEY-----";
    const encodedPem = encodeErrorRefCarrier("ref_pem01", pemMessage);
    expect(encodedPem).not.toContain("MIIEowIBAAKCAQEA");
    expect(encodedPem).not.toContain("BEGIN RSA PRIVATE KEY");

    const sysPathMessage = "Cannot read /etc/qooqi/prod.key or C:\\ProgramData\\qooqi\\secret.env";
    const encodedSysPath = encodeErrorRefCarrier("ref_path01", sysPathMessage);
    expect(encodedSysPath).not.toContain("/etc/qooqi");
    expect(encodedSysPath).not.toContain("ProgramData");
  });

  it("avoids double-wrapping an already encoded ref carrier", () => {
    const first = encodeErrorRefCarrier("first_1", "Timeout reached");
    const second = encodeErrorRefCarrier("second_2", first);
    expect(second).toBe("Error[ref:second_2]: Timeout reached");
  });

  it("rejects malformed or injection-attempt refIds", () => {
    expect(isValidErrorRefId("err_0123456789abcdef")).toBe(true);
    expect(isValidErrorRefId("bad]inject")).toBe(false);
    expect(isValidErrorRefId("has space")).toBe(false);
    expect(isValidErrorRefId("")).toBe(false);
    expect(() => encodeErrorRefCarrier("bad]inject", "msg")).toThrow(RangeError);
    expect(() => encodeErrorRefCarrier("", "msg")).toThrow(RangeError);
  });

  it("generates valid correlation refIds", () => {
    const id = generateErrorRefId();
    expect(id.startsWith("err_")).toBe(true);
    expect(isValidErrorRefId(id)).toBe(true);
  });

  it("returns null when no carrier is present", () => {
    expect(decodeErrorRefCarrier(new Error("plain error"))).toBeNull();
    expect(decodeErrorRefCarrier(null)).toBeNull();
  });
});

describe("classifyUserError", () => {
  it.each([
    [
      "HTTP 401 unauthorized",
      Object.assign(new Error("Unauthorized"), { status: 401 }),
      { category: "auth", code: "AUTH_REQUIRED", retryable: false, httpStatus: 401 },
    ],
    [
      "HTTP 401 expired session",
      Object.assign(new Error("OAuth token expired"), { statusCode: 401 }),
      { category: "auth", code: "AUTH_EXPIRED", retryable: false, httpStatus: 401 },
    ],
    [
      "Invalid API key message",
      new Error("Incorrect API key provided: sk-12345678901234567890"),
      { category: "auth", code: "AUTH_INVALID_CREDENTIALS", retryable: false },
    ],
    [
      "HTTP 429 rate limit",
      Object.assign(new Error("Too many requests"), { response: { status: 429 } }),
      { category: "quota", code: "RATE_LIMITED", retryable: true, httpStatus: 429 },
    ],
    [
      "Quota exceeded",
      new Error("Insufficient quota: credit balance exhausted"),
      { category: "quota", code: "QUOTA_EXCEEDED", retryable: false },
    ],
    [
      "Connection refused errno",
      errnoError("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:3773"),
      { category: "network", code: "NETWORK_CONNECTION_REFUSED", retryable: true },
    ],
    [
      "DNS failure errno",
      errnoError("ENOTFOUND", "getaddrinfo ENOTFOUND api.example.com"),
      { category: "network", code: "NETWORK_DNS_FAILED", retryable: true },
    ],
    [
      "TLS cert error",
      errnoError("CERT_HAS_EXPIRED", "certificate has expired"),
      { category: "network", code: "NETWORK_TLS_ERROR", retryable: false },
    ],
    [
      "HTTP 503 upstream",
      Object.assign(new Error("Service Unavailable"), { status: 503 }),
      {
        category: "network",
        code: "NETWORK_UPSTREAM_UNAVAILABLE",
        retryable: true,
        httpStatus: 503,
      },
    ],
    [
      "Disk full ENOSPC",
      errnoError("ENOSPC", "ENOSPC: no space left on device, write '/Users/bob/db.sqlite'"),
      { category: "disk", code: "DISK_FULL", retryable: false },
    ],
    [
      "SQLite busy",
      errnoError("SQLITE_BUSY", "SQLITE_BUSY: database is locked"),
      { category: "disk", code: "DISK_BUSY", retryable: true },
    ],
    [
      "SQLite corrupt",
      errnoError("SQLITE_CORRUPT", "database disk image is malformed"),
      { category: "disk", code: "DISK_IO_ERROR", retryable: false },
    ],
    [
      "Permission EACCES",
      errnoError("EACCES", "EACCES: permission denied, open '/etc/shadow'"),
      { category: "permission", code: "PERMISSION_DENIED", retryable: false },
    ],
    [
      "Sandbox denial",
      new Error("Write blocked: not allowed by sandbox policy"),
      { category: "permission", code: "SANDBOX_DENIED", retryable: false },
    ],
    [
      "Timeout errno",
      errnoError("ETIMEDOUT", "operation timed out"),
      { category: "timeout", code: "TIMEOUT", retryable: true },
    ],
    [
      "HTTP 504 gateway timeout",
      Object.assign(new Error("Gateway Timeout"), { status: 504 }),
      { category: "timeout", code: "TIMEOUT", retryable: true, httpStatus: 504 },
    ],
    [
      "JSON syntax validation error",
      new SyntaxError("Unexpected token } in JSON at position 42"),
      { category: "validation", code: "VALIDATION_ERROR", retryable: false },
    ],
    [
      "SQLite constraint violation",
      errnoError("SQLITE_CONSTRAINT_UNIQUE", "UNIQUE constraint failed"),
      { category: "validation", code: "VALIDATION_ERROR", retryable: false },
    ],
    [
      "AbortError cancellation",
      Object.assign(new Error("The operation was aborted"), { name: "AbortError" }),
      { category: "cancelled", code: "CANCELLED", retryable: false },
    ],
    [
      "HTTP 500 internal server error",
      Object.assign(new Error("Internal Server Error"), { status: 500 }),
      { category: "internal", code: "INTERNAL_SERVER_ERROR", retryable: true, httpStatus: 500 },
    ],
    [
      "Unknown runtime error",
      new TypeError("Cannot read properties of undefined"),
      { category: "internal", code: "INTERNAL_ERROR", retryable: false },
    ],
  ])("classifies %s", (_label, error, expected) => {
    const classified = classifyUserError(error);
    expect(classified).toMatchObject(expected);
    expect(USER_ERROR_CATEGORIES).toContain(classified.category);
    expect(isValidErrorRefId(classified.refId)).toBe(true);
    expect(classified.summaryKey.startsWith("error.")).toBe(true);
  });

  it("preserves decoded Error[ref:...] correlation id and never echoes secrets", () => {
    const secret = "sk-ant-api03-verySecretTokenValue9876543210";
    const ipcError = new Error(
      `Error invoking remote method 'provider:run': Error: Error[ref:corr_8899]: Unauthorized (${secret})`,
    );
    const classified = classifyUserError(ipcError);
    expect(classified.refId).toBe("corr_8899");
    expect(classified.category).toBe("auth");
    expect(JSON.stringify(classified)).not.toContain(secret);
  });

  it("handles cyclic causes and non-object throwables safely", () => {
    const cyclic: { message: string; cause?: unknown } = { message: "database is locked" };
    cyclic.cause = cyclic;
    const classified = classifyUserError(cyclic, { refId: "cyc_01" });
    expect(classified.refId).toBe("cyc_01");
    expect(classified.category).toBe("disk");
    expect(classified.code).toBe("DISK_BUSY");

    const fromNull = classifyUserError(null);
    expect(fromNull.category).toBe("internal");
    expect(isValidErrorRefId(fromNull.refId)).toBe(true);

    const fetchWithCause = new TypeError("fetch failed", {
      cause: errnoError("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:443"),
    });
    expect(classifyUserError(fetchWithCause)).toMatchObject({
      category: "network",
      code: "NETWORK_CONNECTION_REFUSED",
      retryable: true,
    });
  });
});
