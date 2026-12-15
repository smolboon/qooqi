import { EXTERNAL_PASSWORD_VAULTS_BETA_FEATURE_KEY } from "@qooqi/contracts";
import {
  QOOQI_CANARY_BUNDLE_ID,
  QOOQI_CUA_BUNDLE_ID,
  QOOQI_DESKTOP_BUNDLE_ID_ENV,
  QOOQI_DEVELOPMENT_BUNDLE_ID,
  QOOQI_PRODUCTION_BUNDLE_ID,
  QOOQI_REMOTE_BUNDLE_ID,
} from "@qooqi/shared/desktopIdentity";
import { Cause, Effect, Exit } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearRegisteredSecrets,
  redactRegisteredSecrets,
} from "../secrets/runtimeSecretRedaction.ts";
import { isExternalPasswordVaultsBetaEnabled } from "./betaGate.ts";
import type { VaultCliRunRequest, VaultCliRunner } from "./cliProcessRunner.ts";
import { ExternalPasswordVaultError, MAX_LENGTH_EXCEEDED_ERROR_MESSAGE } from "./errors.ts";
import { makeExternalPasswordVaultServiceLayer } from "./Layers/ExternalPasswordVaultService.ts";
import { ExternalPasswordVaultService } from "./Services/ExternalPasswordVaultService.ts";

describe("ExternalPasswordVaultService Effect layer & end-to-end security", () => {
  beforeEach(() => {
    clearRegisteredSecrets();
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    clearRegisteredSecrets();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("exports EXTERNAL_PASSWORD_VAULTS_BETA_FEATURE_KEY and fails closed on Stable while enabling pre-release flavors", () => {
    expect(EXTERNAL_PASSWORD_VAULTS_BETA_FEATURE_KEY).toBe("externalPasswordVaults");

    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_PRODUCTION_BUNDLE_ID);
    expect(isExternalPasswordVaultsBetaEnabled()).toBe(false);

    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_REMOTE_BUNDLE_ID);
    expect(isExternalPasswordVaultsBetaEnabled()).toBe(true);

    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_CANARY_BUNDLE_ID);
    expect(isExternalPasswordVaultsBetaEnabled()).toBe(true);

    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_CUA_BUNDLE_ID);
    expect(isExternalPasswordVaultsBetaEnabled()).toBe(true);

    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_DEVELOPMENT_BUNDLE_ID);
    expect(isExternalPasswordVaultsBetaEnabled()).toBe(true);

    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, "");
    expect(isExternalPasswordVaultsBetaEnabled()).toBe(true);
  });

  it("refuses every service operation on Stable with FEATURE_DISABLED and zero CLI spawns", async () => {
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_PRODUCTION_BUNDLE_ID);
    const cliRunner = vi.fn<VaultCliRunner>();
    const applySecret = vi.fn();

    const layers = [
      makeExternalPasswordVaultServiceLayer({ cliRunner }),
      makeExternalPasswordVaultServiceLayer({ cliRunner, enabled: true }),
      makeExternalPasswordVaultServiceLayer({
        cliRunner,
        desktopFlavor: "production",
        enabled: true,
      }),
    ];

    for (const layer of layers) {
      await Effect.runPromise(
        Effect.gen(function* () {
          const service = yield* ExternalPasswordVaultService;
          expect(service.enabled).toBe(false);

          const operations: ReadonlyArray<Effect.Effect<unknown, ExternalPasswordVaultError>> = [
            service.verifyVaultAccess({ provider: "onepassword" }),
            service.listItems({ provider: "onepassword" }),
            service.listItemsForOrigin({ provider: "bitwarden" }, "https://github.com"),
            service.getItemSummary({ provider: "onepassword" }, "item-1"),
            service.blindAutofill({
              config: { provider: "onepassword" },
              request: {
                itemId: "item-1",
                targetOrigin: "https://github.com",
                fieldKind: "password",
              },
              applySecret,
            }),
          ];

          for (const op of operations) {
            const exit = yield* Effect.exit(op);
            expect(Exit.isFailure(exit)).toBe(true);
            if (Exit.isFailure(exit)) {
              const err = Cause.squash(exit.cause);
              expect(err).toBeInstanceOf(ExternalPasswordVaultError);
              expect((err as ExternalPasswordVaultError).code).toBe("FEATURE_DISABLED");
            }
          }
        }).pipe(Effect.provide(layer)),
      );
    }

    expect(cliRunner).not.toHaveBeenCalled();
    expect(applySecret).not.toHaveBeenCalled();
  });

  it("runs full 1Password and Bitwarden listItemsForOrigin and blindAutofill flows with origin guards and no-length-leak errors", async () => {
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_REMOTE_BUNDLE_ID);
    const cliCalls: VaultCliRunRequest[] = [];
    const opSecret = "OnePass-Secret-Value-33Chars-!!!!";
    const bwSecret = "Bitwarden-Secret-Value-35Chars-!!!!";

    const cliRunner: VaultCliRunner = async (req) => {
      cliCalls.push(req);
      if (req.command === "op") {
        if (req.args[0] === "vault") {
          return {
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify([{ id: "v-shared", name: "Shared with Qooqi" }]),
            stderr: "",
          };
        }
        if (req.args[1] === "list") {
          return {
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify([
              {
                id: "op-gh",
                title: "GitHub",
                vault: { id: "v-shared", name: "Shared with Qooqi" },
                additional_information: "octocat@github.com",
                urls: [{ href: "https://github.com/login" }],
              },
              {
                id: "op-uk",
                title: "Acme UK",
                vault: { id: "v-shared", name: "Shared with Qooqi" },
                additional_information: "admin@acme.co.uk",
                urls: [{ href: "https://portal.acme.co.uk" }],
              },
            ]),
            stderr: "",
          };
        }
        if (req.args[1] === "get") {
          return {
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({
              id: "op-gh",
              vault: { id: "v-shared", name: "Shared with Qooqi" },
              urls: [{ href: "https://github.com/login" }],
              fields: [{ id: "password", purpose: "PASSWORD", value: opSecret }],
            }),
            stderr: "",
          };
        }
      }

      if (req.command === "bw") {
        if (req.args[1] === "folders") {
          return {
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify([{ id: "bw-folder-shared", name: "Shared with Qooqi" }]),
            stderr: "",
          };
        }
        if (req.args[1] === "items") {
          return {
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify([
              {
                id: "bw-uk",
                type: 1,
                name: "Acme UK Bitwarden",
                folderId: "bw-folder-shared",
                login: {
                  username: "ops@acme.co.uk",
                  password: bwSecret,
                  uris: [{ uri: "https://app.acme.co.uk/signin" }],
                },
              },
            ]),
            stderr: "",
          };
        }
      }
      throw new Error(`Unexpected CLI call: ${req.command} ${req.args.join(" ")}`);
    };

    const layer = makeExternalPasswordVaultServiceLayer({ cliRunner });

    await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* ExternalPasswordVaultService;
        expect(service.enabled).toBe(true);

        // 1Password: listItemsForOrigin returns only matching domain (isolating .co.uk).
        const ghMatches = yield* service.listItemsForOrigin(
          { provider: "onepassword" },
          "https://gist.github.com",
        );
        expect(ghMatches.map((item) => item.itemId)).toEqual(["op-gh"]);

        const evilUkMatches = yield* service.listItemsForOrigin(
          { provider: "onepassword" },
          "https://evil.co.uk",
        );
        expect(evilUkMatches).toEqual([]);

        // 1Password: blindAutofill injects secret into callback and returns strictly redacted outcome.
        const injected: string[] = [];
        const outcome = yield* service.blindAutofill({
          config: { provider: "onepassword" },
          request: {
            itemId: "op-gh",
            targetOrigin: "https://github.com/login",
            fieldKind: "password",
            maxLength: 64,
          },
          applySecret: (secret) => {
            injected.push(secret);
          },
        });
        expect(injected).toEqual([opSecret]);
        expect(outcome).toEqual({
          filled: true,
          itemId: "op-gh",
          origin: "https://github.com",
        });
        expect(redactRegisteredSecrets(`log=${opSecret}`)).toBe("log=[redacted]");

        // Bitwarden: blindAutofill enforces no-length-leak maxLength refusal.
        const bwInjected: string[] = [];
        const tooLongExit = yield* Effect.exit(
          service.blindAutofill({
            config: { provider: "bitwarden" },
            request: {
              itemId: "bw-uk",
              targetOrigin: "https://login.acme.co.uk",
              fieldKind: "password",
              maxLength: 12,
            },
            applySecret: (secret) => {
              bwInjected.push(secret);
            },
          }),
        );
        expect(bwInjected).toEqual([]);
        expect(Exit.isFailure(tooLongExit)).toBe(true);
        if (Exit.isFailure(tooLongExit)) {
          const err = Cause.squash(tooLongExit.cause) as ExternalPasswordVaultError;
          expect(err.code).toBe("MAX_LENGTH_EXCEEDED");
          expect(err.message).toBe(MAX_LENGTH_EXCEEDED_ERROR_MESSAGE);
          expect(/\d/.test(err.message)).toBe(false);
          expect(err.message).not.toContain(String(bwSecret.length));
        }
        expect(redactRegisteredSecrets(`bw=${bwSecret}`)).toBe("bw=[redacted]");
      }).pipe(Effect.provide(layer)),
    );

    // Every op item command had `--vault Shared with Qooqi`, and every bw item command had `--folderid bw-folder-shared`.
    const opItemCalls = cliCalls.filter((call) => call.command === "op" && call.args[0] === "item");
    expect(opItemCalls.length).toBeGreaterThan(0);
    for (const call of opItemCalls) {
      const vaultFlagIndex = call.args.indexOf("--vault");
      expect(vaultFlagIndex).toBeGreaterThan(-1);
      expect(call.args[vaultFlagIndex + 1]).toBe("Shared with Qooqi");
    }

    const bwItemCalls = cliCalls.filter(
      (call) => call.command === "bw" && call.args[0] === "list" && call.args[1] === "items",
    );
    expect(bwItemCalls.length).toBeGreaterThan(0);
    for (const call of bwItemCalls) {
      const folderFlagIndex = call.args.indexOf("--folderid");
      expect(folderFlagIndex).toBeGreaterThan(-1);
      expect(call.args[folderFlagIndex + 1]).toBe("bw-folder-shared");
    }
  });
});
