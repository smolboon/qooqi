import { assert, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import {
  BlindAutofillFilledOutcome,
  BlindAutofillOutcome,
  BlindAutofillRequest,
  EXTERNAL_PASSWORD_VAULTS_BETA_FEATURE_KEY,
  EXTERNAL_VAULT_DEFAULT_NAME,
  EXTERNAL_VAULT_DEFAULT_TIMEOUT_MS,
  EXTERNAL_VAULT_MAX_LENGTH_EXCEEDED_MESSAGE,
  ExternalVaultConfig,
  ExternalVaultItemSummary,
  ExternalVaultProviderKind,
} from "./externalPasswordVaults";

const decode = <S extends Schema.Top>(
  schema: S,
  input: unknown,
): Effect.Effect<Schema.Schema.Type<S>, Schema.SchemaError, never> =>
  Schema.decodeUnknownEffect(schema as never)(input) as Effect.Effect<
    Schema.Schema.Type<S>,
    Schema.SchemaError,
    never
  >;

it.effect("exports the authoritative externalPasswordVaults beta key and default vault name", () =>
  Effect.sync(() => {
    assert.strictEqual(EXTERNAL_PASSWORD_VAULTS_BETA_FEATURE_KEY, "externalPasswordVaults");
    assert.strictEqual(EXTERNAL_VAULT_DEFAULT_NAME, "Shared with Qooqi");
    assert.strictEqual(
      EXTERNAL_VAULT_MAX_LENGTH_EXCEEDED_MESSAGE,
      "Credential exceeds target input maximum length.",
    );
    assert.isFalse(/\d/.test(EXTERNAL_VAULT_MAX_LENGTH_EXCEEDED_MESSAGE));
  }),
);

it.effect("decodes ExternalVaultProviderKind and ExternalVaultConfig defaults", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* decode(ExternalVaultProviderKind, "onepassword"), "onepassword");
    assert.strictEqual(yield* decode(ExternalVaultProviderKind, "bitwarden"), "bitwarden");

    const invalidProvider = yield* Effect.exit(decode(ExternalVaultProviderKind, "lastpass"));
    assert.strictEqual(invalidProvider._tag, "Failure");

    const config = yield* decode(ExternalVaultConfig, { provider: "onepassword" });
    assert.strictEqual(config.provider, "onepassword");
    assert.strictEqual(config.vaultName, "Shared with Qooqi");
    assert.strictEqual(config.originMatchMode, "same-registrable-domain");
    assert.strictEqual(config.allowLoopbackHttp, false);
    assert.strictEqual(config.timeoutMs, EXTERNAL_VAULT_DEFAULT_TIMEOUT_MS);

    const custom = yield* decode(ExternalVaultConfig, {
      provider: "bitwarden",
      vaultName: "Qooqi Staging Vault",
      originMatchMode: "exact",
      allowLoopbackHttp: true,
      timeoutMs: 5_000,
    });
    assert.strictEqual(custom.vaultName, "Qooqi Staging Vault");
    assert.strictEqual(custom.originMatchMode, "exact");
    assert.strictEqual(custom.allowLoopbackHttp, true);
    assert.strictEqual(custom.timeoutMs, 5_000);
  }),
);

it.effect("rejects empty, wildcard, flag-like, and control-char vault names", () =>
  Effect.gen(function* () {
    const forbiddenNames = [
      "",
      "   ",
      " Shared with Qooqi",
      "Shared with Qooqi ",
      "*",
      "**",
      "Shared*",
      "Shared?",
      "Shared[1]",
      "all",
      "ALL",
      "All Vaults",
      "all-vaults",
      "all_folders",
      "any",
      "--all-vaults",
      "-v",
      "Shared\nVault",
      "Shared\rVault",
      "Shared\tVault",
      "Shared\u0000Vault",
      "Shared\u001bVault",
      "Shared\u007fVault",
    ];

    for (const vaultName of forbiddenNames) {
      const result = yield* Effect.exit(
        decode(ExternalVaultConfig, { provider: "onepassword", vaultName }),
      );
      assert.strictEqual(
        result._tag,
        "Failure",
        `Expected vaultName ${JSON.stringify(vaultName)} to fail`,
      );
    }
  }),
);

it.effect("decodes metadata-only ExternalVaultItemSummary and strips secret fields", () =>
  Effect.gen(function* () {
    const rawWithSecrets = {
      itemId: "item-gh-1",
      title: "GitHub Work",
      usernameHint: "alice@example.com",
      origins: ["https://github.com"],
      provider: "onepassword",
      password: "super-secret-password",
      totp: "123456",
      notes: "private recovery codes",
      secret: "should-never-survive",
    };

    const summary = yield* decode(ExternalVaultItemSummary, rawWithSecrets);
    assert.deepStrictEqual(Object.keys(summary).toSorted(), [
      "itemId",
      "origins",
      "provider",
      "title",
      "usernameHint",
    ]);
    assert.strictEqual(summary.itemId, "item-gh-1");
    assert.strictEqual(summary.title, "GitHub Work");
    assert.strictEqual(summary.usernameHint, "alice@example.com");
    assert.deepStrictEqual(summary.origins, ["https://github.com"]);
    assert.strictEqual(summary.provider, "onepassword");
    assert.isFalse("password" in summary);
    assert.isFalse("totp" in summary);
    assert.isFalse("notes" in summary);
    assert.isFalse("secret" in summary);
  }),
);

it.effect("validates BlindAutofillRequest and BlindAutofillOutcome without secret fields", () =>
  Effect.gen(function* () {
    const request = yield* decode(BlindAutofillRequest, {
      itemId: "item-123",
      targetOrigin: "https://github.com",
      fieldKind: "password",
      maxLength: 64,
    });
    assert.strictEqual(request.itemId, "item-123");
    assert.strictEqual(request.targetOrigin, "https://github.com");
    assert.strictEqual(request.fieldKind, "password");
    assert.strictEqual(request.maxLength, 64);

    // Reject CLI flag injection in itemId and invalid maxLength values.
    for (const badRequest of [
      { itemId: "--vault=Personal", targetOrigin: "https://github.com", fieldKind: "password" },
      { itemId: "item 123", targetOrigin: "https://github.com", fieldKind: "password" },
      { itemId: "item*", targetOrigin: "https://github.com", fieldKind: "password" },
      { itemId: "item-1", targetOrigin: "https://github.com", fieldKind: "password", maxLength: 0 },
      {
        itemId: "item-1",
        targetOrigin: "https://github.com",
        fieldKind: "password",
        maxLength: -5,
      },
      { itemId: "item-1", targetOrigin: "https://github.com", fieldKind: "notes" },
      { itemId: "item-1", targetOrigin: "https://github.com\n", fieldKind: "password" },
    ]) {
      const result = yield* Effect.exit(decode(BlindAutofillRequest, badRequest));
      assert.strictEqual(result._tag, "Failure");
    }

    const filled = yield* decode(BlindAutofillFilledOutcome, {
      filled: true,
      itemId: "item-123",
      origin: "https://github.com",
      secret: "must-be-stripped",
      password: "must-be-stripped",
    });
    assert.deepStrictEqual(filled, {
      filled: true,
      itemId: "item-123",
      origin: "https://github.com",
    });
    assert.isFalse("secret" in filled);
    assert.isFalse("password" in filled);

    const refused = yield* decode(BlindAutofillOutcome, {
      filled: false,
      itemId: "item-123",
      origin: "https://github.com",
      code: "MAX_LENGTH_EXCEEDED",
      message: EXTERNAL_VAULT_MAX_LENGTH_EXCEEDED_MESSAGE,
    });
    assert.strictEqual(refused.filled, false);
    if (!refused.filled) {
      assert.strictEqual(refused.code, "MAX_LENGTH_EXCEEDED");
      assert.strictEqual(refused.message, EXTERNAL_VAULT_MAX_LENGTH_EXCEEDED_MESSAGE);
    }
  }),
);
