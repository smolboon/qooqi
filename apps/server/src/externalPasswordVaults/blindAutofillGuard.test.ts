import { ExternalVaultItemId } from "@qooqi/contracts";
import {
  QOOQI_DESKTOP_BUNDLE_ID_ENV,
  QOOQI_PRODUCTION_BUNDLE_ID,
} from "@qooqi/shared/desktopIdentity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearRegisteredSecrets,
  redactRegisteredSecrets,
} from "../secrets/runtimeSecretRedaction.ts";
import { executeBlindAutofill } from "./blindAutofillGuard.ts";
import type { ExternalVaultConnector } from "./connectorTypes.ts";
import { ExternalPasswordVaultError, MAX_LENGTH_EXCEEDED_ERROR_MESSAGE } from "./errors.ts";

function makeStubConnector(options: {
  readonly origins?: readonly string[];
  readonly secret?: string;
  readonly postFetchOrigins?: readonly string[];
}) {
  const itemId = ExternalVaultItemId.makeUnsafe("item-github-1");
  const origins = options.origins ?? ["https://github.com"];
  const secret = options.secret ?? "VerySecretPassword-42Chars-0123456789abcde";

  const verifyVaultAccess = vi.fn(async () => ({
    provider: "onepassword" as const,
    vaultName: "Shared with Qooqi",
    vaultId: "vault-shared",
  }));
  const listItems = vi.fn(async () => [
    {
      itemId,
      title: "GitHub",
      usernameHint: "alice@example.com",
      origins: [...origins],
      provider: "onepassword" as const,
    },
  ]);
  const getItemSummary = vi.fn(async (_config: unknown, requestedId: string) =>
    requestedId === itemId
      ? {
          itemId,
          title: "GitHub",
          usernameHint: "alice@example.com",
          origins: [...origins],
          provider: "onepassword" as const,
        }
      : null,
  );
  const getItemSecret = vi.fn(async () => ({
    itemId,
    fieldKind: "password" as const,
    secret,
    origins: options.postFetchOrigins ? [...options.postFetchOrigins] : [...origins],
  }));

  const connector: ExternalVaultConnector = {
    provider: "onepassword",
    verifyVaultAccess,
    listItems,
    getItemSummary,
    getItemSecret,
  };

  return { connector, itemId, secret, verifyVaultAccess, listItems, getItemSummary, getItemSecret };
}

describe("blindAutofillGuard security invariants", () => {
  beforeEach(() => {
    clearRegisteredSecrets();
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    clearRegisteredSecrets();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("refuses immediately on Stable (production) with FEATURE_DISABLED and zero connector calls", async () => {
    const stub = makeStubConnector({});
    const applySecret = vi.fn();

    await expect(
      executeBlindAutofill({
        connector: stub.connector,
        config: { provider: "onepassword" },
        request: {
          itemId: stub.itemId,
          targetOrigin: "https://github.com",
          fieldKind: "password",
        },
        applySecret,
        desktopFlavor: "production",
      }),
    ).rejects.toMatchObject({ code: "FEATURE_DISABLED" });

    // `enabled: true` must NEVER bypass a Stable (`production`) refusal.
    await expect(
      executeBlindAutofill({
        connector: stub.connector,
        config: { provider: "onepassword" },
        request: {
          itemId: stub.itemId,
          targetOrigin: "https://github.com",
          fieldKind: "password",
        },
        applySecret,
        desktopFlavor: "production",
        enabled: true,
      }),
    ).rejects.toMatchObject({ code: "FEATURE_DISABLED" });

    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_PRODUCTION_BUNDLE_ID);
    await expect(
      executeBlindAutofill({
        connector: stub.connector,
        config: { provider: "onepassword" },
        request: {
          itemId: stub.itemId,
          targetOrigin: "https://github.com",
          fieldKind: "password",
        },
        applySecret,
        enabled: true,
      }),
    ).rejects.toMatchObject({ code: "FEATURE_DISABLED" });

    // Explicit `enabled: false` still narrows/disables on non-Stable flavors.
    await expect(
      executeBlindAutofill({
        connector: stub.connector,
        config: { provider: "onepassword" },
        request: {
          itemId: stub.itemId,
          targetOrigin: "https://github.com",
          fieldKind: "password",
        },
        applySecret,
        desktopFlavor: "remote",
        enabled: false,
      }),
    ).rejects.toMatchObject({ code: "FEATURE_DISABLED" });

    expect(stub.getItemSummary).not.toHaveBeenCalled();
    expect(stub.getItemSecret).not.toHaveBeenCalled();
    expect(applySecret).not.toHaveBeenCalled();
  });

  it("verifies target origin BEFORE fetching any secret and rejects spoofed origins", async () => {
    const stub = makeStubConnector({ origins: ["https://acme.co.uk", "https://github.com"] });
    const applySecret = vi.fn();

    const spoofedOrigins = [
      "http://github.com",
      "javascript:alert(1)",
      "https://evil-github.com",
      "https://github.com.evil.com",
      "https://github.com@evil.com",
      "https://evil.co.uk",
      "https://140.82.121.4",
    ];

    for (const targetOrigin of spoofedOrigins) {
      await expect(
        executeBlindAutofill({
          connector: stub.connector,
          config: { provider: "onepassword" },
          request: {
            itemId: stub.itemId,
            targetOrigin,
            fieldKind: "password",
          },
          applySecret,
          desktopFlavor: "remote",
        }),
      ).rejects.toBeInstanceOf(ExternalPasswordVaultError);
    }

    // Secret must NEVER be fetched or applied for any rejected origin.
    expect(stub.getItemSecret).not.toHaveBeenCalled();
    expect(applySecret).not.toHaveBeenCalled();
  });

  it("enforces TOCTOU post-fetch origin check before calling applySecret", async () => {
    const stub = makeStubConnector({
      origins: ["https://github.com"],
      postFetchOrigins: ["https://gitlab.com"],
    });
    const applySecret = vi.fn();

    await expect(
      executeBlindAutofill({
        connector: stub.connector,
        config: { provider: "onepassword" },
        request: {
          itemId: stub.itemId,
          targetOrigin: "https://github.com",
          fieldKind: "password",
        },
        applySecret,
        desktopFlavor: "remote",
      }),
    ).rejects.toMatchObject({ code: "ORIGIN_MISMATCH" });

    expect(applySecret).not.toHaveBeenCalled();
  });

  it("enforces no-length-leak maxLength errors with zero digits and identical payloads across password lengths", async () => {
    const lengthsToTest = [19, 37, 42, 128];
    const serializedErrors: string[] = [];

    for (const actualLength of lengthsToTest) {
      const secret = "P".repeat(actualLength - 4) + "!9xZ";
      expect(secret.length).toBe(actualLength);

      const stub = makeStubConnector({ secret });
      const applySecret = vi.fn();

      let caught: unknown;
      try {
        await executeBlindAutofill({
          connector: stub.connector,
          config: { provider: "onepassword" },
          request: {
            itemId: stub.itemId,
            targetOrigin: "https://github.com",
            fieldKind: "password",
            maxLength: 16,
          },
          applySecret,
          desktopFlavor: "remote",
        });
      } catch (error) {
        caught = error;
      }

      expect(applySecret).not.toHaveBeenCalled();
      expect(caught).toBeInstanceOf(ExternalPasswordVaultError);
      const err = caught as ExternalPasswordVaultError;
      expect(err.code).toBe("MAX_LENGTH_EXCEEDED");
      expect(err.message).toBe(MAX_LENGTH_EXCEEDED_ERROR_MESSAGE);
      expect(err.details).toBeUndefined();
      expect(err.cause).toBeUndefined();

      // Zero digits anywhere in the error message; zero password-length or maxLength info leaked.
      expect(/\d/.test(err.message)).toBe(false);
      expect(err.message).not.toContain(String(actualLength));
      expect(err.message).not.toContain("16");
      expect(err.message).not.toContain(secret);

      serializedErrors.push(
        JSON.stringify({ code: err.code, message: err.message, details: err.details }),
      );
    }

    // All error payloads across different password lengths must be bit-for-bit indistinguishable.
    expect(new Set(serializedErrors).size).toBe(1);
  });

  it("executes blind applySecret, registers secret for redaction, scrubs callback errors, and never returns the secret", async () => {
    const secret = "Exact16CharPass!";
    expect(secret.length).toBe(16);
    const stub = makeStubConnector({ secret });
    const receivedSecrets: string[] = [];

    const outcome = await executeBlindAutofill({
      connector: stub.connector,
      config: { provider: "onepassword" },
      request: {
        itemId: stub.itemId,
        targetOrigin: "https://github.com/login",
        fieldKind: "password",
        maxLength: 16,
      },
      applySecret: async (value) => {
        receivedSecrets.push(value);
      },
      desktopFlavor: "remote",
    });

    expect(receivedSecrets).toEqual([secret]);
    expect(outcome).toEqual({
      filled: true,
      itemId: stub.itemId,
      origin: "https://github.com",
    });
    expect(Object.keys(outcome).toSorted()).toEqual(["filled", "itemId", "origin"]);
    expect(JSON.stringify(outcome)).not.toContain(secret);
    expect(redactRegisteredSecrets(`CDP debug line: ${secret}`)).toBe("CDP debug line: [redacted]");

    // If applySecret throws an error echoing even a short (< 8 char) secret, the error is scrubbed.
    const shortSecret = "Ab1!xY";
    const shortStub = makeStubConnector({ secret: shortSecret });
    let callbackErr: unknown;
    try {
      await executeBlindAutofill({
        connector: shortStub.connector,
        config: { provider: "onepassword" },
        request: {
          itemId: shortStub.itemId,
          targetOrigin: "https://github.com",
          fieldKind: "password",
        },
        applySecret: async (value) => {
          throw new Error(`CDP input rejected value ${value}`);
        },
        desktopFlavor: "remote",
      });
    } catch (error) {
      callbackErr = error;
    }

    expect(callbackErr).toBeInstanceOf(ExternalPasswordVaultError);
    const err = callbackErr as ExternalPasswordVaultError;
    expect(err.code).toBe("AUTOFILL_FAILED");
    expect(err.message).not.toContain(shortSecret);
    expect(err.message).toContain("[redacted]");
  });

  it("prevents per-request flags from weakening vault config exact-origin or loopback policies", async () => {
    const stub = makeStubConnector({ origins: ["https://github.com", "http://127.0.0.1:3000"] });
    const applySecret = vi.fn();

    // Request asks for same-registrable-domain, but config pins exact -> must refuse subdomain.
    await expect(
      executeBlindAutofill({
        connector: stub.connector,
        config: { provider: "onepassword", originMatchMode: "exact" },
        request: {
          itemId: stub.itemId,
          targetOrigin: "https://gist.github.com",
          fieldKind: "password",
          originMatchMode: "same-registrable-domain",
        },
        applySecret,
        desktopFlavor: "remote",
      }),
    ).rejects.toMatchObject({ code: "ORIGIN_MISMATCH" });

    // Request asks for allowLoopbackHttp: true, but config has allowLoopbackHttp: false -> must refuse http.
    await expect(
      executeBlindAutofill({
        connector: stub.connector,
        config: { provider: "onepassword", allowLoopbackHttp: false },
        request: {
          itemId: stub.itemId,
          targetOrigin: "http://127.0.0.1:3000",
          fieldKind: "password",
          allowLoopbackHttp: true,
        },
        applySecret,
        desktopFlavor: "remote",
      }),
    ).rejects.toMatchObject({ code: "INVALID_ORIGIN" });

    expect(stub.getItemSecret).not.toHaveBeenCalled();
    expect(applySecret).not.toHaveBeenCalled();
  });
});
