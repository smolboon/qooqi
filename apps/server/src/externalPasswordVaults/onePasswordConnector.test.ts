import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearRegisteredSecrets,
  redactRegisteredSecrets,
} from "../secrets/runtimeSecretRedaction.ts";
import type { VaultCliRunRequest, VaultCliRunner } from "./cliProcessRunner.ts";
import { ExternalPasswordVaultError } from "./errors.ts";
import { createOnePasswordConnector } from "./onePasswordConnector.ts";

const ambiguousOpVaultRunner: VaultCliRunner = async () => ({
  exitCode: 0,
  signal: null,
  stdout: JSON.stringify([
    { id: "v-1", name: "Shared with Qooqi" },
    { id: "v-2", name: "Shared with Qooqi" },
  ]),
  stderr: "",
});

describe("OnePasswordConnector least-privilege vault isolation", () => {
  beforeEach(() => {
    clearRegisteredSecrets();
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    clearRegisteredSecrets();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("scopes every list and get command strictly to 'Shared with Qooqi' and returns metadata-only summaries", async () => {
    const calls: VaultCliRunRequest[] = [];
    const secretPassword = "Op-UltraSecret-Password-9921!";

    const runner: VaultCliRunner = async (req) => {
      calls.push(req);
      if (req.args[0] === "vault" && req.args[1] === "list") {
        return {
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify([
            { id: "vault-personal", name: "Personal" },
            { id: "vault-shared", name: "Shared with Qooqi" },
          ]),
          stderr: "",
        };
      }
      if (req.args[0] === "item" && req.args[1] === "list") {
        return {
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify([
            {
              id: "op-item-1",
              title: "GitHub Production",
              category: "LOGIN",
              additional_information: "alice@acme.com",
              vault: { id: "vault-shared", name: "Shared with Qooqi" },
              urls: [
                { primary: true, href: "https://github.com/login" },
                { href: "http://insecure.github.com" },
              ],
              // Even if extra secret keys existed on raw output, listItems must strip them.
              password: secretPassword,
              notes: "sensitive notes",
            },
          ]),
          stderr: "",
        };
      }
      if (req.args[0] === "item" && req.args[1] === "get") {
        return {
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({
            id: "op-item-1",
            title: "GitHub Production",
            vault: { id: "vault-shared", name: "Shared with Qooqi" },
            urls: [{ primary: true, href: "https://github.com/login" }],
            fields: [
              { id: "username", purpose: "USERNAME", value: "alice@acme.com" },
              { id: "password", purpose: "PASSWORD", type: "CONCEALED", value: secretPassword },
            ],
          }),
          stderr: "",
        };
      }
      throw new Error(`Unexpected op args: ${req.args.join(" ")}`);
    };

    const connector = createOnePasswordConnector({
      cliRunner: runner,
      baseEnv: { PATH: "/usr/bin", QOOQI_AUTH_TOKEN: "top-secret", OP_VAULT: "Personal" },
    });

    const summaries = await connector.listItems({ provider: "onepassword" });
    expect(summaries).toEqual([
      {
        itemId: "op-item-1",
        title: "GitHub Production",
        usernameHint: "alice@acme.com",
        origins: ["https://github.com"],
        provider: "onepassword",
      },
    ]);
    expect(JSON.stringify(summaries)).not.toContain(secretPassword);
    expect(JSON.stringify(summaries)).not.toContain("sensitive notes");

    // Verify exact argv scoping and stripped env.
    expect(calls).toHaveLength(2);
    expect(calls[0]!.command).toBe("op");
    expect(calls[0]!.args).toEqual(["vault", "list", "--format", "json"]);
    expect(calls[0]!.env.QOOQI_AUTH_TOKEN).toBeUndefined();
    expect(calls[0]!.env.OP_VAULT).toBeUndefined();

    expect(calls[1]!.args).toEqual([
      "item",
      "list",
      "--vault",
      "Shared with Qooqi",
      "--categories",
      "Login",
      "--format",
      "json",
    ]);

    // Retrieve secret and prove it is registered in runtimeSecretRedaction immediately.
    const retrieved = await connector.getItemSecret(
      { provider: "onepassword", account: "my.1password.com" },
      "op-item-1",
      "password",
    );
    expect(retrieved.secret).toBe(secretPassword);
    expect(calls[3]!.args).toEqual([
      "item",
      "get",
      "op-item-1",
      "--vault",
      "Shared with Qooqi",
      "--format",
      "json",
      "--account",
      "my.1password.com",
    ]);
    expect(redactRegisteredSecrets(`diagnostic log leaked ${secretPassword} here`)).toBe(
      "diagnostic log leaked [redacted] here",
    );
  });

  it("refuses to operate if the dedicated vault is missing or ambiguous and never touches Personal", async () => {
    const calls: VaultCliRunRequest[] = [];
    const missingVaultRunner: VaultCliRunner = async (req) => {
      calls.push(req);
      return {
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify([{ id: "vault-personal", name: "Personal" }]),
        stderr: "",
      };
    };

    const connector = createOnePasswordConnector({ cliRunner: missingVaultRunner });
    await expect(connector.listItems({ provider: "onepassword" })).rejects.toMatchObject({
      code: "VAULT_NOT_FOUND",
    });
    // Must only inspect vault list; never invoke `item list` or `item get` on Personal.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(["vault", "list", "--format", "json"]);

    const ambiguousConnector = createOnePasswordConnector({ cliRunner: ambiguousOpVaultRunner });
    await expect(
      ambiguousConnector.verifyVaultAccess({ provider: "onepassword" }),
    ).rejects.toMatchObject({ code: "VAULT_AMBIGUOUS" });
  });

  it("rejects wildcard, empty, flag-like, and control-char vault names with zero CLI spawns", async () => {
    const runner = vi.fn<VaultCliRunner>();
    const connector = createOnePasswordConnector({ cliRunner: runner });

    for (const vaultName of ["", "   ", "*", "all", "--all-vaults", "Shared\nVault"]) {
      await expect(
        connector.listItems({ provider: "onepassword", vaultName }),
      ).rejects.toMatchObject({ code: "INVALID_CONFIG" });
    }
    expect(runner).not.toHaveBeenCalled();
  });

  it("rejects cross-vault responses as VAULT_SCOPE_VIOLATION and never leaks stdout on malformed JSON", async () => {
    const leakedSecret = "RawSecretInBrokenJson-887766!";
    const runner: VaultCliRunner = async (req) => {
      if (req.args[0] === "vault") {
        return {
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify([{ id: "vault-shared", name: "Shared with Qooqi" }]),
          stderr: "",
        };
      }
      if (req.args[1] === "list") {
        return {
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify([
            {
              id: "personal-item",
              title: "Bank",
              vault: { id: "vault-personal", name: "Personal" },
              urls: [{ href: "https://bank.example.com" }],
            },
          ]),
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        signal: null,
        stdout: `{"broken": "${leakedSecret}`,
        stderr: "",
      };
    };

    const connector = createOnePasswordConnector({ cliRunner: runner });
    await expect(connector.listItems({ provider: "onepassword" })).rejects.toMatchObject({
      code: "VAULT_SCOPE_VIOLATION",
    });

    let parseErr: unknown;
    try {
      await connector.getItemSecret({ provider: "onepassword" }, "op-item-1", "password");
    } catch (error) {
      parseErr = error;
    }
    expect(parseErr).toBeInstanceOf(ExternalPasswordVaultError);
    expect((parseErr as ExternalPasswordVaultError).code).toBe("CLI_PARSE_ERROR");
    expect((parseErr as ExternalPasswordVaultError).message).not.toContain(leakedSecret);
  });

  it("maps locked vaults, timeouts, and non-zero exits cleanly", async () => {
    const lockedConnector = createOnePasswordConnector({
      cliRunner: async () => ({
        exitCode: 1,
        signal: null,
        stdout: "",
        stderr: "[ERROR] account is not signed in. Please run `op signin`.",
      }),
    });
    await expect(lockedConnector.listItems({ provider: "onepassword" })).rejects.toMatchObject({
      code: "VAULT_LOCKED",
    });

    const timeoutConnector = createOnePasswordConnector({
      cliRunner: async () => {
        throw new ExternalPasswordVaultError({
          code: "CLI_TIMEOUT",
          message: "External vault CLI command timed out after 500 ms.",
        });
      },
    });
    await expect(timeoutConnector.listItems({ provider: "onepassword" })).rejects.toMatchObject({
      code: "CLI_TIMEOUT",
    });

    const failingConnector = createOnePasswordConnector({
      cliRunner: async () => ({
        exitCode: 2,
        signal: null,
        stdout: "",
        stderr: "unexpected upstream daemon failure",
      }),
    });
    await expect(failingConnector.listItems({ provider: "onepassword" })).rejects.toMatchObject({
      code: "CLI_EXECUTION_FAILED",
    });
  });

  it("supports TOTP retrieval via --otp fallback strictly scoped with --vault", async () => {
    const calls: VaultCliRunRequest[] = [];
    const runner: VaultCliRunner = async (req) => {
      calls.push(req);
      if (req.args[0] === "vault") {
        return {
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify([{ id: "vault-shared", name: "Shared with Qooqi" }]),
          stderr: "",
        };
      }
      if (req.args.includes("--otp")) {
        return {
          exitCode: 0,
          signal: null,
          stdout: "654321\n",
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({
          id: "op-item-totp",
          vault: { id: "vault-shared", name: "Shared with Qooqi" },
          urls: [{ href: "https://github.com" }],
          fields: [
            { id: "otp", type: "OTP", value: "otpauth://totp/GitHub?secret=JBSWY3DPEHPK3PXP" },
          ],
        }),
        stderr: "",
      };
    };

    const connector = createOnePasswordConnector({ cliRunner: runner });
    const totp = await connector.getItemSecret({ provider: "onepassword" }, "op-item-totp", "totp");
    expect(totp.secret).toBe("654321");
    expect(calls[calls.length - 1]!.args).toEqual([
      "item",
      "get",
      "op-item-totp",
      "--vault",
      "Shared with Qooqi",
      "--otp",
    ]);
  });

  it("fails closed with VAULT_SCOPE_VIOLATION when vault metadata or detail.id is missing or empty", async () => {
    const missingVaultPayloads: ReadonlyArray<Record<string, unknown>> = [
      { id: "op-item-1", title: "No Vault Key", urls: [{ href: "https://github.com" }] },
      { id: "op-item-1", title: "Null Vault", vault: null, urls: [{ href: "https://github.com" }] },
      { id: "op-item-1", title: "Empty Vault", vault: {}, urls: [{ href: "https://github.com" }] },
      {
        id: "op-item-1",
        title: "Missing Vault Id",
        vault: { name: "Shared with Qooqi" },
        urls: [{ href: "https://github.com" }],
      },
      {
        id: "op-item-1",
        title: "Mismatched Vault Name",
        vault: { id: "vault-shared", name: "Personal" },
        urls: [{ href: "https://github.com" }],
      },
    ];

    for (const payload of missingVaultPayloads) {
      const listRunner: VaultCliRunner = async (req) => {
        if (req.args[0] === "vault") {
          return {
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify([{ id: "vault-shared", name: "Shared with Qooqi" }]),
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify([payload]),
          stderr: "",
        };
      };
      const connector = createOnePasswordConnector({ cliRunner: listRunner });
      await expect(connector.listItems({ provider: "onepassword" })).rejects.toMatchObject({
        code: "VAULT_SCOPE_VIOLATION",
      });
    }

    // getItemSecret must fail closed when detail.id is missing or vault is missing.
    const detailFailurePayloads: ReadonlyArray<Record<string, unknown>> = [
      {
        vault: { id: "vault-shared", name: "Shared with Qooqi" },
        urls: [{ href: "https://github.com" }],
        fields: [{ id: "password", purpose: "PASSWORD", value: "secret-12345678" }],
      },
      {
        id: "op-item-other",
        vault: { id: "vault-shared", name: "Shared with Qooqi" },
        urls: [{ href: "https://github.com" }],
        fields: [{ id: "password", purpose: "PASSWORD", value: "secret-12345678" }],
      },
      {
        id: "op-item-1",
        vault: {},
        urls: [{ href: "https://github.com" }],
        fields: [{ id: "password", purpose: "PASSWORD", value: "secret-12345678" }],
      },
    ];

    for (const detailPayload of detailFailurePayloads) {
      const getRunner: VaultCliRunner = async (req) => {
        if (req.args[0] === "vault") {
          return {
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify([{ id: "vault-shared", name: "Shared with Qooqi" }]),
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify(detailPayload),
          stderr: "",
        };
      };
      const connector = createOnePasswordConnector({ cliRunner: getRunner });
      await expect(
        connector.getItemSecret({ provider: "onepassword" }, "op-item-1", "password"),
      ).rejects.toMatchObject({ code: "VAULT_SCOPE_VIOLATION" });
    }
  });
});
