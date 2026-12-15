// FILE: externalPasswordVaults.ts
// Purpose: Cross-process Effect schemas for least-privilege external password manager vault
//          connectors (1Password & Bitwarden), metadata-only item summaries, and blind autofill.
// Layer: Shared contracts (pure schemas and constants only; zero runtime orchestration)

import { Schema } from "effect";

import { PositiveInt } from "./baseSchemas";

/** Beta feature key aligned with `BETA_ONLY_FEATURES` in `@qooqi/shared/betaFeatures`. */
export const EXTERNAL_PASSWORD_VAULTS_BETA_FEATURE_KEY = "externalPasswordVaults" as const;

/** Default dedicated vault / folder name scoped strictly to Qooqi-shared items. */
export const EXTERNAL_VAULT_DEFAULT_NAME = "Shared with Qooqi" as const;

export const EXTERNAL_VAULT_MAX_NAME_LENGTH = 128 as const;
export const EXTERNAL_VAULT_MAX_ITEM_ID_LENGTH = 256 as const;
export const EXTERNAL_VAULT_MAX_ACCOUNT_ID_LENGTH = 128 as const;
export const EXTERNAL_VAULT_MAX_BINARY_PATH_LENGTH = 1_024 as const;
export const EXTERNAL_VAULT_MAX_TITLE_LENGTH = 256 as const;
export const EXTERNAL_VAULT_MAX_USERNAME_HINT_LENGTH = 256 as const;
export const EXTERNAL_VAULT_MAX_ORIGIN_LENGTH = 2_048 as const;
export const EXTERNAL_VAULT_MAX_ORIGINS_PER_ITEM = 64 as const;
export const EXTERNAL_VAULT_DEFAULT_TIMEOUT_MS = 10_000 as const;
export const EXTERNAL_VAULT_MIN_TIMEOUT_MS = 100 as const;
export const EXTERNAL_VAULT_MAX_TIMEOUT_MS = 60_000 as const;
export const EXTERNAL_VAULT_MAX_CREDENTIAL_LENGTH_LIMIT = 65_536 as const;

/**
 * Fixed generic refusal message when a credential exceeds an input's `maxLength`.
 * Intentionally omits all digits and character counts to prevent length-oracle leaks.
 */
export const EXTERNAL_VAULT_MAX_LENGTH_EXCEEDED_MESSAGE =
  "Credential exceeds target input maximum length." as const;

const FORBIDDEN_VAULT_WILDCARD_NAMES = new Set([
  "*",
  "**",
  "all",
  "all vaults",
  "all-vaults",
  "all_vaults",
  "all folders",
  "all-folders",
  "all_folders",
  "any",
]);

function hasNoControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      return false;
    }
  }
  return true;
}

function isValidDedicatedVaultName(value: string): boolean {
  if (!hasNoControlChars(value)) return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed !== value) return false;
  if (value.startsWith("-")) return false;
  if (/[*?[\]{}]/.test(value)) return false;
  if (FORBIDDEN_VAULT_WILDCARD_NAMES.has(value.toLowerCase())) return false;
  return true;
}

function isValidVaultItemId(value: string): boolean {
  if (!hasNoControlChars(value)) return false;
  if (value.length === 0 || value !== value.trim()) return false;
  if (value.startsWith("-")) return false;
  if (/[\s*?[\]{}]/.test(value)) return false;
  return true;
}

function isValidVaultAccountId(value: string): boolean {
  if (!hasNoControlChars(value)) return false;
  if (value.length === 0 || value !== value.trim()) return false;
  if (value.startsWith("-")) return false;
  if (/\s/.test(value)) return false;
  return true;
}

function isValidBinaryPath(value: string): boolean {
  if (!hasNoControlChars(value)) return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed !== value) return false;
  if (value.startsWith("-")) return false;
  return true;
}

export const EXTERNAL_VAULT_PROVIDER_KINDS = ["onepassword", "bitwarden"] as const;
export const ExternalVaultProviderKind = Schema.Literals(EXTERNAL_VAULT_PROVIDER_KINDS);
export type ExternalVaultProviderKind = typeof ExternalVaultProviderKind.Type;

export const EXTERNAL_VAULT_ORIGIN_MATCH_MODES = ["exact", "same-registrable-domain"] as const;
export const ExternalVaultOriginMatchMode = Schema.Literals(EXTERNAL_VAULT_ORIGIN_MATCH_MODES);
export type ExternalVaultOriginMatchMode = typeof ExternalVaultOriginMatchMode.Type;

export const ExternalVaultName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(EXTERNAL_VAULT_MAX_NAME_LENGTH),
  Schema.makeFilter(isValidDedicatedVaultName, {
    title: "ValidDedicatedExternalVaultName",
    description:
      "Vault name must be an explicit non-empty name without control characters, wildcards, or leading hyphens.",
  }),
);
export type ExternalVaultName = typeof ExternalVaultName.Type;

export const ExternalVaultItemId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(EXTERNAL_VAULT_MAX_ITEM_ID_LENGTH),
  Schema.makeFilter(isValidVaultItemId, {
    title: "ValidExternalVaultItemId",
    description:
      "Item ID must be a non-empty identifier without control characters, whitespace, wildcards, or leading hyphens.",
  }),
).pipe(Schema.brand("ExternalVaultItemId"));
export type ExternalVaultItemId = typeof ExternalVaultItemId.Type;

export const ExternalVaultAccountId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(EXTERNAL_VAULT_MAX_ACCOUNT_ID_LENGTH),
  Schema.makeFilter(isValidVaultAccountId, {
    title: "ValidExternalVaultAccountId",
    description:
      "Account identifier must be non-empty without control characters, whitespace, or leading hyphens.",
  }),
);
export type ExternalVaultAccountId = typeof ExternalVaultAccountId.Type;

export const ExternalVaultBinaryPath = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(EXTERNAL_VAULT_MAX_BINARY_PATH_LENGTH),
  Schema.makeFilter(isValidBinaryPath, {
    title: "ValidExternalVaultBinaryPath",
    description: "Binary path must be non-empty without control characters or leading hyphens.",
  }),
);
export type ExternalVaultBinaryPath = typeof ExternalVaultBinaryPath.Type;

export const ExternalVaultTimeoutMs = PositiveInt.check(
  Schema.isGreaterThanOrEqualTo(EXTERNAL_VAULT_MIN_TIMEOUT_MS),
  Schema.isLessThanOrEqualTo(EXTERNAL_VAULT_MAX_TIMEOUT_MS),
);
export type ExternalVaultTimeoutMs = typeof ExternalVaultTimeoutMs.Type;

/**
 * Least-privilege configuration for an external password manager connector.
 * Always pins a single explicit dedicated vault/folder (defaulting to `"Shared with Qooqi"`).
 */
export const ExternalVaultConfig = Schema.Struct({
  provider: ExternalVaultProviderKind,
  vaultName: ExternalVaultName.pipe(Schema.withDecodingDefault(() => EXTERNAL_VAULT_DEFAULT_NAME)),
  account: Schema.optional(ExternalVaultAccountId),
  binaryPath: Schema.optional(ExternalVaultBinaryPath),
  originMatchMode: ExternalVaultOriginMatchMode.pipe(
    Schema.withDecodingDefault(() => "same-registrable-domain" as const),
  ),
  allowLoopbackHttp: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  timeoutMs: ExternalVaultTimeoutMs.pipe(
    Schema.withDecodingDefault(() => EXTERNAL_VAULT_DEFAULT_TIMEOUT_MS),
  ),
});
export type ExternalVaultConfig = typeof ExternalVaultConfig.Type;
export type ExternalVaultConfigInput = typeof ExternalVaultConfig.Encoded;

const SafeOriginString = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(EXTERNAL_VAULT_MAX_ORIGIN_LENGTH),
  Schema.makeFilter(hasNoControlChars, {
    title: "SafeExternalVaultOriginString",
    description: "Origin string must not contain control characters.",
  }),
);

/**
 * Strictly metadata-only summary of an item inside the dedicated external vault.
 * Contains ZERO password, TOTP, secret, or note fields.
 */
export const ExternalVaultItemSummary = Schema.Struct({
  itemId: ExternalVaultItemId,
  title: Schema.String.check(
    Schema.isMaxLength(EXTERNAL_VAULT_MAX_TITLE_LENGTH),
    Schema.makeFilter(hasNoControlChars, {
      title: "SafeExternalVaultItemTitle",
      description: "Item title must not contain control characters.",
    }),
  ),
  usernameHint: Schema.NullOr(
    Schema.String.check(
      Schema.isMaxLength(EXTERNAL_VAULT_MAX_USERNAME_HINT_LENGTH),
      Schema.makeFilter(hasNoControlChars, {
        title: "SafeExternalVaultUsernameHint",
        description: "Username hint must not contain control characters.",
      }),
    ),
  ),
  origins: Schema.Array(SafeOriginString).check(
    Schema.isMaxLength(EXTERNAL_VAULT_MAX_ORIGINS_PER_ITEM),
  ),
  provider: ExternalVaultProviderKind,
});
export type ExternalVaultItemSummary = typeof ExternalVaultItemSummary.Type;

export const BLIND_AUTOFILL_FIELD_KINDS = ["password", "username", "totp"] as const;
export const BlindAutofillFieldKind = Schema.Literals(BLIND_AUTOFILL_FIELD_KINDS);
export type BlindAutofillFieldKind = typeof BlindAutofillFieldKind.Type;

export const BlindAutofillRequest = Schema.Struct({
  itemId: ExternalVaultItemId,
  targetOrigin: SafeOriginString,
  fieldKind: BlindAutofillFieldKind,
  maxLength: Schema.optional(
    PositiveInt.check(Schema.isLessThanOrEqualTo(EXTERNAL_VAULT_MAX_CREDENTIAL_LENGTH_LIMIT)),
  ),
  originMatchMode: Schema.optional(ExternalVaultOriginMatchMode),
  allowLoopbackHttp: Schema.optional(Schema.Boolean),
});
export type BlindAutofillRequest = typeof BlindAutofillRequest.Type;
export type BlindAutofillRequestInput = typeof BlindAutofillRequest.Encoded;

export const EXTERNAL_VAULT_ERROR_CODES = [
  "FEATURE_DISABLED",
  "INVALID_CONFIG",
  "INVALID_INPUT",
  "VAULT_NOT_FOUND",
  "VAULT_AMBIGUOUS",
  "VAULT_SCOPE_VIOLATION",
  "VAULT_LOCKED",
  "ITEM_NOT_FOUND",
  "FIELD_NOT_FOUND",
  "INVALID_ORIGIN",
  "ORIGIN_MISMATCH",
  "MAX_LENGTH_EXCEEDED",
  "AUTOFILL_FAILED",
  "CLI_NOT_FOUND",
  "CLI_TIMEOUT",
  "CLI_OUTPUT_TOO_LARGE",
  "CLI_EXECUTION_FAILED",
  "CLI_PARSE_ERROR",
] as const;
export const ExternalVaultErrorCode = Schema.Literals(EXTERNAL_VAULT_ERROR_CODES);
export type ExternalVaultErrorCode = typeof ExternalVaultErrorCode.Type;

/**
 * Redacted success outcome for a blind autofill execution.
 * Strictly returns status + item/origin metadata and NEVER returns the secret value.
 */
export const BlindAutofillFilledOutcome = Schema.Struct({
  filled: Schema.Literal(true),
  itemId: ExternalVaultItemId,
  origin: SafeOriginString,
});
export type BlindAutofillFilledOutcome = typeof BlindAutofillFilledOutcome.Type;

/**
 * Redacted refusal outcome for a blind autofill execution.
 */
export const BlindAutofillRefusedOutcome = Schema.Struct({
  filled: Schema.Literal(false),
  itemId: ExternalVaultItemId,
  origin: SafeOriginString,
  code: ExternalVaultErrorCode,
  message: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(512),
    Schema.makeFilter(hasNoControlChars, {
      title: "SafeExternalVaultRefusalMessage",
      description: "Refusal message must not contain control characters.",
    }),
  ),
});
export type BlindAutofillRefusedOutcome = typeof BlindAutofillRefusedOutcome.Type;

export const BlindAutofillOutcome = Schema.Union([
  BlindAutofillFilledOutcome,
  BlindAutofillRefusedOutcome,
]);
export type BlindAutofillOutcome = typeof BlindAutofillOutcome.Type;
