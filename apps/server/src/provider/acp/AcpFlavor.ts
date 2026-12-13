// FILE: AcpFlavor.ts
// Purpose: Declarative Effect Schema contract, safety validation, and registry for ACP provider flavors.
// Layer: Provider ACP flavor engine
// Exports: AcpFlavorDefinition schema, validation helpers, beta-gate checks, and AcpFlavorRegistry.

import {
  CUSTOM_ACP_PROVIDERS_BETA_FEATURE,
  isBetaFeatureEnabled,
} from "@qooqi/shared/betaFeatures";
import type { QooqiDesktopFlavor } from "@qooqi/shared/desktopIdentity";
import { Effect, Schema } from "effect";

import { SERVER_DESKTOP_FLAVOR } from "../../betaFeatureGate.ts";
import type { AcpSessionModeAliases } from "./AcpAdapterSessionSupport.ts";
import type { AcpSessionStartupTimeouts } from "./AcpSessionRuntime.ts";

const ACP_FLAVOR_ID_MAX_CHARS = 64;
const ACP_FLAVOR_ID_PATTERN = /^[a-z][a-zA-Z0-9_-]{0,63}$/;
const ACP_BETA_FEATURE_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const ACP_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

// Shell metacharacters rejected in declarative commands and arguments.
const SHELL_METACHAR_PATTERN = /[;&|`$<>(){}*?!'"~#]/;
const PATH_TRAVERSAL_SEGMENT_PATTERN = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const WINDOWS_DRIVE_PATH_PATTERN = /^[A-Za-z]:\\/;
const WHITESPACE_PATTERN = /\s/;

const RESERVED_FLAVOR_IDS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "tostring",
  "valueof",
]);

// Raw shell interpreters must not be configured as declarative ACP commands.
const FORBIDDEN_SHELL_COMMAND_BASENAMES = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "cmd",
  "powershell",
  "pwsh",
]);

const FORBIDDEN_ENV_KEYS = new Set([
  "BASH_ENV",
  "BUN_OPTIONS",
  "DYLD_FRAMEWORK_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "ELECTRON_RUN_AS_NODE",
  "ENV",
  "IFS",
  "LD_LIBRARY_PATH",
  "LD_PRELOAD",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_REPL_SANDBOX_ALLOWED_UNIX_SOCKETS",
  "PROMPT_COMMAND",
]);

export const DEFAULT_ACP_FLAVOR_CAPABILITIES = {
  fork: false,
  resume: true,
  modes: true,
  models: true,
  images: false,
  elicitation: true,
  commands: true,
} as const;

export const DEFAULT_ACP_FLAVOR_MODE_ALIASES: AcpSessionModeAliases = {
  plan: ["plan", "spec", "architect", "readonly", "read-only"],
  implement: ["agent", "code", "default", "build", "edit", "bypass", "auto", "full-access"],
  approval: ["ask", "approval", "default", "normal", "confirm"],
};

export function hasNoControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

function hasNoDisallowedPromptControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

export function isSafeAcpSlug(value: string): boolean {
  if (value.length === 0 || value.length > ACP_FLAVOR_ID_MAX_CHARS) return false;
  if (!ACP_FLAVOR_ID_PATTERN.test(value)) return false;
  if (RESERVED_FLAVOR_IDS.has(value.toLowerCase())) return false;
  return true;
}

function commandBasenameWithoutWindowsExt(command: string): string {
  const lastSep = Math.max(command.lastIndexOf("/"), command.lastIndexOf("\\"));
  const base = (lastSep >= 0 ? command.slice(lastSep + 1) : command).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|com|ps1)$/u, "");
}

export function isSafeAcpCommand(value: string): boolean {
  if (value.length === 0 || value.length > 512) return false;
  if (value.trim() !== value) return false;
  if (!hasNoControlChars(value)) return false;
  if (SHELL_METACHAR_PATTERN.test(value)) return false;
  if (PATH_TRAVERSAL_SEGMENT_PATTERN.test(value)) return false;
  if (value.startsWith("\\\\")) return false;
  if (value.includes("\\") && !WINDOWS_DRIVE_PATH_PATTERN.test(value)) return false;
  const hasPathSep = value.includes("/") || value.includes("\\");
  if (!hasPathSep && WHITESPACE_PATTERN.test(value)) return false;
  if (value.endsWith("/") || value.endsWith("\\")) return false;
  const normalizedBasename = commandBasenameWithoutWindowsExt(value);
  if (
    normalizedBasename.length === 0 ||
    FORBIDDEN_SHELL_COMMAND_BASENAMES.has(normalizedBasename)
  ) {
    return false;
  }
  return true;
}

export function isSafeAcpArg(value: string): boolean {
  if (value.length === 0 || value.length > 1_024) return false;
  if (!hasNoControlChars(value)) return false;
  if (SHELL_METACHAR_PATTERN.test(value)) return false;
  return true;
}

export function isAllowedAcpFlavorEnvKey(key: string): boolean {
  if (!ACP_ENV_KEY_PATTERN.test(key)) return false;
  const upper = key.toUpperCase();
  if (upper.startsWith("QOOQI_")) return false;
  return !FORBIDDEN_ENV_KEYS.has(upper);
}

const BoundedTimeoutMs = (maxMs: number) =>
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(100), Schema.isLessThanOrEqualTo(maxMs));

const optionalDefault = <S extends Schema.Top>(schema: S, value: () => S["Encoded"]) =>
  schema.pipe(Schema.withDecodingDefault(value));

export const AcpFlavorId = Schema.String.check(
  Schema.makeFilter(isSafeAcpSlug, {
    title: "AcpFlavorId",
    description: "Safe lowercase-leading slug (a-z, A-Z, 0-9, _, -, max 64 chars, no traversal).",
  }),
);
export type AcpFlavorId = typeof AcpFlavorId.Type;

export const AcpFlavorDisplayName = Schema.Trim.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(120),
  Schema.makeFilter(hasNoControlChars, {
    title: "AcpFlavorDisplayName",
    description: "Human-readable display name without control characters.",
  }),
);

export const AcpFlavorCommand = Schema.String.check(
  Schema.makeFilter(isSafeAcpCommand, {
    title: "AcpFlavorCommand",
    description:
      "Safe executable name or path without shell metacharacters, control characters, traversal, or raw shells.",
  }),
);

export const AcpFlavorArg = Schema.String.check(
  Schema.makeFilter(isSafeAcpArg, {
    title: "AcpFlavorArg",
    description: "Safe CLI argument without shell metacharacters or control characters.",
  }),
);

export const AcpFlavorArgs = Schema.Array(AcpFlavorArg).check(Schema.isMaxLength(64));

export const AcpAuthStrategy = Schema.Literals(["always", "on-demand", "none"]);
export type AcpAuthStrategy = typeof AcpAuthStrategy.Type;

export const AcpFlavorStartupTimeouts = Schema.Struct({
  initializeMs: Schema.optionalKey(BoundedTimeoutMs(300_000)),
  authenticateMs: Schema.optionalKey(BoundedTimeoutMs(300_000)),
  sessionSetupMs: Schema.optionalKey(BoundedTimeoutMs(300_000)),
  totalMs: Schema.optionalKey(BoundedTimeoutMs(600_000)),
});
export type AcpFlavorStartupTimeouts = typeof AcpFlavorStartupTimeouts.Type;

export const AcpFlavorCapabilities = Schema.Struct({
  fork: optionalDefault(Schema.Boolean, () => DEFAULT_ACP_FLAVOR_CAPABILITIES.fork),
  resume: optionalDefault(Schema.Boolean, () => DEFAULT_ACP_FLAVOR_CAPABILITIES.resume),
  modes: optionalDefault(Schema.Boolean, () => DEFAULT_ACP_FLAVOR_CAPABILITIES.modes),
  models: optionalDefault(Schema.Boolean, () => DEFAULT_ACP_FLAVOR_CAPABILITIES.models),
  images: optionalDefault(Schema.Boolean, () => DEFAULT_ACP_FLAVOR_CAPABILITIES.images),
  elicitation: optionalDefault(Schema.Boolean, () => DEFAULT_ACP_FLAVOR_CAPABILITIES.elicitation),
  commands: optionalDefault(Schema.Boolean, () => DEFAULT_ACP_FLAVOR_CAPABILITIES.commands),
});
export type AcpFlavorCapabilities = typeof AcpFlavorCapabilities.Type;

const SafeModeAlias = Schema.Trim.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(64),
  Schema.makeFilter(hasNoControlChars),
);

export const AcpFlavorModeAliases = Schema.Struct({
  plan: Schema.Array(SafeModeAlias).check(Schema.isMaxLength(16)),
  implement: Schema.Array(SafeModeAlias).check(Schema.isMaxLength(16)),
  approval: Schema.Array(SafeModeAlias).check(Schema.isMaxLength(16)),
});
export type AcpFlavorModeAliases = typeof AcpFlavorModeAliases.Type;

const SafeAuthMethodId = Schema.Trim.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(128),
  Schema.makeFilter(hasNoControlChars),
);

const AcpBetaFeatureKey = Schema.String.check(
  Schema.isPattern(ACP_BETA_FEATURE_KEY_PATTERN),
  Schema.makeFilter(hasNoControlChars),
);

const AcpFlavorInstallHint = Schema.Trim.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(500),
  Schema.makeFilter(hasNoControlChars),
);

const AcpFlavorPromptText = Schema.Trim.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(4_000),
  Schema.makeFilter(hasNoDisallowedPromptControlChars),
);

const AcpFlavorEnvKey = Schema.String.check(
  Schema.makeFilter(isAllowedAcpFlavorEnvKey, {
    title: "AcpFlavorEnvKey",
    description:
      "POSIX env var name excluding QOOQI_* control-plane keys and dynamic-loader/runtime injection variables.",
  }),
);

const AcpFlavorEnvValue = Schema.String.check(
  Schema.isMaxLength(8_192),
  Schema.makeFilter((value) => !value.includes("\u0000")),
);

export const AcpFlavorEnvRecord = Schema.Record(AcpFlavorEnvKey, AcpFlavorEnvValue).check(
  Schema.isMaxProperties(64),
);
export type AcpFlavorEnvRecord = typeof AcpFlavorEnvRecord.Type;

export const AcpFlavorDefinition = Schema.Struct({
  id: AcpFlavorId,
  displayName: AcpFlavorDisplayName,
  command: AcpFlavorCommand,
  args: optionalDefault(AcpFlavorArgs, () => [] as readonly string[]),
  authStrategy: optionalDefault(AcpAuthStrategy, () => "on-demand" as const),
  preferredAuthMethodIds: Schema.optionalKey(
    Schema.Array(SafeAuthMethodId).check(Schema.isMaxLength(16)),
  ),
  authenticateMeta: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  startupTimeouts: Schema.optionalKey(AcpFlavorStartupTimeouts),
  /** Third-party ACP flavors default to workspace confinement unless explicitly opted out. */
  workspaceConfined: optionalDefault(Schema.Boolean, () => true),
  capabilities: optionalDefault(AcpFlavorCapabilities, () => ({
    ...DEFAULT_ACP_FLAVOR_CAPABILITIES,
  })),
  modeAliases: Schema.optionalKey(AcpFlavorModeAliases),
  versionProbeArgs: optionalDefault(AcpFlavorArgs, () => ["--version"] as readonly string[]),
  installHint: Schema.optionalKey(AcpFlavorInstallHint),
  /** Defaults to `"customAcpProviders"` so pre-release/custom flavors are disabled on Stable. */
  betaFeatureKey: optionalDefault(
    Schema.NullOr(AcpBetaFeatureKey),
    () => CUSTOM_ACP_PROVIDERS_BETA_FEATURE as string | null,
  ),
  env: Schema.optionalKey(AcpFlavorEnvRecord),
  planModePromptPrefix: Schema.optionalKey(AcpFlavorPromptText),
  turnIdleTimeoutMs: Schema.optionalKey(BoundedTimeoutMs(3_600_000)),
});
export type AcpFlavorDefinition = typeof AcpFlavorDefinition.Type;
export type AcpFlavorDefinitionInput = typeof AcpFlavorDefinition.Encoded;

export class AcpFlavorValidationError extends Schema.TaggedErrorClass<AcpFlavorValidationError>()(
  "AcpFlavorValidationError",
  {
    flavorId: Schema.optional(Schema.String),
    issue: Schema.String,
    cause: Schema.optional(Schema.Defect),
  },
) {
  override get message(): string {
    return this.flavorId
      ? `Invalid ACP flavor '${this.flavorId}': ${this.issue}`
      : `Invalid ACP flavor definition: ${this.issue}`;
  }
}

const decodeAcpFlavorSyncInternal = Schema.decodeUnknownSync(AcpFlavorDefinition);
const decodeAcpFlavorEffectInternal = Schema.decodeUnknownEffect(AcpFlavorDefinition);

function extractRawFlavorId(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null || !("id" in input)) return undefined;
  const raw = (input as { readonly id?: unknown }).id;
  return typeof raw === "string" ? raw : undefined;
}

export function decodeAcpFlavorDefinitionSync(input: unknown): AcpFlavorDefinition {
  try {
    return decodeAcpFlavorSyncInternal(input);
  } catch (cause) {
    const flavorId = extractRawFlavorId(input);
    throw new AcpFlavorValidationError({
      ...(flavorId !== undefined ? { flavorId } : {}),
      issue: cause instanceof Error ? cause.message : String(cause),
      cause,
    });
  }
}

export function decodeAcpFlavorDefinition(
  input: unknown,
): Effect.Effect<AcpFlavorDefinition, AcpFlavorValidationError> {
  return decodeAcpFlavorEffectInternal(input).pipe(
    Effect.mapError((cause) => {
      const flavorId = extractRawFlavorId(input);
      return new AcpFlavorValidationError({
        ...(flavorId !== undefined ? { flavorId } : {}),
        issue: cause instanceof Error ? cause.message : String(cause),
        cause,
      });
    }),
  );
}

/**
 * Checks whether an ACP flavor is enabled for the active desktop flavor.
 * Pre-release flavors gated by a key in `BETA_ONLY_FEATURES` return `false` on Stable (`production`).
 */
export function isAcpFlavorEnabledForDesktopFlavor(
  flavor: Pick<AcpFlavorDefinition, "betaFeatureKey">,
  desktopFlavor: QooqiDesktopFlavor | "unknown" = SERVER_DESKTOP_FLAVOR,
): boolean {
  if (flavor.betaFeatureKey === null) {
    return true;
  }
  return isBetaFeatureEnabled(flavor.betaFeatureKey, desktopFlavor);
}

/** Converts optional schema startup timeouts into the partial runtime contract expected by AcpSessionRuntime. */
export function resolveAcpFlavorStartupTimeouts(
  timeouts: AcpFlavorStartupTimeouts | undefined,
): Partial<AcpSessionStartupTimeouts> | undefined {
  if (!timeouts) return undefined;
  return {
    ...(timeouts.initializeMs !== undefined ? { initializeMs: timeouts.initializeMs } : {}),
    ...(timeouts.authenticateMs !== undefined ? { authenticateMs: timeouts.authenticateMs } : {}),
    ...(timeouts.sessionSetupMs !== undefined ? { sessionSetupMs: timeouts.sessionSetupMs } : {}),
    ...(timeouts.totalMs !== undefined ? { totalMs: timeouts.totalMs } : {}),
  };
}

export interface AcpFlavorRegistry {
  readonly get: (id: string) => AcpFlavorDefinition | undefined;
  readonly has: (id: string) => boolean;
  readonly list: () => ReadonlyArray<AcpFlavorDefinition>;
  readonly listEnabled: (
    desktopFlavor?: QooqiDesktopFlavor | "unknown",
  ) => ReadonlyArray<AcpFlavorDefinition>;
  readonly isEnabled: (id: string, desktopFlavor?: QooqiDesktopFlavor | "unknown") => boolean;
  readonly extend: (
    additionalFlavors: ReadonlyArray<unknown>,
  ) => Effect.Effect<AcpFlavorRegistry, AcpFlavorValidationError>;
}

export function validateAcpFlavorListSync(
  flavors: ReadonlyArray<unknown>,
): ReadonlyArray<AcpFlavorDefinition> {
  const decoded: AcpFlavorDefinition[] = [];
  const seenLowerIds = new Map<string, string>();
  for (const rawFlavor of flavors) {
    const flavor = decodeAcpFlavorDefinitionSync(rawFlavor);
    const normalizedId = flavor.id.toLowerCase();
    const existingId = seenLowerIds.get(normalizedId);
    if (existingId !== undefined) {
      throw new AcpFlavorValidationError({
        flavorId: flavor.id,
        issue:
          existingId === flavor.id
            ? `Duplicate ACP flavor id '${flavor.id}'.`
            : `ACP flavor id '${flavor.id}' collides case-insensitively with '${existingId}'.`,
      });
    }
    seenLowerIds.set(normalizedId, flavor.id);
    decoded.push(flavor);
  }
  return decoded;
}

function buildAcpFlavorRegistryFromValidated(
  flavors: ReadonlyArray<AcpFlavorDefinition>,
): AcpFlavorRegistry {
  const entries = [...flavors];
  const byId = new Map<string, AcpFlavorDefinition>(entries.map((flavor) => [flavor.id, flavor]));

  return {
    get: (id) => byId.get(id),
    has: (id) => byId.has(id),
    list: () => [...entries],
    listEnabled: (desktopFlavor = SERVER_DESKTOP_FLAVOR) =>
      entries.filter((flavor) => isAcpFlavorEnabledForDesktopFlavor(flavor, desktopFlavor)),
    isEnabled: (id, desktopFlavor = SERVER_DESKTOP_FLAVOR) => {
      const flavor = byId.get(id);
      return flavor !== undefined && isAcpFlavorEnabledForDesktopFlavor(flavor, desktopFlavor);
    },
    extend: (additionalFlavors) => createAcpFlavorRegistry([...entries, ...additionalFlavors]),
  };
}

export function createAcpFlavorRegistrySync(flavors: ReadonlyArray<unknown>): AcpFlavorRegistry {
  return buildAcpFlavorRegistryFromValidated(validateAcpFlavorListSync(flavors));
}

export function createAcpFlavorRegistry(
  flavors: ReadonlyArray<unknown>,
): Effect.Effect<AcpFlavorRegistry, AcpFlavorValidationError> {
  return Effect.try({
    try: () => createAcpFlavorRegistrySync(flavors),
    catch: (cause) =>
      cause instanceof AcpFlavorValidationError
        ? cause
        : new AcpFlavorValidationError({
            issue: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
  });
}
