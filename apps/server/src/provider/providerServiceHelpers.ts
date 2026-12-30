import {
  defaultInstanceIdForDriver,
  ModelSelection,
  NonNegativeInt,
  ProviderInstanceId,
  ProviderKind,
  ProviderSessionStartInput,
  ProviderStartOptions,
  type ProviderRuntimeEvent,
  type ProviderSession,
  RuntimeMode,
  ThreadId,
  TrimmedNonEmptyString,
  TurnId,
} from "@qooqi/contracts";
import {
  mergeProviderStartOptions,
  providerStartOptionsFromInstance,
  type ResolvedProviderInstance,
  resolveModelSelectionInstanceId,
  resolveProviderInstance,
} from "@qooqi/shared/providerInstances";
import {
  providerSupportsAutoRuntimeMode,
  unsupportedAutoRuntimeModeMessage,
} from "@qooqi/shared/runtimeMode";
import { nonEmptyTrimmed } from "@qooqi/shared/text";
import { createHash, createHmac } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Deferred, Duration, Effect, Option, Schema, SchemaIssue } from "effect";

import { AGENT_GATEWAY_TURN_AUTHORITY_RETIRED } from "../agentGateway/sessionLease.ts";
import type { PersistedProviderRuntimeEvent } from "../persistence/Services/ProviderRuntimeEvents.ts";
import type { ServerSettingsShape } from "../serverSettings.ts";
import {
  codexSharedContinuationIdentityIsSafeMigration,
  parseCodexSharedContinuationIdentity,
  prepareProviderContinuationIdentity,
  prepareProviderContinuationIdentityForExplicitResume,
  providerContinuationIdentity,
} from "./continuationIdentity.ts";
import {
  type ProviderAdapterError,
  ProviderAdapterProcessError,
  ProviderValidationError,
} from "./Errors.ts";
import type { EventNdjsonLogger } from "./Layers/EventNdjsonLogger.ts";
import type { ProviderAdapterShape } from "./Services/ProviderAdapter.ts";
import type {
  ProviderRuntimeStopControlReceipt,
  ProviderServiceShape,
} from "./Services/ProviderService.ts";
import type { ProviderRuntimeBinding } from "./Services/ProviderSessionDirectory.ts";
import type {
  ProviderRespondToRequestInput,
  ProviderRespondToUserInputInput,
} from "@qooqi/contracts";

// Devin and Grok report a cursor they cannot reload faithfully (missing native
// state, or created for other process-start model flags) as resume-state-unavailable.
export const isStaleNativeSessionLoadError = (
  provider: ProviderKind,
  error: ProviderAdapterError,
): error is ProviderAdapterProcessError =>
  (provider === "devin" || provider === "grok") &&
  error instanceof ProviderAdapterProcessError &&
  error.reason === "resume-state-unavailable";

export interface ProviderServiceLiveOptions {
  readonly codexImportHome?: string;
  readonly isMateCoordinator?: (threadId: ThreadId) => Effect.Effect<boolean, unknown>;
  readonly canonicalEventLogPath?: string;
  readonly canonicalEventLogger?: EventNdjsonLogger;
  readonly runtimeIdleStopMs?: number;
  readonly maxIdleRuntimes?: number;
  readonly runtimeIdleStartupGraceMs?: number;
  readonly runtimeEventBufferCapacity?: number;
  readonly persistRuntimeEvent?: (
    event: ProviderRuntimeEvent,
  ) => Effect.Effect<PersistedProviderRuntimeEvent, unknown>;
  readonly quarantineRuntimeEvent?: (
    event: ProviderRuntimeEvent,
    cause: string,
  ) => Effect.Effect<void, unknown>;
  readonly runtimeEventRetryBaseDelayMs?: number;
  readonly runtimeEventRetryMaxDelayMs?: number;
  readonly providerIsEnabled?: (
    provider: ProviderKind,
  ) => Effect.Effect<boolean, ProviderValidationError>;
}

export const DEFAULT_PROVIDER_RUNTIME_IDLE_STOP_MS = 5 * 60 * 1000;
export const DEFAULT_MAX_IDLE_PROVIDER_RUNTIMES = 2;
// An idle-ready runtime evicted before its first turn restarts, and a restart racing that turn can kill it.
export const DEFAULT_PROVIDER_RUNTIME_IDLE_STARTUP_GRACE_MS = 30_000;
export const PROVIDER_RUNTIME_EVENT_BUFFER_CAPACITY = 2_048;
export const PROVIDER_RUNTIME_QUARANTINE_CAUSE_MAX_BYTES = 16 * 1024;
const configuredProviderRuntimeIdleStopMs = process.env.QOOQI_PROVIDER_RUNTIME_IDLE_STOP_MS;
export const PROVIDER_RUNTIME_IDLE_STOP_MS = Number.isFinite(
  Number(configuredProviderRuntimeIdleStopMs),
)
  ? Math.max(0, Number(configuredProviderRuntimeIdleStopMs))
  : DEFAULT_PROVIDER_RUNTIME_IDLE_STOP_MS;
const configuredMaxIdleProviderRuntimes = process.env.QOOQI_MAX_IDLE_PROVIDER_RUNTIMES;
export const MAX_IDLE_PROVIDER_RUNTIMES =
  configuredMaxIdleProviderRuntimes !== undefined &&
  configuredMaxIdleProviderRuntimes.trim() !== "" &&
  Number.isFinite(Number(configuredMaxIdleProviderRuntimes))
    ? Math.max(0, Math.floor(Number(configuredMaxIdleProviderRuntimes)))
    : DEFAULT_MAX_IDLE_PROVIDER_RUNTIMES;
export const MAX_TARGETED_CHILD_INTERRUPT_TOMBSTONES = 16_384;
export const PROVIDER_OPTIONS_FINGERPRINT_HMAC_SECRET = "provider-options-fingerprint-hmac-key";

export function validateAutoRuntimeMode(
  operation: string,
  provider: ProviderSession["provider"],
  runtimeMode: ProviderSession["runtimeMode"],
) {
  return runtimeMode !== "auto" ||
    (Schema.is(ProviderKind)(provider) && providerSupportsAutoRuntimeMode(provider))
    ? Effect.void
    : Effect.fail(
        new ProviderValidationError({
          operation,
          issue: Schema.is(ProviderKind)(provider)
            ? unsupportedAutoRuntimeModeMessage(provider)
            : `Provider '${provider}' does not support Auto mode.`,
        }),
      );
}

export function summarizeProviderRuntimeQuarantineCause(cause: string): {
  readonly cause: string;
  readonly causeTruncated?: true;
  readonly causeOriginalBytes?: number;
  readonly causeSha256?: string;
} {
  const encoded = Buffer.from(cause, "utf8");
  if (encoded.byteLength <= PROVIDER_RUNTIME_QUARANTINE_CAUSE_MAX_BYTES) {
    return { cause };
  }
  let prefixEnd = PROVIDER_RUNTIME_QUARANTINE_CAUSE_MAX_BYTES;
  while (prefixEnd > 0 && ((encoded[prefixEnd] ?? 0) & 0xc0) === 0x80) {
    prefixEnd -= 1;
  }
  return {
    cause: encoded.subarray(0, prefixEnd).toString("utf8"),
    causeTruncated: true,
    causeOriginalBytes: encoded.byteLength,
    causeSha256: createHash("sha256").update(encoded).digest("hex"),
  };
}

export const ProviderRollbackConversationInput = Schema.Struct({
  threadId: ThreadId,
  numTurns: NonNegativeInt,
});

export const ClearSessionResumeCursorInput = Schema.Struct({
  threadId: ThreadId,
  preserveActiveRuntime: Schema.optional(Schema.Boolean),
  priorTranscriptBootstrapPending: Schema.optional(Schema.Boolean),
});

export const CompletePriorTranscriptBootstrapInput = Schema.Struct({
  threadId: ThreadId,
  expectedLifecycleGeneration: Schema.optional(TrimmedNonEmptyString),
});

export const ImportExternalThreadInput = Schema.Struct({
  threadId: ThreadId,
  provider: Schema.Literals(["codex", "claudeAgent"]),
  externalThreadId: TrimmedNonEmptyString,
  sourceCwd: TrimmedNonEmptyString,
  cwd: Schema.optional(TrimmedNonEmptyString),
  modelSelection: ModelSelection,
  providerOptions: Schema.optional(ProviderStartOptions),
  runtimeMode: RuntimeMode,
  sourceProviderInstanceId: Schema.optional(ProviderInstanceId),
  codexImportSource: Schema.optional(
    Schema.Struct({ home: Schema.String, rolloutPath: Schema.String }),
  ),
});

export type StopRuntimeSession = NonNullable<ProviderServiceShape["stopRuntimeSession"]>;
export type StopRuntimeSessionInput = Parameters<StopRuntimeSession>[0];
export type StopRuntimeSessionEffect = ReturnType<StopRuntimeSession>;

export type ProviderInterruptionFence = {
  readonly settled: Promise<void>;
  readonly resolve: () => void;
  failure: string | null;
};

export type TargetedChildInterruptTombstone = {
  readonly lifecycleGeneration: string | undefined;
  readonly state: "uncertain" | "confirmed";
};

export type InteractionResponse =
  | { readonly kind: "approval"; readonly input: ProviderRespondToRequestInput }
  | { readonly kind: "userInput"; readonly input: ProviderRespondToUserInputInput };

export type PublishedRuntimeEvent = {
  readonly event: ProviderRuntimeEvent;
  readonly persisted?: PersistedProviderRuntimeEvent;
};

export interface StartedTurnPersistenceInput {
  readonly threadId: ThreadId;
  readonly provider: ProviderRuntimeBinding["provider"];
  readonly providerInstanceId?: ProviderRuntimeBinding["providerInstanceId"];
  readonly turnId: string;
  readonly generation: number;
  readonly lifecycleGeneration?: string;
  readonly resumeCursor?: unknown;
  readonly modelSelection?: unknown;
  readonly lastRuntimeEvent: string;
}

export interface ProviderServiceShutdownState {
  startedAt: string | undefined;
  retryDeadline: number | undefined;
}

export type ResolvedProviderSessionStartInput = ProviderSessionStartInput & {
  readonly provider: ProviderKind;
};

export interface RuntimeCursorWriteEntry {
  readonly version: number;
  readonly resumeCursor: unknown;
}

export interface ShutdownSessionExitsState {
  readonly pending: Map<
    ThreadId,
    {
      readonly provider: ProviderSession["provider"];
      readonly generation: string | undefined;
    }
  >;
  readonly drained: Deferred.Deferred<void>;
}

export const PROVIDER_START_SESSION_TIMEOUT = Duration.seconds(60);
export const PROVIDER_STOP_SESSION_TIMEOUT = Duration.seconds(10);
export const PROVIDER_SHUTDOWN_EXIT_DRAIN_TIMEOUT = Duration.seconds(1);
export const PROVIDER_SHUTDOWN_FANOUT_STALL_TIMEOUT = Duration.millis(500);
export const PRIOR_TRANSCRIPT_BOOTSTRAP_PENDING = "priorTranscriptBootstrapPending";

export function toValidationError(
  operation: string,
  issue: string,
  cause?: unknown,
): ProviderValidationError {
  return new ProviderValidationError({
    operation,
    issue,
    ...(cause !== undefined ? { cause } : {}),
  });
}

export const decodeInputOrValidationError = <S extends Schema.Top>(input: {
  readonly operation: string;
  readonly schema: S;
  readonly payload: unknown;
}) =>
  Schema.decodeUnknownEffect(input.schema)(input.payload).pipe(
    Effect.mapError(
      (schemaError) =>
        new ProviderValidationError({
          operation: input.operation,
          issue: SchemaIssue.makeFormatterDefault()(schemaError.issue),
          cause: schemaError,
        }),
    ),
  );

export function toRuntimeStatus(
  session: ProviderSession,
): "starting" | "running" | "stopped" | "error" {
  if (session.status === "connecting") return "starting";
  if (session.status === "closed") return "stopped";
  return session.status === "error" ? "error" : "running";
}

export function toRuntimePayloadFromSession(
  session: ProviderSession,
  credentialsFingerprintKey: Uint8Array,
  extra?: {
    readonly modelSelection?: unknown;
    readonly providerOptions?: unknown;
    readonly codexImportHome?: string;
    readonly enableComputerControl?: boolean;
    readonly autoApproveQooqiTools?: boolean;
    readonly additionalDirectories?: ReadonlyArray<string>;
    readonly providerInstanceId?: string;
    readonly lastRuntimeEvent?: string;
    readonly lastRuntimeEventAt?: string;
    readonly lifecycleGeneration?: string;
    /** With no providerOptions, clear the previous binding's options, or recovery restarts with a home/credentials override the user removed. */
    readonly launchOptionsAuthoritative?: boolean;
  },
): Record<string, unknown> {
  const persistedProviderOptions =
    extra?.providerOptions !== undefined
      ? redactProviderOptionsForPersistence(extra.providerOptions)
      : undefined;
  const hasPersistableProviderOptions = Schema.is(ProviderStartOptions)(extra?.providerOptions);
  const credentialsFingerprint =
    hasPersistableProviderOptions && Schema.is(ProviderKind)(session.provider)
      ? credentialsFingerprintForProvider(
          session.provider,
          extra.providerOptions,
          credentialsFingerprintKey,
        )
      : undefined;
  const continuationIdentity =
    Schema.is(ProviderKind)(session.provider) &&
    (extra?.launchOptionsAuthoritative === true || extra?.providerOptions !== undefined)
      ? providerContinuationIdentity(
          session.provider,
          Schema.is(ProviderStartOptions)(extra?.providerOptions)
            ? extra.providerOptions
            : undefined,
          extra?.codexImportHome,
        )
      : undefined;
  return {
    cwd: session.cwd ?? null,
    model: session.model ?? null,
    providerInstanceId: session.providerInstanceId ?? extra?.providerInstanceId ?? session.provider,
    activeTurnId: nonEmptyTrimmed(session.activeTurnId) ?? null,
    lastError: nonEmptyTrimmed(session.lastError) ?? null,
    ...(extra?.modelSelection !== undefined ? { modelSelection: extra.modelSelection } : {}),
    ...(persistedProviderOptions !== undefined
      ? { providerOptions: persistedProviderOptions }
      : extra?.launchOptionsAuthoritative
        ? { providerOptions: null }
        : {}),
    ...(hasPersistableProviderOptions
      ? { providerOptionsCredentialsFingerprint: credentialsFingerprint ?? null }
      : extra?.launchOptionsAuthoritative
        ? { providerOptionsCredentialsFingerprint: null }
        : {}),
    ...(continuationIdentity !== undefined
      ? { continuationIdentity }
      : extra?.launchOptionsAuthoritative
        ? { continuationIdentity: null }
        : {}),
    ...(extra?.launchOptionsAuthoritative ? { continuationResetRequested: null } : {}),
    ...(extra?.enableComputerControl !== undefined
      ? { enableComputerControl: extra.enableComputerControl }
      : {}),
    ...(extra?.autoApproveQooqiTools !== undefined
      ? { autoApproveQooqiTools: extra.autoApproveQooqiTools }
      : {}),
    ...(extra?.additionalDirectories !== undefined
      ? { additionalDirectories: [...extra.additionalDirectories] }
      : extra?.launchOptionsAuthoritative
        ? { additionalDirectories: null }
        : {}),
    ...(extra?.lastRuntimeEvent !== undefined ? { lastRuntimeEvent: extra.lastRuntimeEvent } : {}),
    ...(extra?.lastRuntimeEventAt !== undefined
      ? { lastRuntimeEventAt: extra.lastRuntimeEventAt }
      : {}),
    ...(extra?.lifecycleGeneration !== undefined
      ? { lifecycleGeneration: extra.lifecycleGeneration }
      : {}),
  };
}

export function redactProviderOptionsForPersistence(value: unknown): unknown {
  if (!Schema.is(ProviderStartOptions)(value)) {
    return value;
  }
  return {
    ...value,
    ...(value.codex ? { codex: redactRuntimeEnvironment(value.codex) } : {}),
    ...(value.claudeAgent ? { claudeAgent: redactRuntimeEnvironment(value.claudeAgent) } : {}),
    ...(value.cursor ? { cursor: redactRuntimeEnvironment(value.cursor) } : {}),
    ...(value.devin ? { devin: redactRuntimeEnvironment(value.devin) } : {}),
    ...(value.antigravity ? { antigravity: redactRuntimeEnvironment(value.antigravity) } : {}),
    ...(value.grok ? { grok: redactRuntimeEnvironment(value.grok) } : {}),
    ...(value.droid ? { droid: redactRuntimeEnvironment(value.droid) } : {}),
    ...(value.opencode
      ? { opencode: withoutServerPassword(redactRuntimeEnvironment(value.opencode)) }
      : {}),
    ...(value.pi ? { pi: redactRuntimeEnvironment(value.pi) } : {}),
    ...(value.omp ? { omp: redactRuntimeEnvironment(value.omp) } : {}),
  } satisfies ProviderStartOptions;
}

function redactRuntimeEnvironment<T extends { readonly environment?: unknown }>(
  value: T,
): Omit<T, "environment"> & { readonly environment?: Record<string, never> } {
  if (!Object.hasOwn(value, "environment")) {
    return value as Omit<T, "environment"> & { readonly environment?: Record<string, never> };
  }
  return { ...value, environment: {} };
}

function withoutServerPassword<T extends { readonly serverPassword?: string | undefined }>(
  value: T,
): Omit<T, "serverPassword"> {
  const { serverPassword: _serverPassword, ...rest } = value;
  return rest;
}

export function readPersistedModelSelection(
  runtimePayload: ProviderRuntimeBinding["runtimePayload"],
): ModelSelection | undefined {
  const raw = runtimePayloadRecord(runtimePayload).modelSelection;
  return Option.getOrUndefined(Schema.decodeUnknownOption(ModelSelection)(raw));
}

export function readPersistedProviderOptions(
  runtimePayload: ProviderRuntimeBinding["runtimePayload"],
): ProviderStartOptions | undefined {
  const raw = runtimePayloadRecord(runtimePayload).providerOptions;
  return Option.getOrUndefined(Schema.decodeUnknownOption(ProviderStartOptions)(raw));
}

export function readPersistedComputerControl(
  runtimePayload: ProviderRuntimeBinding["runtimePayload"],
): boolean {
  return runtimePayloadRecord(runtimePayload).enableComputerControl === true;
}

export function readPersistedAutoApproveQooqiTools(
  runtimePayload: ProviderRuntimeBinding["runtimePayload"],
): boolean {
  return runtimePayloadRecord(runtimePayload).autoApproveQooqiTools === true;
}

export function readPersistedAdditionalDirectories(
  runtimePayload: ProviderRuntimeBinding["runtimePayload"],
): ReadonlyArray<string> {
  const raw = runtimePayloadRecord(runtimePayload).additionalDirectories;
  return Array.isArray(raw)
    ? raw.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
    : [];
}

export function credentialsFingerprintForProvider(
  provider: ProviderKind,
  options: ProviderStartOptions | undefined,
  key: Uint8Array,
): string | undefined {
  const providerOptions = options?.[provider];
  if (!providerOptions || typeof providerOptions !== "object") {
    return undefined;
  }
  const environment = "environment" in providerOptions ? providerOptions.environment : undefined;
  const serverPassword =
    "serverPassword" in providerOptions ? providerOptions.serverPassword : undefined;
  const environmentEntries =
    environment && typeof environment === "object" && !Array.isArray(environment)
      ? Object.entries(environment as Record<string, unknown>).toSorted(([left], [right]) =>
          left.localeCompare(right),
        )
      : [];
  const password = typeof serverPassword === "string" && serverPassword ? serverPassword : null;
  if (environmentEntries.length === 0 && password === null) {
    return undefined;
  }
  return createHmac("sha256", key)
    .update(JSON.stringify({ environment: environmentEntries, serverPassword: password }))
    .digest("hex");
}

export function readPersistedCredentialsFingerprint(
  runtimePayload: ProviderRuntimeBinding["runtimePayload"],
): string | undefined {
  if (!runtimePayload || typeof runtimePayload !== "object" || Array.isArray(runtimePayload)) {
    return undefined;
  }
  const raw =
    "providerOptionsCredentialsFingerprint" in runtimePayload
      ? runtimePayload.providerOptionsCredentialsFingerprint
      : undefined;
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

export function readPersistedContinuationIdentity(
  runtimePayload: ProviderRuntimeBinding["runtimePayload"],
): string | undefined {
  const raw = runtimePayloadRecord(runtimePayload).continuationIdentity;
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

export function readPersistedContinuationResetRequested(
  runtimePayload: ProviderRuntimeBinding["runtimePayload"],
): boolean {
  return runtimePayloadRecord(runtimePayload).continuationResetRequested === true;
}

function continuationOwningProviderOptions(
  provider: ProviderKind,
  options: ProviderStartOptions | undefined,
): unknown {
  if (provider === "pi" && options?.pi !== undefined) {
    const { binaryPath: _binaryPath, ...owning } = options.pi;
    return Object.keys(owning).length > 0 ? owning : undefined;
  }
  if (provider !== "claudeAgent" || options?.claudeAgent === undefined) {
    return options?.[provider];
  }
  const {
    enableArtifacts: _enableArtifacts,
    maxThinkingTokens: _maxThinkingTokens,
    permissionMode: _permissionMode,
    binaryPath,
    ...rest
  } = options.claudeAgent;
  // No executable launches the default `claude`, so naming it is the same launch.
  // Imports saved before they carried the app-wide options have none.
  const owning =
    binaryPath === undefined || binaryPath.trim() === "claude" ? rest : { ...rest, binaryPath };
  return Object.keys(owning).length > 0 ? owning : undefined;
}

function providerStartOptionsEqualForProvider(
  provider: ProviderKind,
  credentialsFingerprintKey: Uint8Array,
  persisted: {
    readonly options: ProviderStartOptions | undefined;
    readonly credentialsFingerprint: string | undefined;
  },
  current: ProviderStartOptions | undefined,
): boolean {
  const persistedOptions = redactProviderOptionsForPersistence(persisted.options) as
    | ProviderStartOptions
    | undefined;
  const currentOptions = redactProviderOptionsForPersistence(current) as
    | ProviderStartOptions
    | undefined;
  return (
    isDeepStrictEqual(
      continuationOwningProviderOptions(provider, persistedOptions),
      continuationOwningProviderOptions(provider, currentOptions),
    ) &&
    persisted.credentialsFingerprint ===
      credentialsFingerprintForProvider(provider, current, credentialsFingerprintKey)
  );
}

export function providerUsesProtectedNativeContinuation(provider: string): boolean {
  return provider === "codex" || provider === "claudeAgent";
}

export function persistedLaunchMatchesExactly(input: {
  readonly binding: ProviderRuntimeBinding;
  readonly provider: ProviderKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly providerOptions: ProviderStartOptions | undefined;
  readonly credentialsFingerprintKey: Uint8Array;
}): boolean {
  return (
    input.binding.provider === input.provider &&
    providerInstanceIdFromBinding(input.binding) === input.providerInstanceId &&
    providerStartOptionsEqualForProvider(
      input.provider,
      input.credentialsFingerprintKey,
      {
        options: readPersistedProviderOptions(input.binding.runtimePayload),
        credentialsFingerprint: readPersistedCredentialsFingerprint(input.binding.runtimePayload),
      },
      input.providerOptions,
    )
  );
}

export function persistedContinuationMatchesLaunch(input: {
  readonly binding: ProviderRuntimeBinding;
  readonly provider: ProviderKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly providerOptions: ProviderStartOptions | undefined;
  readonly credentialsFingerprintKey: Uint8Array;
  readonly currentIdentity: string | undefined;
}): boolean {
  if (input.binding.provider !== input.provider) {
    return false;
  }
  const persistedIdentity = readPersistedContinuationIdentity(input.binding.runtimePayload);
  if (persistedIdentity !== undefined) {
    if (persistedIdentity === input.currentIdentity) {
      return input.provider !== "claudeAgent" || persistedLaunchMatchesExactly(input);
    }
    return (
      input.provider === "codex" &&
      codexSharedContinuationIdentityIsSafeMigration({
        persistedIdentity,
        currentIdentity: input.currentIdentity,
      })
    );
  }
  if (
    input.provider === "codex" &&
    parseCodexSharedContinuationIdentity(input.currentIdentity) !== undefined
  ) {
    return false;
  }
  return persistedLaunchMatchesExactly(input);
}

export function prepareContinuationIdentityForCompatibility(input: {
  readonly operation: string;
  readonly provider: ProviderKind;
  readonly providerOptions: ProviderStartOptions | undefined;
  readonly persistedIdentity: string | undefined;
  readonly explicitResume?: boolean;
  readonly codexImportHome?: string;
}) {
  return Effect.tryPromise({
    try: () =>
      input.explicitResume && !input.codexImportHome
        ? prepareProviderContinuationIdentityForExplicitResume(
            input.provider,
            input.providerOptions,
          )
        : prepareProviderContinuationIdentity(
            input.provider,
            input.providerOptions,
            input.persistedIdentity,
            input.codexImportHome,
          ),
    catch: (cause) =>
      toValidationError(
        input.operation,
        cause instanceof Error
          ? cause.message
          : "Provider continuation storage could not be prepared safely.",
        cause,
      ),
  });
}

export function incompatibleContinuationMessage(input: {
  readonly threadId: ThreadId;
  readonly previousProvider: string;
  readonly previousInstanceId: string;
  readonly nextProvider: ProviderKind;
  readonly nextInstanceId: string;
}): string {
  return `Cannot continue thread '${input.threadId}' from provider instance '${input.previousInstanceId}' (${input.previousProvider}) with '${input.nextInstanceId}' (${input.nextProvider}) because their native session storage is incompatible. Start a new thread or restore the original provider home.`;
}

export function readPersistedProviderInstanceId(
  runtimePayload: ProviderRuntimeBinding["runtimePayload"],
): string | undefined {
  if (!runtimePayload || typeof runtimePayload !== "object" || Array.isArray(runtimePayload)) {
    return undefined;
  }
  const raw =
    "providerInstanceId" in runtimePayload ? runtimePayload.providerInstanceId : undefined;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
}

// getBinding puts the default instance id on legacy rows, so only a non-default id proves an explicit instance binding.
export function bindingHasExplicitProviderInstance(input: {
  readonly binding: ProviderRuntimeBinding;
  readonly persistedPayloadProviderInstanceId: string | undefined;
  readonly persistedModelSelection: ModelSelection | undefined;
}): boolean {
  const defaultId = defaultInstanceIdForDriver(input.binding.provider);
  return (
    (input.binding.providerInstanceId !== undefined &&
      input.binding.providerInstanceId !== defaultId) ||
    (input.persistedPayloadProviderInstanceId !== undefined &&
      input.persistedPayloadProviderInstanceId !== defaultId) ||
    (input.persistedModelSelection !== undefined &&
      resolveModelSelectionInstanceId(input.persistedModelSelection) !== input.binding.provider)
  );
}

export function providerInstanceIdFromBinding(binding: ProviderRuntimeBinding): ProviderInstanceId {
  const persistedModelSelection = readPersistedModelSelection(binding.runtimePayload);
  return (
    binding.providerInstanceId ??
    readPersistedProviderInstanceId(binding.runtimePayload) ??
    (persistedModelSelection
      ? resolveModelSelectionInstanceId(persistedModelSelection)
      : binding.provider)
  );
}

export function readPersistedCwd(
  runtimePayload: ProviderRuntimeBinding["runtimePayload"],
): string | undefined {
  const rawCwd = runtimePayloadRecord(runtimePayload).cwd;
  if (typeof rawCwd !== "string") return undefined;
  const trimmed = rawCwd.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function modelSelectionForInstance(
  modelSelection: ModelSelection | undefined,
  instance: ResolvedProviderInstance,
): ModelSelection | undefined {
  return modelSelectionForRoute(modelSelection, instance.driver, instance.instanceId);
}

export function modelSelectionForRoute(
  modelSelection: ModelSelection | undefined,
  provider: ProviderKind,
  providerInstanceId: string,
): ModelSelection | undefined {
  if (modelSelection === undefined) {
    return undefined;
  }
  const shouldPreserveOptions = modelSelection.provider === provider;
  const { options: _options, ...modelSelectionWithoutOptions } = modelSelection;
  return {
    ...(shouldPreserveOptions ? modelSelection : modelSelectionWithoutOptions),
    provider,
    instanceId: providerInstanceId,
  } as ModelSelection;
}

export function sessionMatchesProviderInstance(
  session: ProviderSession,
  providerInstanceId: string,
  persistedProviderInstanceId?: string | undefined,
): boolean {
  const sessionProviderInstanceId = session.providerInstanceId ?? persistedProviderInstanceId;
  return (
    sessionProviderInstanceId === providerInstanceId ||
    (sessionProviderInstanceId === undefined && providerInstanceId === session.provider)
  );
}

export function providerKindConstraint(provider: string): {
  readonly provider?: ProviderKind | undefined;
} {
  return Schema.is(ProviderKind)(provider) ? { provider } : {};
}

export function validateModelSelectionMatchesRoute(input: {
  readonly operation: string;
  readonly modelSelection?: ModelSelection | undefined;
  readonly provider: ProviderKind;
  readonly providerInstanceId: string;
}): ProviderValidationError | undefined {
  const selection = input.modelSelection;
  if (!selection) {
    return undefined;
  }
  if (selection.instanceId !== undefined) {
    if (selection.instanceId !== input.providerInstanceId) {
      return toValidationError(
        input.operation,
        `Model selection instance '${selection.instanceId}' does not match routed provider instance '${input.providerInstanceId}'.`,
      );
    }
    return undefined;
  }
  if (selection.provider !== input.provider) {
    return toValidationError(
      input.operation,
      `Model selection provider '${selection.provider}' does not match routed provider '${input.provider}'.`,
    );
  }
  return undefined;
}

export function runtimePayloadRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function runtimeEventRetiredGatewayTurnAuthority(event: ProviderRuntimeEvent): boolean {
  return runtimePayloadRecord(event.raw?.payload)[AGENT_GATEWAY_TURN_AUTHORITY_RETIRED] === true;
}

/** The persisted rotation marker rides a terminal event that gates can drop after the bearer is fenced, so also ask the adapter. */
export function adapterReportsRetiredGatewayCredential<TError>(
  adapter: ProviderAdapterShape<TError>,
  threadId: ThreadId,
): Effect.Effect<boolean> {
  return adapter.agentGatewayCredentialRetired === undefined
    ? Effect.succeed(false)
    : adapter
        .agentGatewayCredentialRetired(threadId)
        .pipe(Effect.catch(() => Effect.succeed(false)));
}

export function runtimeStopControlReceipt(
  value: unknown,
): ProviderRuntimeStopControlReceipt | undefined {
  const raw = runtimePayloadRecord(runtimePayloadRecord(value).providerStopControlReceipt);
  if (
    typeof raw.controlRequestId !== "string" ||
    raw.controlRequestId.length === 0 ||
    !(
      raw.observedLifecycleGeneration === null ||
      typeof raw.observedLifecycleGeneration === "string"
    ) ||
    !(raw.turnId === null || typeof raw.turnId === "string") ||
    !(raw.providerThreadId === undefined || typeof raw.providerThreadId === "string") ||
    !(
      raw.retiredLifecycleGeneration === undefined ||
      typeof raw.retiredLifecycleGeneration === "string"
    )
  )
    return undefined;
  return {
    controlRequestId: raw.controlRequestId,
    observedLifecycleGeneration: raw.observedLifecycleGeneration,
    turnId: raw.turnId === null ? null : TurnId.makeUnsafe(raw.turnId),
    ...(raw.providerThreadId !== undefined ? { providerThreadId: raw.providerThreadId } : {}),
    ...(raw.retiredLifecycleGeneration !== undefined
      ? { retiredLifecycleGeneration: raw.retiredLifecycleGeneration }
      : {}),
  };
}

export function runtimeActiveTurnId(value: unknown): string | undefined {
  const activeTurnId = runtimePayloadRecord(value).activeTurnId;
  return typeof activeTurnId === "string" ? activeTurnId : undefined;
}

export function hasResumeCursor(value: unknown): boolean {
  return value !== null && value !== undefined;
}

/** Terminal events are the only stale-generation events processed; it also drives runtimeStatusForEvent, so keep interaction resolutions out. */
export function isTerminalRuntimeEvent(event: ProviderRuntimeEvent): boolean {
  return (
    event.type === "turn.completed" ||
    event.type === "turn.aborted" ||
    event.type === "session.exited" ||
    event.type === "runtime.error"
  );
}

export function isInteractionResolutionRuntimeEvent(event: ProviderRuntimeEvent): boolean {
  return event.type === "user-input.resolved" || event.type === "request.resolved";
}

export function isStaleSettlingRuntimeEvent(event: ProviderRuntimeEvent): boolean {
  return isTerminalRuntimeEvent(event) || isInteractionResolutionRuntimeEvent(event);
}

export function isSubagentChildRuntimeEvent(event: ProviderRuntimeEvent): boolean {
  const providerThreadId = event.providerRefs?.providerThreadId;
  const providerParentThreadId = event.providerRefs?.providerParentThreadId;
  return (
    providerThreadId !== undefined &&
    providerParentThreadId !== undefined &&
    providerThreadId !== providerParentThreadId
  );
}

export function runtimeStatusForEvent(
  event: ProviderRuntimeEvent,
  activeTurnId?: unknown,
): "running" | "stopped" | "error" {
  switch (event.type) {
    case "session.state.changed":
      if (event.payload.state === "stopped") return "stopped";
      return event.payload.state === "error" ? "error" : "running";
    case "thread.state.changed":
      if (event.payload.state === "error") return "error";
      if (event.payload.state === "archived" || event.payload.state === "closed") return "stopped";
      return event.payload.state === "compacted" &&
        event.turnId === undefined &&
        activeTurnId == null
        ? "stopped"
        : "running";
    case "session.exited":
    case "turn.completed":
    case "turn.aborted":
      // A completed turn can still carry a resume cursor, but it must not keep
      // the desktop app treating the provider process as active after restart.
      return "stopped";
    case "runtime.error":
      return "error";
    default:
      return "running";
  }
}

export function shouldRefreshResumeCursorForEvent(event: ProviderRuntimeEvent): boolean {
  return (
    event.type === "thread.started" ||
    event.type === "model.rerouted" ||
    (event.type === "thread.state.changed" &&
      event.payload.state === "compacted" &&
      event.turnId === undefined) ||
    event.type === "turn.tasks.updated" ||
    event.type === "turn.completed" ||
    event.type === "turn.aborted"
  );
}

export function runtimeLastErrorForEvent(event: ProviderRuntimeEvent): string | null | undefined {
  // A blank message must not become null, which means "clear the error" and would erase the failure being reported.
  if (event.type === "runtime.error")
    return nonEmptyTrimmed(event.payload.message) ?? "Provider runtime reported an error.";
  if (event.type === "session.state.changed")
    return event.payload.state === "error"
      ? (nonEmptyTrimmed(event.payload.reason) ?? "Session error")
      : null;
  if (event.type === "thread.state.changed")
    return event.payload.state === "error" ? "Thread error" : null;
  return event.type === "turn.started" ||
    event.type === "turn.completed" ||
    event.type === "turn.aborted" ||
    event.type === "session.exited"
    ? null
    : undefined;
}

export function targetedChildInterruptKey(
  threadId: ThreadId,
  turnId: TurnId,
  providerThreadId: string,
): string {
  return JSON.stringify([threadId, turnId, providerThreadId]);
}

export function isNativeClaudeCompaction(
  provider: ProviderKind,
  text: string | undefined,
): boolean {
  return provider === "claudeAgent" && /^\/compact(?:\s|$)/.test(text?.trim() ?? "");
}

export function startAdapterWithStaleSessionFallback(
  adapter: ProviderAdapterShape<ProviderAdapterError>,
  startInput: ResolvedProviderSessionStartInput,
  startSession = adapter.startSession,
) {
  return startSession(startInput).pipe(
    Effect.map((session) => ({ session, staleSessionFallbackOccurred: false })),
    Effect.catchIf(
      (error) =>
        hasResumeCursor(startInput.resumeCursor) &&
        isStaleNativeSessionLoadError(startInput.provider, error),
      (error) =>
        adapter.hasSession(startInput.threadId).pipe(
          Effect.flatMap((hasLiveSession) => {
            if (hasLiveSession) {
              return Effect.fail(error);
            }
            const { resumeCursor: _staleResumeCursor, ...freshStartInput } = startInput;
            return adapter
              .startSession(freshStartInput)
              .pipe(Effect.map((session) => ({ session, staleSessionFallbackOccurred: true })));
          }),
        ),
    ),
  );
}

export function resolveLaunchProviderInstance(
  serverSettings: ServerSettingsShape,
  input: {
    readonly operation: string;
    readonly provider?: ProviderSessionStartInput["provider"];
    readonly providerInstanceId?: string | undefined;
    readonly modelSelection?: ModelSelection | undefined;
    readonly providerOptions?: ProviderStartOptions | undefined;
    readonly providerOptionsPrecedence?: "instance" | "caller";
    readonly allowDisabled?: boolean;
  },
) {
  return Effect.gen(function* () {
    const explicitProvider = input.provider !== undefined;
    const provider = input.provider ?? input.modelSelection?.provider ?? "codex";
    const requestedInstanceId =
      input.providerInstanceId ??
      (input.modelSelection ? resolveModelSelectionInstanceId(input.modelSelection) : provider);
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError((cause) =>
        toValidationError(input.operation, "Failed to load provider instance settings.", cause),
      ),
    );
    const instance = resolveProviderInstance(settings, {
      instanceId: requestedInstanceId,
      ...providerKindConstraint(explicitProvider ? provider : ""),
    });
    if (!instance) {
      return yield* toValidationError(
        input.operation,
        `Unknown provider instance '${requestedInstanceId}'.`,
      );
    }
    if (explicitProvider && provider !== instance.driver) {
      return yield* toValidationError(
        input.operation,
        `Requested provider '${provider}' does not match provider instance '${instance.instanceId}' driver '${instance.driver}'.`,
      );
    }
    if (!instance.enabled && input.allowDisabled !== true) {
      return yield* toValidationError(
        input.operation,
        `Provider instance '${instance.displayName}' is disabled in Settings > Providers.`,
      );
    }
    const selectionHasExplicitInstance = input.modelSelection?.instanceId !== undefined;
    if (
      input.modelSelection &&
      input.modelSelection.provider !== instance.driver &&
      !selectionHasExplicitInstance
    ) {
      return yield* toValidationError(
        input.operation,
        `Model selection provider '${input.modelSelection.provider}' does not match provider instance '${instance.instanceId}' driver '${instance.driver}'.`,
      );
    }
    const configuredOptions = providerStartOptionsFromInstance(instance);
    return {
      instance,
      compactionOptions:
        settings.backgroundCompactionEnabled &&
        (instance.driver === "codex" || instance.driver === "claudeAgent")
          ? { backgroundCompactionEnabled: true }
          : {},
      modelSelection: modelSelectionForInstance(input.modelSelection, instance),
      // Pi loads an SDK in-process. Session input, including old bindings, cannot select it.
      providerOptions:
        instance.driver === "pi"
          ? configuredOptions
          : input.providerOptionsPrecedence === "caller"
            ? mergeProviderStartOptions(configuredOptions, input.providerOptions)
            : mergeProviderStartOptions(input.providerOptions, configuredOptions),
    } as const;
  });
}

export function stopControlForBinding(input: {
  readonly binding: ProviderRuntimeBinding;
  readonly generation: string | null;
  readonly expectedLifecycleGeneration?: string | null | undefined;
  readonly controlRequestId?: string | undefined;
  readonly providerThreadId?: string | undefined;
  readonly turnId?: string | undefined;
  readonly operation: "ProviderService.interruptTurn" | "ProviderService.stopRuntimeSession";
}) {
  return Effect.gen(function* () {
    const previous = runtimeStopControlReceipt(input.binding.runtimePayload);
    const pinned =
      input.controlRequestId !== undefined && previous?.controlRequestId === input.controlRequestId
        ? previous
        : undefined;
    const expected = pinned
      ? (pinned.retiredLifecycleGeneration ?? pinned.observedLifecycleGeneration)
      : input.expectedLifecycleGeneration;
    const active = runtimeActiveTurnId(input.binding.runtimePayload);
    if (
      (expected !== undefined && expected !== input.generation) ||
      (pinned &&
        (pinned.providerThreadId !== input.providerThreadId ||
          (input.providerThreadId === undefined &&
            active !== undefined &&
            active !== pinned.turnId) ||
          (input.providerThreadId !== undefined &&
            input.turnId !== undefined &&
            input.turnId !== pinned.turnId)))
    ) {
      return yield* new ProviderValidationError({
        operation: input.operation,
        issue: "The provider runtime or turn changed after Stop was requested.",
        reason: "stale-interaction",
      });
    }
    if (input.controlRequestId === undefined) return undefined;
    return (
      pinned ?? {
        controlRequestId: input.controlRequestId,
        observedLifecycleGeneration: input.generation,
        turnId: input.turnId === undefined ? null : TurnId.makeUnsafe(input.turnId),
        ...(input.providerThreadId !== undefined
          ? { providerThreadId: input.providerThreadId }
          : {}),
      }
    );
  });
}
