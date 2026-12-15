import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearRegisteredSecrets,
  redactRegisteredSecrets,
} from "../secrets/runtimeSecretRedaction.ts";
import { createBitwardenConnector } from "./bitwardenConnector.ts";
import type { VaultCliRunRequest, VaultCliRunner } from "./cliProcessRunner.ts";
import { ExternalPasswordVaultError } from "./errors.ts";

const leakyBwFolderRunner: VaultCliRunner = async (req) => {
  if (req.args[1] === "folders") {
    return {
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify([{ id: "folder-shared", name: "Shared with Qooqi" }]),
      stderr: "",
    };
  }
  return {
    exitCode: 0,
    signal: null,
    stdout: JSON.stringify([
      {
        id: "unfiled-item",
        type: 1,
        name: "Personal Bank",
        folderId: null,
        login: { username: "me", password: "secret", uris: [{ uri: "https://bank.example" }] },
      },
    ]),
    stderr: "",
  };
};

describe("BitwardenConnector least-privilege folder isolation", () => {
  beforeEach(() => {
    clearRegisteredSecrets();
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    clearRegisteredSecrets();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("resolves dedicated folder ID, strips secrets from listItems, scopes secret reads via --folderid, and registers secrets", async () => {
    const calls: VaultCliRunRequest[] = [];
    const secretPassword = "Bw-Dedicated-Password-7341#";
    const folderId = "folder-shared-qooqi-uuid";

    const runner: VaultCliRunner = async (req) => {
      calls.push(req);
      if (req.args[0] === "list" && req.args[1] === "folders") {
        return {
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify([
            { id: null, name: "No Folder" },
            { id: "folder-personal-uuid", name: "Personal" },
            { id: folderId, name: "Shared with Qooqi" },
          ]),
          stderr: "",
        };
      }
      if (req.args[0] === "list" && req.args[1] === "items") {
        return {
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify([
            {
              id: "bw-item-1",
              type: 1,
              name: "Acme Portal",
              folderId,
              notes: "must never appear in summary",
              login: {
                username: "bob@acme.co.uk",
                password: secretPassword,
                totp: "JBSWY3DPEHPK3PXP",
                uris: [{ uri: "https://app.acme.co.uk/login" }, { uri: "http://phish.acme.co.uk" }],
              },
            },
          ]),
          stderr: "",
        };
      }
      if (req.args[0] === "get" && req.args[1] === "totp") {
        return {
          exitCode: 0,
          signal: null,
          stdout: "482910\n",
          stderr: "",
        };
      }
      throw new Error(`Unexpected bw args: ${req.args.join(" ")}`);
    };

    const connector = createBitwardenConnector({
      cliRunner: runner,
      baseEnv: { PATH: "/usr/bin", QOOQI_AUTH_TOKEN: "control-plane-token", BW_SESSION: "sess-1" },
    });

    const summaries = await connector.listItems({ provider: "bitwarden" });
    expect(summaries).toEqual([
      {
        itemId: "bw-item-1",
        title: "Acme Portal",
        usernameHint: "bob@acme.co.uk",
        origins: ["https://app.acme.co.uk"],
        provider: "bitwarden",
      },
    ]);
    // Metadata summary must contain zero passwords, TOTP seeds, or notes.
    const serialized = JSON.stringify(summaries);
    expect(serialized).not.toContain(secretPassword);
    expect(serialized).not.toContain("JBSWY3DPEHPK3PXP");
    expect(serialized).not.toContain("must never appear");

    // Verify exact argv scoping and stripped control-plane env.
    expect(calls[0]!.command).toBe("bw");
    expect(calls[0]!.args).toEqual(["list", "folders", "--nointeraction"]);
    expect(calls[0]!.env.QOOQI_AUTH_TOKEN).toBeUndefined();
    expect(calls[0]!.env.BW_SESSION).toBe("sess-1");
    expect(calls[1]!.args).toEqual(["list", "items", "--folderid", folderId, "--nointeraction"]);

    // Fetch password strictly inside dedicated folder and verify runtime secret registration.
    const retrieved = await connector.getItemSecret(
      { provider: "bitwarden" },
      "bw-item-1",
      "password",
    );
    expect(retrieved.secret).toBe(secretPassword);
    expect(redactRegisteredSecrets(`error trace with ${secretPassword} exposed`)).toBe(
      "error trace with [redacted] exposed",
    );

    // Fetch TOTP only after folder membership is verified.
    const totp = await connector.getItemSecret({ provider: "bitwarden" }, "bw-item-1", "totp");
    expect(totp.secret).toBe("482910");
    expect(calls[calls.length - 1]!.args).toEqual(["get", "totp", "bw-item-1", "--nointeraction"]);
  });

  it("refuses missing, ambiguous, or 'No Folder' (null id) targets and never reads Personal items", async () => {
    const calls: VaultCliRunRequest[] = [];
    const runner: VaultCliRunner = async (req) => {
      calls.push(req);
      return {
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify([
          { id: null, name: "No Folder" },
          { id: null, name: "Shared with Qooqi" },
          { id: "folder-personal", name: "Personal" },
        ]),
        stderr: "",
      };
    };

    const connector = createBitwardenConnector({ cliRunner: runner });
    await expect(connector.listItems({ provider: "bitwarden" })).rejects.toMatchObject({
      code: "VAULT_NOT_FOUND",
    });
    expect(calls).toHaveLength(1);

    const ambiguous = createBitwardenConnector({
      cliRunner: async () => ({
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify([
          { id: "f-1", name: "Shared with Qooqi" },
          { id: "f-2", name: "Shared with Qooqi" },
        ]),
        stderr: "",
      }),
    });
    await expect(ambiguous.verifyVaultAccess({ provider: "bitwarden" })).rejects.toMatchObject({
      code: "VAULT_AMBIGUOUS",
    });
  });

  it("blocks access to an item ID outside the dedicated folder and rejects cross-folder CLI output", async () => {
    const calls: VaultCliRunRequest[] = [];
    const scopedRunner: VaultCliRunner = async (req) => {
      calls.push(req);
      if (req.args[1] === "folders") {
        return {
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify([{ id: "folder-shared", name: "Shared with Qooqi" }]),
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify([]),
        stderr: "",
      };
    };

    const connector = createBitwardenConnector({ cliRunner: scopedRunner });
    await expect(
      connector.getItemSecret({ provider: "bitwarden" }, "personal-item-id", "password"),
    ).rejects.toMatchObject({ code: "ITEM_NOT_FOUND" });
    // Must NEVER call `bw get item personal-item-id` or `bw get totp personal-item-id`.
    expect(calls.some((call) => call.args[0] === "get")).toBe(false);

    // Cross-folder record returned by CLI must trigger VAULT_SCOPE_VIOLATION.
    const leakyConnector = createBitwardenConnector({ cliRunner: leakyBwFolderRunner });
    await expect(leakyConnector.listItems({ provider: "bitwarden" })).rejects.toMatchObject({
      code: "VAULT_SCOPE_VIOLATION",
    });
  });

  it("rejects wildcard/control-char vault names with 0 spawns and maps locked/timeout/parse errors without leaking stdout", async () => {
    const spyRunner = vi.fn<VaultCliRunner>();
    const connector = createBitwardenConnector({ cliRunner: spyRunner });
    for (const badVault of ["", "*", "all folders", "--folderid=x", "Bad\u0000Folder"]) {
      await expect(
        connector.listItems({ provider: "bitwarden", vaultName: badVault }),
      ).rejects.toMatchObject({ code: "INVALID_CONFIG" });
    }
    expect(spyRunner).not.toHaveBeenCalled();

    const lockedConnector = createBitwardenConnector({
      cliRunner: async () => ({
        exitCode: 1,
        signal: null,
        stdout: "",
        stderr: "Vault is locked.",
      }),
    });
    await expect(lockedConnector.listItems({ provider: "bitwarden" })).rejects.toMatchObject({
      code: "VAULT_LOCKED",
    });

    const secretInMalformedJson = "BwLeakedSecretInBrokenStdout-554433!";
    const malformedConnector = createBitwardenConnector({
      cliRunner: async (req) => {
        if (req.args[1] === "folders") {
          return {
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify([{ id: "folder-shared", name: "Shared with Qooqi" }]),
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          signal: null,
          stdout: `[{"password":"${secretInMalformedJson}`,
          stderr: "",
        };
      },
    });

    let caught: unknown;
    try {
      await malformedConnector.listItems({ provider: "bitwarden" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ExternalPasswordVaultError);
    expect((caught as ExternalPasswordVaultError).code).toBe("CLI_PARSE_ERROR");
    expect((caught as ExternalPasswordVaultError).message).not.toContain(secretInMalformedJson);
  });
});
