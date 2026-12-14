// FILE: bitwardenConnector.ts
// Purpose: Least-privilege Bitwarden (`bw`) CLI connector scoped strictly to one resolved
//          dedicated folder ID (default `"Shared with Qooqi"`), with argv-only spawning and
//          runtime secret redaction.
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

interface BwFolderRecord {
  readonly id?: unknown;
  readonly name?: unknown;
}

interface BwUriRecord {
  readonly uri?: unknown;
}

interface BwLoginRecord {
  readonly username?: unknown;
  readonly password?: unknown;
  readonly totp?: unknown;
  readonly uris?: unknown;
}

interface BwItemRecord {
  readonly id?: unknown;
  readonly type?: unknown;
  readonly name?: unknown;
  readonly folderId?: unknown;
  readonly login?: unknown;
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
      message: "Invalid Bitwarden external vault configuration.",
      cause,
    });
  }
  if (decoded.provider !== "bitwarden") {
    throw new ExternalPasswordVaultError({
      code: "INVALID_CONFIG",
      message: `BitwardenConnector requires provider "bitwarden", received "${decoded.provider}".`,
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

function isSafeFolderId(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim()) return false;
  if (value.startsWith("-") || /\s/.test(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return false;
  }
  return true;
}

function classifyBwNonZeroExit(
  exitCode: number | null,
  signal: NodeJS.Signals | null,
  stderr: string,
): ExternalPasswordVaultError {
  const lowered = stderr.toLowerCase();
  const snippet = formatRedactedStderrSnippet(stderr);
  const suffix = snippet ? `: ${snippet}` : ".";

  if (
    lowered.includes("vault is locked") ||
    lowered.includes("not logged in") ||
    lowered.includes("unlock") ||
    lowered.includes("session key")
  ) {
    return new ExternalPasswordVaultError({
      code: "VAULT_LOCKED",
      message: `Bitwarden CLI vault is locked or unauthenticated${suffix}`,
    });
  }

  if (lowered.includes("not found")) {
    return new ExternalPasswordVaultError({
      code: "ITEM_NOT_FOUND",
      message: `Requested Bitwarden item was not found in the dedicated folder${suffix}`,
    });
  }

  return new ExternalPasswordVaultError({
    code: "CLI_EXECUTION_FAILED",
    message: `Bitwarden CLI exited unsuccessfully (code=${String(exitCode)}, signal=${String(signal)})${suffix}`,
  });
}

function parseJsonOrThrow<T>(stdout: string, context: string): T {
  try {
    return JSON.parse(stdout) as T;
  } catch {
    // Never include raw stdout in errors because `bw list items` can contain credential JSON.
    throw new ExternalPasswordVaultError({
      code: "CLI_PARSE_ERROR",
      message: `Bitwarden CLI returned malformed JSON for ${context}.`,
    });
  }
}

function extractUris(login: BwLoginRecord | null): string[] {
  if (!login || !Array.isArray(login.uris)) return [];
  const result: string[] = [];
  for (const entry of login.uris as BwUriRecord[]) {
    if (entry && typeof entry === "object" && typeof entry.uri === "string") {
      result.push(entry.uri);
    }
  }
  return result;
}

function getLoginRecord(item: BwItemRecord): BwLoginRecord | null {
  if (!item.login || typeof item.login !== "object" || Array.isArray(item.login)) {
    return null;
  }
  return item.login as BwLoginRecord;
}

/**
 * Creates a least-privilege Bitwarden (`bw`) connector.
 * Always resolves a unique dedicated folder ID first (refusing missing, ambiguous, or null
 * "No Folder" entries), scopes every item read strictly via `--folderid <folderId>`, and
 * asserts `item.folderId === folderId` on every returned record.
 */
export function createBitwardenConnector(
  options: ExternalVaultConnectorOptions = {},
): ExternalVaultConnector {
  const cliRunner: VaultCliRunner = options.cliRunner ?? defaultVaultCliRunner;

  const runBw = async (
    config: ExternalVaultConfig,
    args: readonly string[],
    signal?: AbortSignal,
  ): Promise<string> => {
    const command = config.binaryPath ?? "bw";
    const result = await cliRunner({
      command,
      args,
      env: buildVaultCliEnvironment(options.baseEnv),
      timeoutMs: clampVaultCliTimeoutMs(config.timeoutMs),
      platform: options.platform,
      signal,
    });
    if (result.exitCode !== 0) {
      throw classifyBwNonZeroExit(result.exitCode, result.signal, result.stderr);
    }
    return result.stdout;
  };

  const verifyVaultAccess = async (
    rawConfig: ExternalVaultConfigInput,
    signal?: AbortSignal,
  ): Promise<ResolvedExternalVaultScope> => {
    const config = decodeConfig(rawConfig);
    const stdout = await runBw(config, ["list", "folders", "--nointeraction"], signal);
    const parsed = parseJsonOrThrow<unknown>(stdout, "folder list");
    if (!Array.isArray(parsed)) {
      throw new ExternalPasswordVaultError({
        code: "CLI_PARSE_ERROR",
        message: "Bitwarden CLI returned a non-array payload for folder list.",
      });
    }

    // Explicitly excludes synthetic `{ id: null, name: "No Folder" }` entries.
    const matches = (parsed as BwFolderRecord[]).filter(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        typeof entry.name === "string" &&
        entry.name === config.vaultName &&
        isSafeFolderId(entry.id),
    );

    if (matches.length === 0) {
      throw new ExternalPasswordVaultError({
        code: "VAULT_NOT_FOUND",
        message: `Dedicated Bitwarden folder "${config.vaultName}" was not found; refusing to fall back to personal or unfiled items.`,
      });
    }

    if (matches.length > 1) {
      throw new ExternalPasswordVaultError({
        code: "VAULT_AMBIGUOUS",
        message: `Multiple Bitwarden folders match "${config.vaultName}"; disambiguate the dedicated folder before continuing.`,
      });
    }

    return {
      provider: "bitwarden",
      vaultName: config.vaultName,
      vaultId: matches[0]!.id as string,
    };
  };

  const listScopedRawItems = async (
    config: ExternalVaultConfig,
    signal?: AbortSignal,
  ): Promise<{
    readonly scope: ResolvedExternalVaultScope;
    readonly items: readonly BwItemRecord[];
  }> => {
    const scope = await verifyVaultAccess(config, signal);
    const stdout = await runBw(
      config,
      ["list", "items", "--folderid", scope.vaultId, "--nointeraction"],
      signal,
    );
    const parsed = parseJsonOrThrow<unknown>(stdout, "folder item list");
    if (!Array.isArray(parsed)) {
      throw new ExternalPasswordVaultError({
        code: "CLI_PARSE_ERROR",
        message: "Bitwarden CLI returned a non-array payload for folder item list.",
      });
    }

    const items: BwItemRecord[] = [];
    for (const rawItem of parsed as BwItemRecord[]) {
      if (!rawItem || typeof rawItem !== "object") continue;
      // Defense-in-depth: refuse any record not explicitly owned by the dedicated folder ID.
      if (rawItem.folderId !== scope.vaultId) {
        throw new ExternalPasswordVaultError({
          code: "VAULT_SCOPE_VIOLATION",
          message: "Refused Bitwarden item outside the configured dedicated folder.",
        });
      }
      items.push(rawItem);
    }

    return { scope, items };
  };

  const listItems = async (
    rawConfig: ExternalVaultConfigInput,
    signal?: AbortSignal,
  ): Promise<readonly ExternalVaultItemSummary[]> => {
    const config = decodeConfig(rawConfig);
    const { items } = await listScopedRawItems(config, signal);

    const summaries: ExternalVaultItemSummary[] = [];
    for (const rawItem of items) {
      const login = getLoginRecord(rawItem);
      if (rawItem.type !== undefined && rawItem.type !== 1 && login === null) {
        continue;
      }

      let itemId: ExternalVaultItemId;
      try {
        itemId = Schema.decodeUnknownSync(ExternalVaultItemId)(rawItem.id);
      } catch {
        continue;
      }

      const title =
        typeof rawItem.name === "string"
          ? stripControlCharsAndBound(rawItem.name, EXTERNAL_VAULT_MAX_TITLE_LENGTH)
          : "";
      const rawUsername =
        login && typeof login.username === "string"
          ? stripControlCharsAndBound(
              login.username.trim(),
              EXTERNAL_VAULT_MAX_USERNAME_HINT_LENGTH,
            )
          : "";
      const origins = normalizeItemOrigins(extractUris(login), {
        allowLoopbackHttp: config.allowLoopbackHttp,
      });

      const summary = Schema.decodeUnknownSync(ExternalVaultItemSummary)({
        itemId,
        title,
        usernameHint: rawUsername.length > 0 ? rawUsername : null,
        origins: [...origins],
        provider: "bitwarden",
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

    // Strictly scope the read to `--folderid <resolvedFolderId>` so personal/unfiled items
    // can never be fetched even when a caller guesses an external item ID.
    const { items } = await listScopedRawItems(config, signal);
    const matched = items.find((entry) => entry.id === itemId);
    if (!matched) {
      throw new ExternalPasswordVaultError({
        code: "ITEM_NOT_FOUND",
        message: "Requested Bitwarden item was not found in the configured dedicated folder.",
      });
    }

    const login = getLoginRecord(matched);
    if (!login) {
      throw new ExternalPasswordVaultError({
        code: "FIELD_NOT_FOUND",
        message: "Bitwarden item does not contain login credentials.",
      });
    }

    let secret: string | null = null;
    if (fieldKind === "password") {
      secret =
        typeof login.password === "string" && login.password.length > 0 ? login.password : null;
    } else if (fieldKind === "username") {
      secret =
        typeof login.username === "string" && login.username.length > 0 ? login.username : null;
    } else {
      if (typeof login.totp !== "string" || login.totp.trim().length === 0) {
        throw new ExternalPasswordVaultError({
          code: "FIELD_NOT_FOUND",
          message: 'Requested "totp" field was not present on the Bitwarden item.',
        });
      }
      const otpStdout = await runBw(config, ["get", "totp", itemId, "--nointeraction"], signal);
      const otpCode = otpStdout.trim();
      secret = otpCode.length > 0 ? otpCode : null;
    }

    if (secret === null || secret.length === 0) {
      throw new ExternalPasswordVaultError({
        code: "FIELD_NOT_FOUND",
        message: `Requested "${fieldKind}" field was not present on the Bitwarden item.`,
      });
    }

    // Immediately register the transient secret so it can never leak into process/diagnostic logs.
    registerSecretValue(secret);

    const origins = normalizeItemOrigins(extractUris(login), {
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
    provider: "bitwarden",
    verifyVaultAccess,
    listItems,
    getItemSummary,
    getItemSecret,
  };
}
