import { afterEach, describe, expect, it } from "vitest";

import {
  clearRegisteredSecrets,
  MIN_REGISTERED_SECRET_LENGTH,
  redactRegisteredSecrets,
  registeredSecretCount,
  registerSecretValue,
  RuntimeSecretRegistry,
  unregisterSecretValue,
} from "./runtimeSecretRedaction.ts";

afterEach(() => {
  clearRegisteredSecrets();
});

describe("runtimeSecretRedaction", () => {
  it("ignores empty, whitespace-only, and short (<8 char) values", () => {
    expect(MIN_REGISTERED_SECRET_LENGTH).toBe(8);
    expect(registerSecretValue("")).toBe(false);
    expect(registerSecretValue("       ")).toBe(false);
    expect(registerSecretValue("   abc   ")).toBe(false);
    expect(registerSecretValue("short77")).toBe(false);
    expect(registeredSecretCount()).toBe(0);

    const benign = "https://github.com/short77/repo?page=1";
    expect(redactRegisteredSecrets(benign)).toBe(benign);
  });

  it("redacts exact tokens in headers, query params, URLs, JSON strings, and env assignments", () => {
    const token = "ghp_9xK2mP7qR4sT8vW1yZ";
    expect(registerSecretValue(token)).toBe(true);

    expect(redactRegisteredSecrets(`Authorization: Bearer ${token}`)).toBe(
      "Authorization: Bearer [redacted]",
    );
    expect(redactRegisteredSecrets(`https://api.example.com/v1?access_token=${token}&page=2`)).toBe(
      "https://api.example.com/v1?access_token=[redacted]&page=2",
    );
    expect(redactRegisteredSecrets(`https://api.example.com/tokens/${token}/verify`)).toBe(
      "https://api.example.com/tokens/[redacted]/verify",
    );
    expect(redactRegisteredSecrets(`{"token":"${token}","ok":true}`)).toBe(
      '{"token":"[redacted]","ok":true}',
    );
    expect(redactRegisteredSecrets(`https://user:${token}@db.example.com/app`)).toBe(
      "https://user:[redacted]@db.example.com/app",
    );
    expect(redactRegisteredSecrets(`export CUSTOM_VAR=${token}; run`)).toBe(
      "export CUSTOM_VAR=[redacted]; run",
    );
  });

  it("redacts URL-encoded and form-encoded variants (including lowercase percent hex)", () => {
    const complexSecret = "p@ss+w/rd=99 secret!";
    expect(registerSecretValue(complexSecret)).toBe(true);

    const encodedUpper = encodeURIComponent(complexSecret);
    const encodedLower = encodedUpper.toLowerCase();
    const formEncoded = encodedUpper.replaceAll("%20", "+");

    expect(redactRegisteredSecrets(`https://example.com/?k=${encodedUpper}&v=1`)).toBe(
      "https://example.com/?k=[redacted]&v=1",
    );
    expect(redactRegisteredSecrets(`https://example.com/?k=${encodedLower}&v=1`)).toBe(
      "https://example.com/?k=[redacted]&v=1",
    );
    expect(redactRegisteredSecrets(`body=token=${formEncoded}&ok=true`)).toBe(
      "body=token=[redacted]&ok=true",
    );
    // Double-delimited redirect URL where `=` is encoded as `%3D` and `&` as `%26`.
    const simpleSecret = "secTok987654";
    expect(registerSecretValue(simpleSecret)).toBe(true);
    expect(
      redactRegisteredSecrets(
        `https://app.example/?next=https%3A%2F%2Fapi.example%2F%3Ftoken%3D${simpleSecret}%26ok%3D1`,
      ),
    ).toBe("https://app.example/?next=https%3A%2F%2Fapi.example%2F%3Ftoken%3D[redacted]%26ok%3D1");
  });

  it("uses whole-token boundaries so benign URLs and identifiers containing a secret substring are never corrupted", () => {
    expect(registerSecretValue("document")).toBe(true);
    expect(registerSecretValue("alpha123")).toBe(true);

    const benignSamples = [
      "https://docs.example.com/documentation/getting-started",
      "https://example.com/api/v2/my_document_store",
      "const myalpha123value = read_alpha123_config();",
      "https://cdn.example.com/assets/alpha12345.js",
      "https://example.com/prealpha123/index.html",
    ];

    for (const sample of benignSamples) {
      expect(redactRegisteredSecrets(sample), sample).toBe(sample);
    }

    // Exact delimited occurrences ARE still redacted.
    expect(redactRegisteredSecrets("https://example.com/api?k=alpha123&doc=document")).toBe(
      "https://example.com/api?k=[redacted]&doc=[redacted]",
    );
  });

  it("matches longest secret first and supports bounded eviction and unregistration", () => {
    const registry = new RuntimeSecretRegistry(2);
    expect(registry.register("token_base_1234")).toBe(true);
    expect(registry.register("token_base_1234_extended")).toBe(true);

    expect(registry.redact("val=token_base_1234_extended")).toBe("val=[redacted]");

    // Evicts oldest entry when exceeding capacity.
    expect(registry.register("third_secret_9999")).toBe(true);
    expect(registry.size).toBe(2);
    expect(registry.redact("old=token_base_1234 new=third_secret_9999")).toBe(
      "old=token_base_1234 new=[redacted]",
    );

    expect(registerSecretValue("temp_secret_1234")).toBe(true);
    expect(unregisterSecretValue("temp_secret_1234")).toBe(true);
    expect(redactRegisteredSecrets("key=temp_secret_1234")).toBe("key=temp_secret_1234");
  });
});
