import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { clearRegisteredSecrets, registerSecretValue } from "../secrets/runtimeSecretRedaction.ts";
import {
  redactAgentTableText,
  redactAgentTableValue,
  redactAndBoundQueryResult,
} from "./secretRedaction.ts";

describe("agentTables secretRedaction", () => {
  beforeEach(() => {
    clearRegisteredSecrets();
  });

  afterEach(() => {
    clearRegisteredSecrets();
  });

  it("redacts registered runtime secrets (raw and URL-encoded) at token boundaries", () => {
    const runtimeSecret = "runtime_secret_value_abc12345";
    registerSecretValue(runtimeSecret);

    expect(redactAgentTableText(`token=${runtimeSecret}&ok=1`)).toBe("token=[redacted]&ok=1");
    expect(
      redactAgentTableText(`https://example.test/?s=${encodeURIComponent(runtimeSecret)}`),
    ).toBe("https://example.test/?s=[redacted]");
  });

  it("redacts standard static credential formats while preserving benign text", () => {
    const samples: ReadonlyArray<readonly [string, string]> = [
      ["key sk-proj-abcdefghijklmnop123456", "key [redacted]"],
      ["ghp_1234567890abcdefghijklmnop", "[redacted]"],
      ["AKIAIOSFODNN7EXAMPLE", "[redacted]"],
      [
        "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456",
        "Authorization: Bearer [redacted]",
      ],
      [
        "postgres://admin:supersecret@db.internal:5432/app",
        "postgres://[redacted]@db.internal:5432/app",
      ],
      ["password=myVerySecretPassword", "password=[redacted]"],
      ["-----BEGIN RSA PRIVATE KEY-----\nabc123\n-----END RSA PRIVATE KEY-----", "[redacted]"],
    ];

    for (const [input, expected] of samples) {
      expect(redactAgentTableText(input)).toBe(expected);
    }

    const benign = "Order #42 shipped to Paris on 2026-12-13 (status: delivered)";
    expect(redactAgentTableText(benign)).toBe(benign);
  });

  it("redacts secrets hidden inside serialized base64 BLOBs", () => {
    const raw = Buffer.from("Authorization: Bearer supersecrettoken999999", "utf8").toString(
      "base64",
    );
    const redacted = redactAgentTableValue({ __encoding: "base64", data: raw }) as {
      readonly __encoding: string;
      readonly data: string;
      readonly redacted?: boolean;
    };
    expect(redacted.redacted).toBe(true);
    expect(Buffer.from(redacted.data, "base64").toString("utf8")).toBe(
      "Authorization: Bearer [redacted]",
    );

    const harmless = Buffer.from([0, 1, 2, 3, 255]).toString("base64");
    expect(redactAgentTableValue({ __encoding: "base64", data: harmless })).toEqual({
      __encoding: "base64",
      data: harmless,
    });
  });

  it("re-enforces maxBytes if redaction expands serialized row size", () => {
    const shortSecret = "secret89";
    registerSecretValue(shortSecret);
    // Replacement "[redacted]" is 2 bytes longer than "secret89" per occurrence.
    const row = { a: shortSecret, b: shortSecret, c: shortSecret };
    const preBytes = Buffer.byteLength(JSON.stringify([row, row]), "utf8");
    const result = redactAndBoundQueryResult(
      {
        columns: ["a", "b", "c"],
        rows: [row, row],
        rowCount: 2,
        changes: 0,
        lastInsertRowid: null,
        truncated: false,
        bytes: preBytes,
      },
      preBytes,
      0,
    );

    expect(result.bytes).toBeLessThanOrEqual(preBytes);
    expect(result.truncated).toBe(true);
    expect(result.truncationReason).toBe("max_bytes");
    expect(result.rows.length).toBe(1);
    expect(result.rows[0]).toEqual({ a: "[redacted]", b: "[redacted]", c: "[redacted]" });
  });
});
