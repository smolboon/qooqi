// FILE: wsVoiceAndVaultsRpc.ts
// Purpose: Owner-only, beta-gated WebSocket RPC handlers for offline voice dictation,
//          external password vaults (metadata-only summaries), safe skills installer
//          lifecycle, and provider failover pool status. Zero raw secrets ever serialized.
// Layer: Server RPC handlers

import {
  ExternalVaultsListItemsInput,
  ExternalVaultsListItemsResult,
  ProviderFailoverStatusInput,
  ProviderFailoverStatusResult,
  SkillsInstallerListInput,
  SkillsInstallerListResult,
  SkillsInstallerSetEnabledInput,
  SkillsInstallerSetEnabledResult,
  SkillsInstallerUninstallInput,
  SkillsInstallerUninstallResult,
  SkillsInstallerVerifyInput,
  SkillsInstallerVerifyResult,
  VoiceDictationHealthInput,
  VoiceDictationHealthResult,
  VoiceDictationListModelsInput,
  VoiceDictationListModelsResult,
  WS_METHODS,
  WsRpcError,
  type ExternalVaultItemSummary,
  type FailoverAuditEvent,
  type LocalVoiceModelManifest,
  type ProviderAccountPoolConfig,
  type SkillsInstallerLockEntry,
  type VoiceDictationCloudProviderConfig,
  type VoiceDictationConfig,
  type VoiceDictationProviderHealth,
  type VoiceDictationStatusSnapshot,
} from "@qooqi/contracts";
import {
  BETA_ONLY_FEATURES,
  EXTERNAL_PASSWORD_VAULTS_BETA_FEATURE,
  OFFLINE_VOICE_DICTATION_BETA_FEATURE,
  PROVIDER_ACCOUNT_POOLS_BETA_FEATURE,
  isBetaFeatureEnabled,
} from "@qooqi/shared/betaFeatures";
import type { QooqiDesktopFlavor } from "@qooqi/shared/desktopIdentity";
import { Effect } from "effect";
import * as Rpc from "effect/unstable/rpc/Rpc";
import * as RpcGroup from "effect/unstable/rpc/RpcGroup";

import { SERVER_DESKTOP_FLAVOR } from "./betaFeatureGate";
import {
  ExternalPasswordVaultError,
  scrubVaultDiagnosticText,
} from "./externalPasswordVaults/errors";
import type { ExternalPasswordVaultServiceShape } from "./externalPasswordVaults/Services/ExternalPasswordVaultService";
import {
  ProviderFailoverError,
  type ProviderFailoverServiceShape,
} from "./providerFailover/Services/ProviderFailoverService";
import { redactRegisteredSecrets } from "./secrets/runtimeSecretRedaction";
import type { SkillsInstallerServiceShape } from "./skillsInstaller/Services/SkillsInstallerService";
import {
  SkillsInstallerError,
  type SkillVerificationResult,
  type SkillsLockEntry,
} from "./skillsInstaller/skillsInstallerSchema";
import { VoiceDictationError } from "./voiceDictation/errors";
import type { VoiceDictationServiceShape } from "./voiceDictation/Services/VoiceDictationService";
import { requireWsOwnerSession } from "./wsOwnerAuthorization";

const SKILLS_INSTALLER_FEATURE_KEY = "skillsInstaller";
const DEFAULT_FAILOVER_AUDIT_LIMIT = 50;
const MAX_FAILOVER_AUDIT_LIMIT = 500;

export const WsVoiceDictationHealthRpc = Rpc.make(WS_METHODS.voiceDictationHealth, {
  payload: VoiceDictationHealthInput,
  success: VoiceDictationHealthResult,
  error: WsRpcError,
});

export const WsVoiceDictationListModelsRpc = Rpc.make(WS_METHODS.voiceDictationListModels, {
  payload: VoiceDictationListModelsInput,
  success: VoiceDictationListModelsResult,
  error: WsRpcError,
});

export const WsExternalVaultsListItemsRpc = Rpc.make(WS_METHODS.externalVaultsListItems, {
  payload: ExternalVaultsListItemsInput,
  success: ExternalVaultsListItemsResult,
  error: WsRpcError,
});

export const WsSkillsInstallerListRpc = Rpc.make(WS_METHODS.skillsInstallerList, {
  payload: SkillsInstallerListInput,
  success: SkillsInstallerListResult,
  error: WsRpcError,
});

export const WsSkillsInstallerVerifyRpc = Rpc.make(WS_METHODS.skillsInstallerVerify, {
  payload: SkillsInstallerVerifyInput,
  success: SkillsInstallerVerifyResult,
  error: WsRpcError,
});

export const WsSkillsInstallerSetEnabledRpc = Rpc.make(WS_METHODS.skillsInstallerSetEnabled, {
  payload: SkillsInstallerSetEnabledInput,
  success: SkillsInstallerSetEnabledResult,
  error: WsRpcError,
});

export const WsSkillsInstallerUninstallRpc = Rpc.make(WS_METHODS.skillsInstallerUninstall, {
  payload: SkillsInstallerUninstallInput,
  success: SkillsInstallerUninstallResult,
  error: WsRpcError,
});

export const WsProviderFailoverStatusRpc = Rpc.make(WS_METHODS.providerFailoverStatus, {
  payload: ProviderFailoverStatusInput,
  success: ProviderFailoverStatusResult,
  error: WsRpcError,
});

export const WsVoiceAndVaultsRpcGroup = RpcGroup.make(
  WsVoiceDictationHealthRpc,
  WsVoiceDictationListModelsRpc,
  WsExternalVaultsListItemsRpc,
  WsSkillsInstallerListRpc,
  WsSkillsInstallerVerifyRpc,
  WsSkillsInstallerSetEnabledRpc,
  WsSkillsInstallerUninstallRpc,
  WsProviderFailoverStatusRpc,
);

export interface VoiceAndVaultsRpcHandlerDeps {
  readonly voiceDictation?: VoiceDictationServiceShape | undefined;
  readonly externalVaults?: ExternalPasswordVaultServiceShape | undefined;
  readonly skillsInstaller?: SkillsInstallerServiceShape | undefined;
  readonly providerFailover?: ProviderFailoverServiceShape | undefined;
  readonly desktopFlavor?: QooqiDesktopFlavor | "unknown" | undefined;
  readonly isFeatureEnabled?: ((feature: string) => boolean) | undefined;
  readonly toRpcError?: ((cause: unknown, fallbackMessage: string) => WsRpcError) | undefined;
}

function featureDisabledError(feature: string): WsRpcError {
  return new WsRpcError({
    message: `Feature "${feature}" is unavailable on this server build.`,
    code: "FEATURE_DISABLED",
    retryable: false,
  });
}

function serviceUnavailableError(label: string): WsRpcError {
  return new WsRpcError({
    message: `${label} service is not available on this server.`,
    code: "SERVICE_UNAVAILABLE",
    retryable: false,
  });
}

function projectCloudProviderConfig(
  cfg: VoiceDictationCloudProviderConfig | undefined,
): VoiceDictationCloudProviderConfig | undefined {
  if (!cfg) return undefined;
  return {
    enabled: cfg.enabled,
    ...(cfg.model !== undefined ? { model: cfg.model } : {}),
    ...(cfg.credentialConfigured !== undefined
      ? { credentialConfigured: cfg.credentialConfigured }
      : {}),
    ...(cfg.credentialFingerprint !== undefined
      ? { credentialFingerprint: cfg.credentialFingerprint }
      : {}),
  };
}

function projectVoiceConfig(config: VoiceDictationConfig): VoiceDictationConfig {
  const openai = projectCloudProviderConfig(config.cloudProviders?.openai);
  const groq = projectCloudProviderConfig(config.cloudProviders?.groq);
  const elevenlabs = projectCloudProviderConfig(config.cloudProviders?.elevenlabs);
  return {
    enabled: config.enabled,
    providerOrder: [...config.providerOrder],
    localModelId: config.localModelId,
    enableVad: config.enableVad,
    utteranceTimeoutMs: config.utteranceTimeoutMs,
    idleUnloadMs: config.idleUnloadMs,
    ...(config.defaultLanguage !== undefined ? { defaultLanguage: config.defaultLanguage } : {}),
    allowLegacyCodexFallback: config.allowLegacyCodexFallback,
    ...(openai !== undefined || groq !== undefined || elevenlabs !== undefined
      ? {
          cloudProviders: {
            ...(openai !== undefined ? { openai } : {}),
            ...(groq !== undefined ? { groq } : {}),
            ...(elevenlabs !== undefined ? { elevenlabs } : {}),
          },
        }
      : {}),
  };
}

function projectVoiceProviderHealth(
  provider: VoiceDictationProviderHealth,
): VoiceDictationProviderHealth {
  return {
    provider: provider.provider,
    state: provider.state,
    configured: provider.configured,
    available: provider.available,
    ...(provider.credentialFingerprint !== undefined
      ? { credentialFingerprint: provider.credentialFingerprint }
      : {}),
    ...(provider.activeModelId !== undefined ? { activeModelId: provider.activeModelId } : {}),
    ...(provider.workerRunning !== undefined ? { workerRunning: provider.workerRunning } : {}),
    ...(provider.workerPid !== undefined ? { workerPid: provider.workerPid } : {}),
    ...(provider.lastUsedAt !== undefined ? { lastUsedAt: provider.lastUsedAt } : {}),
    ...(provider.lastError !== undefined
      ? {
          lastError:
            provider.lastError === null
              ? null
              : redactRegisteredSecrets(provider.lastError, "[redacted]"),
        }
      : {}),
    checkedAt: provider.checkedAt,
  };
}

function projectVoiceStatusSnapshot(
  snapshot: VoiceDictationStatusSnapshot,
): VoiceDictationStatusSnapshot {
  return {
    featureEnabled: snapshot.featureEnabled,
    config: projectVoiceConfig(snapshot.config),
    providers: snapshot.providers.map(projectVoiceProviderHealth),
    installedModels: [...snapshot.installedModels],
    capturedAt: snapshot.capturedAt,
  };
}

function projectVoiceModelManifest(manifest: LocalVoiceModelManifest): LocalVoiceModelManifest {
  return {
    modelId: manifest.modelId,
    displayName: manifest.displayName,
    role: manifest.role,
    license: manifest.license,
    version: manifest.version,
    supportedLanguages: [...manifest.supportedLanguages],
    sampleRateHz: manifest.sampleRateHz,
    totalMaxBytes: manifest.totalMaxBytes,
    artifacts: manifest.artifacts.map((artifact) => ({
      fileName: artifact.fileName,
      url: artifact.url,
      sha256: artifact.sha256,
      ...(artifact.expectedBytes !== undefined ? { expectedBytes: artifact.expectedBytes } : {}),
      maxBytes: artifact.maxBytes,
    })),
  };
}

/** Strictly metadata-only projection: zero passwords, TOTP codes, notes, or secret fields. */
function projectVaultItemSummary(item: ExternalVaultItemSummary): ExternalVaultItemSummary {
  return {
    itemId: item.itemId,
    title: item.title,
    usernameHint: item.usernameHint,
    origins: [...item.origins],
    provider: item.provider,
  };
}

function projectSkillLockEntry(entry: SkillsLockEntry): SkillsInstallerLockEntry {
  return {
    skillId: entry.skillId,
    source: entry.source,
    sha256: entry.sha256,
    enabled: entry.enabled,
    installedAt: entry.installedAt,
    fileCount: entry.fileCount,
    totalBytes: entry.totalBytes,
  };
}

function projectSkillVerification(result: SkillVerificationResult): SkillsInstallerVerifyResult {
  if (result.valid) {
    return {
      valid: true,
      skillId: result.skillId,
      entry: projectSkillLockEntry(result.entry),
      computedSha256: result.computedSha256,
      fileCount: result.fileCount,
      totalBytes: result.totalBytes,
    };
  }
  return {
    valid: false,
    skillId: result.skillId,
    reason: result.reason,
    code: result.code,
    message: redactRegisteredSecrets(result.message, "[redacted]"),
    ...(result.expectedSha256 !== undefined ? { expectedSha256: result.expectedSha256 } : {}),
    ...(result.actualSha256 !== undefined ? { actualSha256: result.actualSha256 } : {}),
  };
}

function projectFailoverPool(pool: ProviderAccountPoolConfig): ProviderAccountPoolConfig {
  return {
    poolId: pool.poolId,
    provider: pool.provider,
    strategy: pool.strategy,
    spreadHysteresisRatio: pool.spreadHysteresisRatio,
    minRemainingQuotaPercent: pool.minRemainingQuotaPercent,
    members: pool.members.map((member) => ({
      accountId: member.accountId,
      instanceId: member.instanceId,
      priority: member.priority,
      enabled: member.enabled,
      ...(member.weight !== undefined ? { weight: member.weight } : {}),
    })),
  };
}

function projectFailoverAuditEvent(event: FailoverAuditEvent): FailoverAuditEvent {
  return {
    eventId: event.eventId,
    timestamp: event.timestamp,
    ...(event.threadId !== undefined ? { threadId: event.threadId } : {}),
    ...(event.turnId !== undefined ? { turnId: event.turnId } : {}),
    ...(event.poolId !== undefined ? { poolId: event.poolId } : {}),
    ...(event.strategy !== undefined ? { strategy: event.strategy } : {}),
    turnPhase: event.turnPhase,
    trigger: event.trigger,
    decisionKind: event.decisionKind,
    ...(event.fromTarget !== undefined ? { fromTarget: event.fromTarget } : {}),
    ...(event.toTarget !== undefined ? { toTarget: event.toTarget } : {}),
    ...(event.earliestResetAt !== undefined ? { earliestResetAt: event.earliestResetAt } : {}),
    ...(event.returnToPrimaryAt !== undefined
      ? { returnToPrimaryAt: event.returnToPrimaryAt }
      : {}),
    attemptCount: event.attemptCount,
    betaGated: event.betaGated,
    reasonCode: event.reasonCode,
    reasonMessage: redactRegisteredSecrets(event.reasonMessage, "[redacted]"),
  };
}

function mapDomainError(
  cause: unknown,
  fallbackMessage: string,
  toRpcError?: (cause: unknown, fallbackMessage: string) => WsRpcError,
): WsRpcError {
  if (cause instanceof WsRpcError) {
    const redacted = redactRegisteredSecrets(cause.message, "[redacted]");
    if (redacted === cause.message) {
      return cause;
    }
    return new WsRpcError({
      message: redacted,
      ...(cause.code !== undefined ? { code: cause.code } : {}),
      ...(cause.retryable !== undefined ? { retryable: cause.retryable } : {}),
      ...(cause.retryAfterMs !== undefined ? { retryAfterMs: cause.retryAfterMs } : {}),
    });
  }
  if (cause instanceof VoiceDictationError) {
    return new WsRpcError({
      message: redactRegisteredSecrets(cause.message, "[redacted]"),
      code: cause.code,
      retryable: cause.retryable === true,
    });
  }
  if (cause instanceof ExternalPasswordVaultError) {
    return new WsRpcError({
      message: scrubVaultDiagnosticText(cause.message),
      code: cause.code,
      retryable: cause.code === "CLI_TIMEOUT",
    });
  }
  if (cause instanceof SkillsInstallerError) {
    return new WsRpcError({
      message: redactRegisteredSecrets(cause.message, "[redacted]"),
      code: cause.code,
      retryable: false,
    });
  }
  if (cause instanceof ProviderFailoverError) {
    return new WsRpcError({
      message: redactRegisteredSecrets(cause.message, "[redacted]"),
      code: cause.code,
      retryable: false,
    });
  }
  if (toRpcError) {
    const mapped = toRpcError(cause, fallbackMessage);
    return new WsRpcError({
      message: redactRegisteredSecrets(mapped.message, "[redacted]"),
      ...(mapped.code !== undefined ? { code: mapped.code } : {}),
      ...(mapped.retryable !== undefined ? { retryable: mapped.retryable } : {}),
    });
  }
  return new WsRpcError({
    message: redactRegisteredSecrets(
      cause instanceof Error && cause.message.length > 0 ? cause.message : fallbackMessage,
      "[redacted]",
    ),
  });
}

export function makeVoiceAndVaultsRpcHandlers({
  voiceDictation,
  externalVaults,
  skillsInstaller,
  providerFailover,
  desktopFlavor,
  isFeatureEnabled,
  toRpcError,
}: VoiceAndVaultsRpcHandlerDeps = {}) {
  const effectiveFlavor = desktopFlavor ?? SERVER_DESKTOP_FLAVOR;

  const isBetaKeyAllowed = (feature: string, serviceEnabled: boolean | undefined): boolean => {
    const allowed =
      isFeatureEnabled !== undefined
        ? isFeatureEnabled(feature)
        : isBetaFeatureEnabled(feature, effectiveFlavor);
    if (!allowed) {
      return false;
    }
    if (serviceEnabled === false) {
      return false;
    }
    return true;
  };

  // Skills installer RPCs are strictly refused on Stable (`production`) and whenever
  // pre-release `BETA_ONLY_FEATURES` are turned off.
  const isSkillsInstallerAllowed = (): boolean => {
    if (effectiveFlavor === "production") {
      return false;
    }
    if (isFeatureEnabled !== undefined) {
      return (
        isFeatureEnabled(SKILLS_INSTALLER_FEATURE_KEY) &&
        BETA_ONLY_FEATURES.some((feature) => isFeatureEnabled(feature))
      );
    }
    return true;
  };

  const runVoiceOp = <A>(
    make: (service: VoiceDictationServiceShape) => Effect.Effect<A, VoiceDictationError>,
    fallbackMessage: string,
  ) =>
    requireWsOwnerSession.pipe(
      Effect.andThen(
        Effect.suspend((): Effect.Effect<A, VoiceDictationError | WsRpcError> => {
          if (!isBetaKeyAllowed(OFFLINE_VOICE_DICTATION_BETA_FEATURE, voiceDictation?.enabled)) {
            return Effect.fail(featureDisabledError(OFFLINE_VOICE_DICTATION_BETA_FEATURE));
          }
          if (!voiceDictation) {
            return Effect.fail(serviceUnavailableError("Voice dictation"));
          }
          return make(voiceDictation);
        }),
      ),
      Effect.mapError((cause) => mapDomainError(cause, fallbackMessage, toRpcError)),
    );

  const runVaultOp = <A>(
    make: (
      service: ExternalPasswordVaultServiceShape,
    ) => Effect.Effect<A, ExternalPasswordVaultError>,
    fallbackMessage: string,
  ) =>
    requireWsOwnerSession.pipe(
      Effect.andThen(
        Effect.suspend((): Effect.Effect<A, ExternalPasswordVaultError | WsRpcError> => {
          if (!isBetaKeyAllowed(EXTERNAL_PASSWORD_VAULTS_BETA_FEATURE, externalVaults?.enabled)) {
            return Effect.fail(featureDisabledError(EXTERNAL_PASSWORD_VAULTS_BETA_FEATURE));
          }
          if (!externalVaults) {
            return Effect.fail(serviceUnavailableError("External password vaults"));
          }
          return make(externalVaults);
        }),
      ),
      Effect.mapError((cause) => mapDomainError(cause, fallbackMessage, toRpcError)),
    );

  const runSkillsOp = <A>(
    make: (service: SkillsInstallerServiceShape) => Effect.Effect<A, SkillsInstallerError>,
    fallbackMessage: string,
  ) =>
    requireWsOwnerSession.pipe(
      Effect.andThen(
        Effect.suspend((): Effect.Effect<A, SkillsInstallerError | WsRpcError> => {
          if (!isSkillsInstallerAllowed()) {
            return Effect.fail(featureDisabledError(SKILLS_INSTALLER_FEATURE_KEY));
          }
          if (!skillsInstaller) {
            return Effect.fail(serviceUnavailableError("Skills installer"));
          }
          return make(skillsInstaller);
        }),
      ),
      Effect.mapError((cause) => mapDomainError(cause, fallbackMessage, toRpcError)),
    );

  const runFailoverOp = <A>(
    make: (service: ProviderFailoverServiceShape) => Effect.Effect<A, ProviderFailoverError>,
    fallbackMessage: string,
  ) =>
    requireWsOwnerSession.pipe(
      Effect.andThen(
        Effect.suspend((): Effect.Effect<A, ProviderFailoverError | WsRpcError> => {
          if (!isBetaKeyAllowed(PROVIDER_ACCOUNT_POOLS_BETA_FEATURE, providerFailover?.enabled)) {
            return Effect.fail(featureDisabledError(PROVIDER_ACCOUNT_POOLS_BETA_FEATURE));
          }
          if (!providerFailover) {
            return Effect.fail(serviceUnavailableError("Provider failover"));
          }
          return make(providerFailover);
        }),
      ),
      Effect.mapError((cause) => mapDomainError(cause, fallbackMessage, toRpcError)),
    );

  return {
    [WS_METHODS.voiceDictationHealth]: () =>
      runVoiceOp(
        (service) => service.getStatusSnapshot().pipe(Effect.map(projectVoiceStatusSnapshot)),
        "Failed to read voice dictation health.",
      ),

    [WS_METHODS.voiceDictationListModels]: () =>
      runVoiceOp(
        (service) =>
          Effect.all([service.listModelCatalog(), service.listInstalledModels()]).pipe(
            Effect.map(
              ([models, installedModels]): VoiceDictationListModelsResult => ({
                models: models.map(projectVoiceModelManifest),
                installedModels: [...installedModels],
              }),
            ),
          ),
        "Failed to list voice dictation models.",
      ),

    [WS_METHODS.externalVaultsListItems]: (input: ExternalVaultsListItemsInput) =>
      runVaultOp(
        (service) =>
          (input.targetOrigin !== undefined
            ? service.listItemsForOrigin(input.config, input.targetOrigin)
            : service.listItems(input.config)
          ).pipe(
            Effect.map(
              (items): ExternalVaultsListItemsResult => ({
                items: items.map(projectVaultItemSummary),
              }),
            ),
          ),
        "Failed to list external vault items.",
      ),

    [WS_METHODS.skillsInstallerList]: () =>
      runSkillsOp(
        (service) =>
          service.listInstalledSkills().pipe(
            Effect.map(
              (skills): SkillsInstallerListResult => ({
                skills: skills.map(projectSkillLockEntry),
              }),
            ),
          ),
        "Failed to list installed skills.",
      ),

    [WS_METHODS.skillsInstallerVerify]: (input: SkillsInstallerVerifyInput) =>
      runSkillsOp(
        (service) =>
          service.verifyInstalledSkill(input.skillId).pipe(Effect.map(projectSkillVerification)),
        "Failed to verify installed skill.",
      ),

    [WS_METHODS.skillsInstallerSetEnabled]: (input: SkillsInstallerSetEnabledInput) =>
      runSkillsOp(
        (service) =>
          service.setSkillEnabled(input.skillId, input.enabled).pipe(
            Effect.map(
              (skill): SkillsInstallerSetEnabledResult => ({
                skill: projectSkillLockEntry(skill),
              }),
            ),
          ),
        "Failed to update installed skill enabled state.",
      ),

    [WS_METHODS.skillsInstallerUninstall]: (input: SkillsInstallerUninstallInput) =>
      runSkillsOp(
        (service) =>
          service.uninstallSkill(input.skillId).pipe(
            Effect.map(
              (result): SkillsInstallerUninstallResult => ({
                skillId: result.skillId,
                removed: result.removed,
              }),
            ),
          ),
        "Failed to uninstall skill.",
      ),

    [WS_METHODS.providerFailoverStatus]: (input: ProviderFailoverStatusInput) =>
      runFailoverOp((service) => {
        const requestedLimit = input.auditLimit ?? DEFAULT_FAILOVER_AUDIT_LIMIT;
        const boundedLimit =
          Number.isFinite(requestedLimit) && requestedLimit > 0
            ? Math.min(Math.trunc(requestedLimit), MAX_FAILOVER_AUDIT_LIMIT)
            : DEFAULT_FAILOVER_AUDIT_LIMIT;
        return Effect.all([service.listPools(), service.getAuditEvents(boundedLimit)]).pipe(
          Effect.map(
            ([pools, auditEvents]): ProviderFailoverStatusResult => ({
              featureEnabled: service.enabled,
              pools: pools.map(projectFailoverPool),
              recentAuditEvents: auditEvents.map(projectFailoverAuditEvent),
            }),
          ),
        );
      }, "Failed to read provider failover status."),
  };
}
