// FILE: onePasswordConnector.ts
// Purpose: Least-privilege 1Password (`op`) CLI connector scoped strictly to one dedicated vault
//          (default `"Shared with Qooqi"`), with argv-only spawning and runtime secret redaction.
// Layer: Server external password vaults connector

import {
  BlindAutofillFieldKind,
  EXTERNAL_VAULT_MAX_TITLE_LENGTH,
  EXTERNAL_VAULT_MAX_USERNAME_HINT_LENGTH,
  ExternalVaultConfig,
  ExternalVaultItemId,
  ExternalVaultItemSummary,
  type ExternalVaultConfigInput,
} from "@qooqi/contracts";
import { Schema } from "effect";

import { registerSecretValue } from "../secrets/runtimeSecretRedaction.ts";
import {
  buildVaultCliEnvironment,
  clampVaultCliTimeoutMs,
  defaultVaultCliRunner,
  formatRedactedStderrSnippet,
  type VaultCliRunner,
} from "./cliProcessRunner.ts";
import type {
  ExternalVaultConnector,
  ExternalVaultConnectorOptions,
  ResolvedExternalVaultScope,
  RetrievedVaultSecret,
} from "./connectorTypes.ts";
import { ExternalPasswordVaultError } from "./errors.ts";
import { normalizeItemOrigins } from "./originMatcher.ts";

interface OpVaultRecord {
  readonly id?: unknown;
  readonly name?: unknown;
}

interface OpUrlRecord {
  readonly href?: unknown;
  readonly primary?: unknown;
}

interface OpVaultRef {
  readonly id?: unknown;
  readonly name?: unknown;
}

interface OpItemSummaryRecord {
  readonly id?: unknown;
  readonly title?: unknown;
  readonly category?: unknown;
  readonly additional_information?: unknown;
  readonly urls?: unknown;
  readonly vault?: unknown;
}

interface OpItemFieldRecord {
  readonly id?: unknown;
  readonly label?: unknown;
  readonly type?: unknown;
  readonly purpose?: unknown;
  readonly value?: unknown;
  readonly totp?: unknown;
}

interface OpItemDetailRecord extends OpItemSummaryRecord {
  readonly fields?: unknown;
}

function stripControlCharsAndBound(value: string, maxLength: number): string {
  let cleaned = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      continue;
    }
    cleaned += value[index];
    if (cleaned.length >= maxLength) break;
  }
  return cleaned;
}

function decodeConfig(raw: ExternalVaultConfigInput): ExternalVaultConfig {
  let decoded: ExternalVaultConfig;
  try {
    decoded = Schema.decodeUnknownSync(ExternalVaultConfig)(raw);
  } catch (cause) {
    throw new ExternalPasswordVaultError({
      code: "INVALID_CONFIG",
      message: "Invalid 1Password external vault configuration.",
      cause,
    });
  }
  if (decoded.provider !== "onepassword") {
    throw new ExternalPasswordVaultError({
      code: "INVALID_CONFIG",
      message: `OnePasswordConnector requires provider "onepassword", received "${decoded.provider}".`,
    });
  }
  return decoded;
}

function decodeItemId(rawItemId: string): ExternalVaultItemId {
  try {
    return Schema.decodeUnknownSync(ExternalVaultItemId)(rawItemId);
  } catch (cause) {
    throw new ExternalPasswordVaultError({
      code: "INVALID_INPUT",
      message: "Invalid external vault item identifier.",
      cause,
    });
  }
}

function decodeFieldKind(rawFieldKind: string): BlindAutofillFieldKind {
  try {
    return Schema.decodeUnknownSync(BlindAutofillFieldKind)(rawFieldKind);
  } catch (cause) {
    throw new ExternalPasswordVaultError({
      code: "INVALID_INPUT",
      message: "Invalid blind autofill field kind.",
      cause,
    });
  }
}

function isSafeVaultIdentifier(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim()) return false;
  if (value.startsWith("-") || /\s/.test(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return false;
  }
  return true;
}

function classifyOpNonZeroExit(
  exitCode: number | null,
  signal: NodeJS.Signals | null,
  stderr: string,
): ExternalPasswordVaultError {
  const lowered = stderr.toLowerCase();
  const snippet = formatRedactedStderrSnippet(stderr);
  const suffix = snippet ? `: ${snippet}` : ".";

  if (
    lowered.includes("not signed in") ||
    lowered.includes("sign in") ||
    lowered.includes("session expired") ||
    lowered.includes("authorization") ||
    lowered.includes("account is locked") ||
    lowered.includes("biometric")
  ) {
    return new ExternalPasswordVaultError({
      code: "VAULT_LOCKED",
      message: `1Password CLI is locked or not signed in${suffix}`,
    });
  }

  if (lowered.includes("isn't a vault") || lowered.includes("vault not found")) {
    return new ExternalPasswordVaultError({
      code: "VAULT_NOT_FOUND",
      message: `Configured dedicated 1Password vault was not found${suffix}`,
    });
  }

  if (lowered.includes("isn't an item") || lowered.includes("item not found")) {
    return new ExternalPasswordVaultError({
      code: "ITEM_NOT_FOUND",
      message: `Requested item was not found in the configured 1Password vault${suffix}`,
    });
  }

  return new ExternalPasswordVaultError({
    code: "CLI_EXECUTION_FAILED",
    message: `1Password CLI exited unsuccessfully (code=${String(exitCode)}, signal=${String(signal)})${suffix}`,
  });
}

function extractUrls(rawUrls: unknown): string[] {
  if (!Array.isArray(rawUrls)) return [];
  const result: string[] = [];
  for (const entry of rawUrls as OpUrlRecord[]) {
    if (entry && typeof entry === "object" && typeof entry.href === "string") {
      result.push(entry.href);
    }
  }
  return result;
}

function assertItemMatchesVaultScope(vaultRef: unknown, scope: ResolvedExternalVaultScope): void {
  if (
    vaultRef === undefined ||
    vaultRef === null ||
    typeof vaultRef !== "object" ||
    Array.isArray(vaultRef)
  ) {
    throw new ExternalPasswordVaultError({
      code: "VAULT_SCOPE_VIOLATION",
      message: "Refused 1Password item missing dedicated vault ownership metadata.",
    });
  }
  const ref = vaultRef as OpVaultRef;
  if (typeof ref.id !== "string" || ref.id !== scope.vaultId) {
    throw new ExternalPasswordVaultError({
      code: "VAULT_SCOPE_VIOLATION",
      message: "Refused item outside the configured dedicated 1Password vault.",
    });
  }
  if (ref.name !== undefined && (typeof ref.name !== "string" || ref.name !== scope.vaultName)) {
    throw new ExternalPasswordVaultError({
      code: "VAULT_SCOPE_VIOLATION",
      message: "Refused item whose vault name does not match the configured dedicated vault.",
    });
  }
}

function parseJsonOrThrow<T>(stdout: string, context: string): T {
  try {
    return JSON.parse(stdout) as T;
  } catch {
    // Never include raw stdout in parse errors because secret-fetching commands emit credentials on stdout.
    throw new ExternalPasswordVaultError({
      code: "CLI_PARSE_ERROR",
      message: `1Password CLI returned malformed JSON for ${context}.`,
    });
  }
}

function extractOpSecretField(
  fields: readonly OpItemFieldRecord[],
  fieldKind: BlindAutofillFieldKind,
): { readonly secret: string | null; readonly needsOtpCommand: boolean } {
  if (fieldKind === "password") {
    const byPurpose = fields.find(
      (field) =>
        field &&
        typeof field === "object" &&
        field.purpose === "PASSWORD" &&
        typeof field.value === "string" &&
        field.value.length > 0,
    );
    if (byPurpose && typeof byPurpose.value === "string") {
      return { secret: byPurpose.value, needsOtpCommand: false };
    }
    const byId = fields.find(
      (field) =>
        field &&
        typeof field === "object" &&
        field.id === "password" &&
        typeof field.value === "string" &&
        field.value.length > 0,
    );
    if (byId && typeof byId.value === "string") {
      return { secret: byId.value, needsOtpCommand: false };
    }
    const concealed = fields.find(
      (field) =>
        field &&
        typeof field === "object" &&
        field.type === "CONCEALED" &&
        typeof field.value === "string" &&
        field.value.length > 0,
    );
    return {
      secret: concealed && typeof concealed.value === "string" ? concealed.value : null,
      needsOtpCommand: false,
    };
  }

  if (fieldKind === "username") {
    const byPurpose = fields.find(
      (field) =>
        field &&
        typeof field === "object" &&
        field.purpose === "USERNAME" &&
        typeof field.value === "string" &&
        field.value.length > 0,
    );
    if (byPurpose && typeof byPurpose.value === "string") {
      return { secret: byPurpose.value, needsOtpCommand: false };
    }
    const byId = fields.find(
      (field) =>
        field &&
        typeof field === "object" &&
        field.id === "username" &&
        typeof field.value === "string" &&
        field.value.length > 0,
    );
    return {
      secret: byId && typeof byId.value === "string" ? byId.value : null,
      needsOtpCommand: false,
    };
  }

  // TOTP field
  const otpField = fields.find(
    (field) => field && typeof field === "object" && field.type === "OTP",
  );
  if (otpField && typeof otpField.totp === "string" && otpField.totp.trim().length > 0) {
    return { secret: otpField.totp.trim(), needsOtpCommand: false };
  }
  if (otpField) {
    return { secret: null, needsOtpCommand: true };
  }
  return { secret: null, needsOtpCommand: false };
}

/**
 * Creates a least-privilege 1Password (`op`) connector.
 * Every list/get invocation strictly pins `--vault <vaultName>` and verifies the dedicated vault
 * exists unambiguously before reading any item metadata or secrets.
 */
export function createOnePasswordConnector(
  options: ExternalVaultConnectorOptions = {},
): ExternalVaultConnector {
  const cliRunner: VaultCliRunner = options.cliRunner ?? defaultVaultCliRunner;

  const runOp = async (
    config: ExternalVaultConfig,
    baseArgs: readonly string[],
    signal?: AbortSignal,
  ): Promise<string> => {
    const command = config.binaryPath ?? "op";
    const args =
      config.account !== undefined ? [...baseArgs, "--account", config.account] : [...baseArgs];
    const result = await cliRunner({
      command,
      args,
      env: buildVaultCliEnvironment(options.baseEnv),
      timeoutMs: clampVaultCliTimeoutMs(config.timeoutMs),
      platform: options.platform,
      signal,
    });
    if (result.exitCode !== 0) {
      throw classifyOpNonZeroExit(result.exitCode, result.signal, result.stderr);
    }
    return result.stdout;
  };

  const verifyVaultAccess = async (
    rawConfig: ExternalVaultConfigInput,
    signal?: AbortSignal,
  ): Promise<ResolvedExternalVaultScope> => {
    const config = decodeConfig(rawConfig);
    const stdout = await runOp(config, ["vault", "list", "--format", "json"], signal);
    const parsed = parseJsonOrThrow<unknown>(stdout, "vault list");
    if (!Array.isArray(parsed)) {
      throw new ExternalPasswordVaultError({
        code: "CLI_PARSE_ERROR",
        message: "1Password CLI returned a non-array payload for vault list.",
      });
    }

    const matches = (parsed as OpVaultRecord[]).filter(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        typeof entry.name === "string" &&
        entry.name === config.vaultName &&
        isSafeVaultIdentifier(entry.id),
    );

    if (matches.length === 0) {
      throw new ExternalPasswordVaultError({
        code: "VAULT_NOT_FOUND",
        message: `Dedicated 1Password vault "${config.vaultName}" was not found; refusing to fall back to personal or all vaults.`,
      });
    }

    if (matches.length > 1) {
      throw new ExternalPasswordVaultError({
        code: "VAULT_AMBIGUOUS",
        message: `Multiple 1Password vaults match "${config.vaultName}"; disambiguate the dedicated vault before continuing.`,
      });
    }

    return {
      provider: "onepassword",
      vaultName: config.vaultName,
      vaultId: matches[0]!.id as string,
    };
  };

  const listItems = async (
    rawConfig: ExternalVaultConfigInput,
    signal?: AbortSignal,
  ): Promise<readonly ExternalVaultItemSummary[]> => {
    const config = decodeConfig(rawConfig);
    const scope = await verifyVaultAccess(config, signal);
    const stdout = await runOp(
      config,
      ["item", "list", "--vault", config.vaultName, "--categories", "Login", "--format", "json"],
      signal,
    );
    const parsed = parseJsonOrThrow<unknown>(stdout, "item list");
    if (!Array.isArray(parsed)) {
      throw new ExternalPasswordVaultError({
        code: "CLI_PARSE_ERROR",
        message: "1Password CLI returned a non-array payload for item list.",
      });
    }

    const summaries: ExternalVaultItemSummary[] = [];
    for (const rawItem of parsed as OpItemSummaryRecord[]) {
      if (!rawItem || typeof rawItem !== "object") continue;
      assertItemMatchesVaultScope(rawItem.vault, scope);

      let itemId: ExternalVaultItemId;
      try {
        itemId = Schema.decodeUnknownSync(ExternalVaultItemId)(rawItem.id);
      } catch {
        continue;
      }

      const title =
        typeof rawItem.title === "string"
          ? stripControlCharsAndBound(rawItem.title, EXTERNAL_VAULT_MAX_TITLE_LENGTH)
          : "";
      const rawUsername =
        typeof rawItem.additional_information === "string"
          ? stripControlCharsAndBound(
              rawItem.additional_information.trim(),
              EXTERNAL_VAULT_MAX_USERNAME_HINT_LENGTH,
            )
          : "";
      const origins = normalizeItemOrigins(extractUrls(rawItem.urls), {
        allowLoopbackHttp: config.allowLoopbackHttp,
      });

      const summary = Schema.decodeUnknownSync(ExternalVaultItemSummary)({
        itemId,
        title,
        usernameHint: rawUsername.length > 0 ? rawUsername : null,
        origins: [...origins],
        provider: "onepassword",
      });
      summaries.push(summary);
    }

    return summaries;
  };

  const getItemSummary = async (
    rawConfig: ExternalVaultConfigInput,
    rawItemId: string,
    signal?: AbortSignal,
  ): Promise<ExternalVaultItemSummary | null> => {
    const itemId = decodeItemId(rawItemId);
    const items = await listItems(rawConfig, signal);
    return items.find((item) => item.itemId === itemId) ?? null;
  };

  const getItemSecret = async (
    rawConfig: ExternalVaultConfigInput,
    rawItemId: string,
    rawFieldKind: BlindAutofillFieldKind,
    signal?: AbortSignal,
  ): Promise<RetrievedVaultSecret> => {
    const config = decodeConfig(rawConfig);
    const itemId = decodeItemId(rawItemId);
    const fieldKind = decodeFieldKind(rawFieldKind);
    const scope = await verifyVaultAccess(config, signal);

    const stdout = await runOp(
      config,
      ["item", "get", itemId, "--vault", config.vaultName, "--format", "json"],
      signal,
    );
    const parsed = parseJsonOrThrow<unknown>(stdout, "item get");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ExternalPasswordVaultError({
        code: "CLI_PARSE_ERROR",
        message: "1Password CLI returned an invalid item payload.",
      });
    }

    const detail = parsed as OpItemDetailRecord;
    assertItemMatchesVaultScope(detail.vault, scope);
    if (typeof detail.id !== "string" || detail.id !== itemId) {
      throw new ExternalPasswordVaultError({
        code: "VAULT_SCOPE_VIOLATION",
        message: "1Password CLI returned a missing or mismatched item identifier.",
      });
    }

    const fields = Array.isArray(detail.fields) ? (detail.fields as OpItemFieldRecord[]) : [];
    const extracted = extractOpSecretField(fields, fieldKind);
    let secret = extracted.secret;

    if (secret === null && fieldKind === "totp" && extracted.needsOtpCommand) {
      const otpStdout = await runOp(
        config,
        ["item", "get", itemId, "--vault", config.vaultName, "--otp"],
        signal,
      );
      const otpValue = otpStdout.trim();
      if (otpValue.length > 0) {
        secret = otpValue;
      }
    }

    if (secret === null || secret.length === 0) {
      throw new ExternalPasswordVaultError({
        code: "FIELD_NOT_FOUND",
        message: `Requested "${fieldKind}" field was not present on the vault item.`,
      });
    }

    // Immediately register the transient secret so it can never leak into process/diagnostic logs.
    registerSecretValue(secret);

    const origins = normalizeItemOrigins(extractUrls(detail.urls), {
      allowLoopbackHttp: config.allowLoopbackHttp,
    });

    return {
      itemId,
      fieldKind,
      secret,
      origins,
    };
  };

  return {
    provider: "onepassword",
    verifyVaultAccess,
    listItems,
    getItemSummary,
    getItemSecret,
  };
}
