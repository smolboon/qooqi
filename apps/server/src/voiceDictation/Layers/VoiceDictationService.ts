// FILE: VoiceDictationService.ts
// Purpose: Scoped Effect Layer implementing Qooqi's decoupled offline voice
//          dictation orchestrator (`local-sherpa-onnx` -> cloud fallback ->
//          optional legacy fallback), authoritatively gated by
//          `isBetaFeatureEnabled("offlineVoiceDictation", flavor)`.
// Layer: Server voice dictation service implementation

import path from "node:path";

import {
  CLOUD_VOICE_DICTATION_PROVIDER_KINDS,
  SERVER_VOICE_TRANSCRIPTION_MAX_AUDIO_BYTES,
  SERVER_VOICE_TRANSCRIPTION_MAX_CLIP_DURATION_MS,
  VOICE_DICTATION_PROVIDER_KINDS,
  VOICE_MODELS_DIR_NAME,
  VoiceDictationConfig,
  VoiceDictationRequest,
  type CloudVoiceDictationProviderKind,
  type LocalVoiceModelId,
  type LocalVoiceModelManifest,
  type VoiceDictationAttemptSummary,
  type VoiceDictationProviderHealth,
  type VoiceDictationProviderKind,
  type VoiceDictationResult,
  type VoiceDictationStatusSnapshot,
} from "@qooqi/contracts";
import {
  OFFLINE_VOICE_DICTATION_BETA_FEATURE,
  isBetaFeatureEnabled,
} from "@qooqi/shared/betaFeatures";
import type { QooqiDesktopFlavor } from "@qooqi/shared/desktopIdentity";
import { Effect, Layer, Schema } from "effect";

import { isServerBetaFeatureEnabled } from "../../betaFeatureGate.ts";
import { ServerConfig } from "../../config.ts";
import {
  VOICE_UPLOAD_CAPACITY_ERROR_MESSAGE,
  VoiceUploadAdmissionGate,
} from "../../voiceUploadAdmission.ts";
import { decodeAndValidateVoiceAudio } from "../audioValidation.ts";
import {
  CLOUD_PROVIDER_ENDPOINTS,
  VoiceDictationCredentialStore,
  transcribeWithCloudProvider,
  type VoiceDictationFetch,
} from "../cloudTranscriptionProviders.ts";
import { VoiceDictationError } from "../errors.ts";
import {
  VoiceModelManager,
  type ResolveHostAddresses,
  type VoiceModelFetch,
} from "../modelCatalog.ts";
import { redactVoiceErrorMessage } from "../redaction.ts";
import { SherpaOnnxWorkerHost, type SherpaOnnxWorkerHostOptions } from "../sherpaOnnxWorkerHost.ts";
import {
  readVoicePrivateJsonFile,
  resolveVoiceModelsRootDir,
  writeVoicePrivateJsonFile,
} from "../voiceModelsPaths.ts";
import {
  VoiceDictationService,
  type LegacyCodexVoiceTranscriber,
  type VoiceDictationServiceShape,
} from "../Services/VoiceDictationService.ts";

export const VOICE_DICTATION_CONFIG_FILE = "config.json";
const MAX_CONCURRENT_VOICE_DICTATIONS = 2;

export interface MakeVoiceDictationServiceOptions {
  /** Override Qooqi home directory (resolves `<qooqiHome>/userdata/voice-models`). */
  readonly qooqiHome?: string | undefined;
  /** Override exact voice-models root directory. Takes precedence over `qooqiHome`. */
  readonly rootDir?: string | undefined;
  /** Explicit desktop flavor override evaluated against `isBetaFeatureEnabled("offlineVoiceDictation", flavor)`. */
  readonly desktopFlavor?: QooqiDesktopFlavor | "unknown" | undefined;
  /** Explicit feature gate override; defaults to beta-feature evaluation. */
  readonly enabled?: boolean | undefined;
  /** Initial default config overrides before disk persistence. */
  readonly initialConfig?: Partial<VoiceDictationConfig> | undefined;
  /** Injectable cloud transcription fetch implementation. */
  readonly cloudFetchImpl?: VoiceDictationFetch | undefined;
  /** Injectable model catalog override (for deterministic tests). */
  readonly modelCatalog?: Readonly<Record<LocalVoiceModelId, LocalVoiceModelManifest>> | undefined;
  /** Injectable model download fetch implementation. */
  readonly modelFetchImpl?: VoiceModelFetch | undefined;
  /** Injectable DNS resolver for model download public-IP verification. */
  readonly resolveModelHostAddresses?: ResolveHostAddresses | undefined;
  /** Options forwarded to the isolated `sherpa-onnx` child worker host. */
  readonly workerOptions?: SherpaOnnxWorkerHostOptions | undefined;
  /** Optional legacy ChatGPT/Codex transcriber callback (opt-in via `allowLegacyCodexFallback`). */
  readonly legacyTranscriber?: LegacyCodexVoiceTranscriber | undefined;
  /** Optional dynamic cloud API key lookup fallback (checked only when 0600 store has no key). */
  readonly resolveCloudApiKey?:
    | ((provider: CloudVoiceDictationProviderKind) => Promise<string | null>)
    | undefined;
  /** Optional bounded admission gate override (defaults to 2 concurrent utterances). */
  readonly admissionGate?: VoiceUploadAdmissionGate | undefined;
  /** Injectable wall-clock timestamp provider (ms). */
  readonly now?: (() => number) | undefined;
  /** Platform override for POSIX permission enforcement. */
  readonly platform?: NodeJS.Platform | undefined;
}

interface ProviderRuntimeTelemetry {
  lastUsedAt: string | null;
  lastError: string | null;
}

function disabledFailure(): Effect.Effect<never, VoiceDictationError> {
  return Effect.fail(
    new VoiceDictationError({
      code: "FEATURE_DISABLED",
      message: "Offline voice dictation is not enabled on this server build.",
    }),
  );
}

function toVoiceDictationError(cause: unknown): VoiceDictationError {
  if (cause instanceof VoiceDictationError) return cause;
  return new VoiceDictationError({
    code: "STORAGE_ERROR",
    message: redactVoiceErrorMessage(cause),
  });
}

function decodeConfigOrFail(raw: unknown): VoiceDictationConfig {
  try {
    return Schema.decodeUnknownSync(VoiceDictationConfig)(raw);
  } catch (error) {
    throw new VoiceDictationError({
      code: "INVALID_CONFIG",
      message: `Invalid voice dictation configuration: ${redactVoiceErrorMessage(error)}`,
    });
  }
}

function decodeRequestOrFail(raw: unknown): VoiceDictationRequest {
  try {
    return Schema.decodeUnknownSync(VoiceDictationRequest)(raw);
  } catch (error) {
    throw new VoiceDictationError({
      code: "INVALID_AUDIO",
      message: `Invalid voice dictation request: ${redactVoiceErrorMessage(error)}`,
    });
  }
}

function buildDisabledHealthSnapshot(nowIso: string): readonly VoiceDictationProviderHealth[] {
  return VOICE_DICTATION_PROVIDER_KINDS.map((provider) => ({
    provider,
    state: "disabled" as const,
    configured: false,
    available: false,
    checkedAt: nowIso,
  }));
}

function resolveCandidateProviders(
  config: VoiceDictationConfig,
  request: VoiceDictationRequest,
): readonly VoiceDictationProviderKind[] {
  if (request.preferredProvider) {
    if (request.allowFallback === false) {
      return [request.preferredProvider];
    }
    return [
      request.preferredProvider,
      ...config.providerOrder.filter((provider) => provider !== request.preferredProvider),
    ];
  }
  if (request.allowFallback === false) {
    return [config.providerOrder[0]!];
  }
  return config.providerOrder;
}

const buildScopedVoiceDictationService = (
  rootDir: string,
  options: MakeVoiceDictationServiceOptions,
) =>
  Effect.gen(function* () {
    const enabled =
      options.enabled !== undefined
        ? options.enabled
        : options.desktopFlavor !== undefined
          ? isBetaFeatureEnabled(OFFLINE_VOICE_DICTATION_BETA_FEATURE, options.desktopFlavor)
          : isServerBetaFeatureEnabled(OFFLINE_VOICE_DICTATION_BETA_FEATURE);
    const now = options.now ?? (() => Date.now());
    const platform = options.platform ?? process.platform;

    // On Stable builds (`enabled === false`), construct zero stores, zero model
    // managers, zero worker hosts, zero timers, and perform zero disk/network/process I/O.
    if (!enabled) {
      const disabledConfig = decodeConfigOrFail({
        ...options.initialConfig,
        enabled: false,
      });
      return {
        enabled: false,
        rootDir,
        transcribe: () => disabledFailure(),
        getConfig: () => disabledFailure(),
        updateConfig: () => disabledFailure(),
        setCloudProviderApiKey: () => disabledFailure(),
        removeCloudProviderApiKey: () => disabledFailure(),
        listModelCatalog: () => disabledFailure(),
        listInstalledModels: () => disabledFailure(),
        downloadModel: () => disabledFailure(),
        verifyModel: () => disabledFailure(),
        removeModel: () => disabledFailure(),
        unloadLocalWorker: () => Effect.void,
        getProviderHealth: () =>
          Effect.succeed(buildDisabledHealthSnapshot(new Date(now()).toISOString())),
        getStatusSnapshot: () => {
          const capturedAt = new Date(now()).toISOString();
          return Effect.succeed({
            featureEnabled: false,
            config: disabledConfig,
            providers: [...buildDisabledHealthSnapshot(capturedAt)],
            installedModels: [],
            capturedAt,
          } satisfies VoiceDictationStatusSnapshot);
        },
      } satisfies VoiceDictationServiceShape;
    }

    const admissionGate =
      options.admissionGate ?? new VoiceUploadAdmissionGate(MAX_CONCURRENT_VOICE_DICTATIONS);

    const modelManager = new VoiceModelManager({
      rootDir,
      now,
      platform,
      ...(options.modelCatalog !== undefined ? { catalog: options.modelCatalog } : {}),
      ...(options.modelFetchImpl !== undefined ? { fetchImpl: options.modelFetchImpl } : {}),
      ...(options.resolveModelHostAddresses !== undefined
        ? { resolveHostAddresses: options.resolveModelHostAddresses }
        : {}),
    });

    const credentialStore = new VoiceDictationCredentialStore({
      rootDir,
      now,
      platform,
    });

    const initialConfig = decodeConfigOrFail(options.initialConfig ?? {});
    let cachedConfig: VoiceDictationConfig | null = null;
    let configLoaded = false;
    let configMutex: Promise<void> = Promise.resolve();
    const runConfigExclusive = <T>(operation: () => Promise<T>): Promise<T> => {
      const next = configMutex.then(operation, operation);
      configMutex = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };

    const workerHost = new SherpaOnnxWorkerHost({
      now,
      utteranceTimeoutMs:
        options.workerOptions?.utteranceTimeoutMs ?? initialConfig.utteranceTimeoutMs,
      idleUnloadMs: options.workerOptions?.idleUnloadMs ?? initialConfig.idleUnloadMs,
      ...options.workerOptions,
    });

    const telemetry = new Map<VoiceDictationProviderKind, ProviderRuntimeTelemetry>();
    for (const provider of VOICE_DICTATION_PROVIDER_KINDS) {
      telemetry.set(provider, { lastUsedAt: null, lastError: null });
    }

    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        await workerHost.dispose().catch(() => undefined);
      }),
    );

    const loadConfigInternal = async (): Promise<VoiceDictationConfig> => {
      if (configLoaded && cachedConfig !== null) {
        return cachedConfig;
      }
      const persisted = await readVoicePrivateJsonFile<unknown>(
        rootDir,
        VOICE_DICTATION_CONFIG_FILE,
        platform,
      );
      cachedConfig =
        persisted !== null ? decodeConfigOrFail(persisted) : decodeConfigOrFail(initialConfig);
      configLoaded = true;
      return cachedConfig;
    };

    const hydrateConfigSummaries = async (
      config: VoiceDictationConfig,
    ): Promise<VoiceDictationConfig> => {
      const summaries = await Promise.all(
        CLOUD_VOICE_DICTATION_PROVIDER_KINDS.map((provider) =>
          credentialStore.getSummary(provider),
        ),
      );
      const summaryByProvider = new Map(summaries.map((item) => [item.provider, item]));
      const buildCloud = (provider: CloudVoiceDictationProviderKind) => {
        const existing = config.cloudProviders?.[provider];
        const summary = summaryByProvider.get(provider);
        return {
          enabled: existing?.enabled ?? true,
          ...(existing?.model !== undefined ? { model: existing.model } : {}),
          credentialConfigured: summary?.configured ?? false,
          credentialFingerprint: summary?.fingerprint ?? null,
        };
      };

      return {
        ...config,
        cloudProviders: {
          openai: buildCloud("openai"),
          groq: buildCloud("groq"),
          elevenlabs: buildCloud("elevenlabs"),
        },
      };
    };

    const resolveApiKeyForProvider = async (
      provider: CloudVoiceDictationProviderKind,
    ): Promise<string | null> => {
      const fromStore = await credentialStore.getApiKey(provider);
      if (fromStore) return fromStore;
      if (options.resolveCloudApiKey) {
        const external = await options.resolveCloudApiKey(provider);
        if (external && external.trim().length > 0) {
          return external.trim();
        }
      }
      return null;
    };

    const recordSuccess = (provider: VoiceDictationProviderKind) => {
      const entry = telemetry.get(provider);
      if (entry) {
        entry.lastUsedAt = new Date(now()).toISOString();
        entry.lastError = null;
      }
    };

    const recordFailure = (provider: VoiceDictationProviderKind, errorMessage: string) => {
      const entry = telemetry.get(provider);
      if (entry) {
        entry.lastError = redactVoiceErrorMessage(errorMessage);
      }
    };

    const computeProviderHealth = async (
      config: VoiceDictationConfig,
    ): Promise<readonly VoiceDictationProviderHealth[]> => {
      const checkedAt = new Date(now()).toISOString();
      const results: VoiceDictationProviderHealth[] = [];

      // 1. local-sherpa-onnx
      {
        const probe = await workerHost.checkRuntimeAvailability();
        const installedAsr = await modelManager.getInstalledModel(config.localModelId);
        const metrics = workerHost.getMetrics();
        const stats = telemetry.get("local-sherpa-onnx")!;

        let state: VoiceDictationProviderHealth["state"];
        if (!config.enabled) {
          state = "disabled";
        } else if (!probe.available) {
          state = "runtime-unavailable";
        } else if (!installedAsr) {
          state = "model-not-installed";
        } else if (stats.lastError) {
          state = "degraded";
        } else {
          state = "ready";
        }

        results.push({
          provider: "local-sherpa-onnx",
          state,
          configured: Boolean(installedAsr),
          available: config.enabled && probe.available && Boolean(installedAsr),
          activeModelId: config.localModelId,
          workerRunning: metrics.running,
          workerPid: metrics.activePid,
          lastUsedAt: stats.lastUsedAt ?? metrics.lastUsedAt,
          lastError: stats.lastError,
          checkedAt,
        });
      }

      // 2. Cloud providers (openai, groq, elevenlabs) — ZERO raw API keys!
      for (const provider of CLOUD_VOICE_DICTATION_PROVIDER_KINDS) {
        const providerCfg = config.cloudProviders?.[provider];
        const providerEnabled = config.enabled && (providerCfg?.enabled ?? true);
        const summary = await credentialStore.getSummary(provider);
        const hasExternalKey =
          !summary.configured && options.resolveCloudApiKey
            ? Boolean(await options.resolveCloudApiKey(provider))
            : false;
        const configured = summary.configured || hasExternalKey;
        const stats = telemetry.get(provider)!;

        let state: VoiceDictationProviderHealth["state"];
        if (!providerEnabled) {
          state = "disabled";
        } else if (!configured) {
          state = "unconfigured";
        } else if (stats.lastError) {
          state = "degraded";
        } else {
          state = "ready";
        }

        results.push({
          provider,
          state,
          configured,
          available: providerEnabled && configured,
          credentialFingerprint: summary.fingerprint,
          activeModelId: providerCfg?.model ?? CLOUD_PROVIDER_ENDPOINTS[provider].defaultModel,
          lastUsedAt: stats.lastUsedAt,
          lastError: stats.lastError,
          checkedAt,
        });
      }

      // 3. Optional codex-legacy fallback
      {
        const stats = telemetry.get("codex-legacy")!;
        const legacyEnabled = config.enabled && config.allowLegacyCodexFallback;
        const legacyConfigured = Boolean(options.legacyTranscriber);
        const state: VoiceDictationProviderHealth["state"] = !legacyEnabled
          ? "disabled"
          : !legacyConfigured
            ? "unconfigured"
            : stats.lastError
              ? "degraded"
              : "ready";

        results.push({
          provider: "codex-legacy",
          state,
          configured: legacyConfigured,
          available: legacyEnabled && legacyConfigured,
          lastUsedAt: stats.lastUsedAt,
          lastError: stats.lastError,
          checkedAt,
        });
      }

      return results;
    };

    const transcribeInternal = async (
      rawRequest: VoiceDictationRequest,
      signal?: AbortSignal,
    ): Promise<VoiceDictationResult> => {
      const request = decodeRequestOrFail(rawRequest);
      const decodedAudio = decodeAndValidateVoiceAudio(request);
      const config = await loadConfigInternal();

      if (!config.enabled) {
        throw new VoiceDictationError({
          code: "FEATURE_DISABLED",
          message: "Voice dictation is currently disabled in configuration.",
        });
      }

      if (signal?.aborted) {
        throw new VoiceDictationError({
          code: "ABORTED",
          message: "Voice dictation request was cancelled.",
        });
      }

      const releaseAdmission = admissionGate.tryAcquire();
      if (!releaseAdmission) {
        throw new VoiceDictationError({
          code: "CAPACITY_EXCEEDED",
          message: VOICE_UPLOAD_CAPACITY_ERROR_MESSAGE,
          retryable: true,
        });
      }

      const overallStartedAt = now();
      const attempts: VoiceDictationAttemptSummary[] = [];

      try {
        const candidates = resolveCandidateProviders(config, request);
        const language = request.language ?? config.defaultLanguage;

        for (const provider of candidates) {
          if (signal?.aborted) {
            throw new VoiceDictationError({
              code: "ABORTED",
              message: "Voice dictation request was cancelled.",
              attempts,
            });
          }

          const attemptStart = now();

          if (provider === "local-sherpa-onnx") {
            const probe = await workerHost.checkRuntimeAvailability();
            if (!probe.available) {
              attempts.push({
                provider,
                outcome: "skipped",
                reasonCode: "runtime-unavailable",
                durationMs: Math.max(0, now() - attemptStart),
              });
              continue;
            }

            const installedAsr = await modelManager.getInstalledModel(config.localModelId);
            if (!installedAsr) {
              attempts.push({
                provider,
                outcome: "skipped",
                reasonCode: "model-not-installed",
                durationMs: Math.max(0, now() - attemptStart),
              });
              continue;
            }

            const installedVad = config.enableVad
              ? await modelManager.getInstalledModel("silero-vad-v5")
              : null;
            const vadModelPath = installedVad?.artifacts[0]?.filePath ?? null;

            try {
              const localOut = await workerHost.transcribe({
                request,
                modelId: config.localModelId,
                modelDir: installedAsr.modelDir,
                vadModelPath,
                ...(language !== undefined ? { language } : {}),
                utteranceTimeoutMs: config.utteranceTimeoutMs,
                ...(signal !== undefined ? { signal } : {}),
              });
              recordSuccess(provider);
              attempts.push({
                provider,
                outcome: "succeeded",
                durationMs: Math.max(0, now() - attemptStart),
              });
              return {
                text: localOut.text,
                provider,
                modelId: config.localModelId,
                ...(localOut.language !== undefined
                  ? { language: localOut.language }
                  : language !== undefined
                    ? { language }
                    : {}),
                durationMs: decodedAudio.durationMs,
                processingMs: Math.max(0, now() - overallStartedAt),
                fallbackUsed: attempts.some((entry) => entry.outcome !== "succeeded"),
                attempts,
              };
            } catch (error) {
              if (error instanceof VoiceDictationError && error.code === "ABORTED") {
                throw error;
              }
              const errMsg = redactVoiceErrorMessage(error);
              const reasonCode = error instanceof VoiceDictationError ? error.code : "WORKER_ERROR";
              recordFailure(provider, errMsg);
              attempts.push({
                provider,
                outcome: "failed",
                reasonCode,
                errorMessage: errMsg,
                durationMs: Math.max(0, now() - attemptStart),
              });
              continue;
            }
          }

          if (provider === "openai" || provider === "groq" || provider === "elevenlabs") {
            const providerCfg = config.cloudProviders?.[provider];
            if (providerCfg?.enabled === false) {
              attempts.push({
                provider,
                outcome: "skipped",
                reasonCode: "provider-disabled",
                durationMs: Math.max(0, now() - attemptStart),
              });
              continue;
            }

            const apiKey = await resolveApiKeyForProvider(provider);
            if (!apiKey) {
              attempts.push({
                provider,
                outcome: "skipped",
                reasonCode: "unconfigured",
                durationMs: Math.max(0, now() - attemptStart),
              });
              continue;
            }

            try {
              const cloudOut = await transcribeWithCloudProvider({
                provider,
                request,
                apiKey,
                ...(providerCfg?.model !== undefined ? { model: providerCfg.model } : {}),
                ...(language !== undefined ? { language } : {}),
                timeoutMs: config.utteranceTimeoutMs,
                ...(options.cloudFetchImpl !== undefined
                  ? { fetchImpl: options.cloudFetchImpl }
                  : {}),
                ...(signal !== undefined ? { signal } : {}),
                now,
              });
              recordSuccess(provider);
              attempts.push({
                provider,
                outcome: "succeeded",
                durationMs: Math.max(0, now() - attemptStart),
              });
              return {
                text: cloudOut.text,
                provider,
                modelId: cloudOut.modelId,
                ...(cloudOut.language !== undefined
                  ? { language: cloudOut.language }
                  : language !== undefined
                    ? { language }
                    : {}),
                durationMs: decodedAudio.durationMs,
                processingMs: Math.max(0, now() - overallStartedAt),
                fallbackUsed: attempts.some((entry) => entry.outcome !== "succeeded"),
                attempts,
              };
            } catch (error) {
              if (error instanceof VoiceDictationError && error.code === "ABORTED") {
                throw error;
              }
              const errMsg = redactVoiceErrorMessage(error, [apiKey]);
              const reasonCode = error instanceof VoiceDictationError ? error.code : "CLOUD_ERROR";
              recordFailure(provider, errMsg);
              attempts.push({
                provider,
                outcome: "failed",
                reasonCode,
                errorMessage: errMsg,
                durationMs: Math.max(0, now() - attemptStart),
              });
              continue;
            }
          }

          // Optional codex-legacy fallback
          if (!config.allowLegacyCodexFallback) {
            attempts.push({
              provider: "codex-legacy",
              outcome: "skipped",
              reasonCode: "legacy-disabled",
              durationMs: Math.max(0, now() - attemptStart),
            });
            continue;
          }
          if (!options.legacyTranscriber) {
            attempts.push({
              provider: "codex-legacy",
              outcome: "skipped",
              reasonCode: "legacy-not-configured",
              durationMs: Math.max(0, now() - attemptStart),
            });
            continue;
          }
          if (
            request.mimeType !== "audio/wav" ||
            request.sampleRateHz !== 24_000 ||
            decodedAudio.audioBuffer.byteLength > SERVER_VOICE_TRANSCRIPTION_MAX_AUDIO_BYTES ||
            decodedAudio.durationMs > SERVER_VOICE_TRANSCRIPTION_MAX_CLIP_DURATION_MS
          ) {
            attempts.push({
              provider: "codex-legacy",
              outcome: "skipped",
              reasonCode: "legacy-format-incompatible",
              durationMs: Math.max(0, now() - attemptStart),
            });
            continue;
          }

          try {
            const legacyOut = await options.legacyTranscriber({
              audioBuffer: decodedAudio.audioBuffer,
              mimeType: "audio/wav",
              sampleRateHz: 24_000,
              durationMs: decodedAudio.durationMs,
              ...(signal !== undefined ? { signal } : {}),
            });
            recordSuccess("codex-legacy");
            attempts.push({
              provider: "codex-legacy",
              outcome: "succeeded",
              durationMs: Math.max(0, now() - attemptStart),
            });
            return {
              text: legacyOut.text,
              provider: "codex-legacy",
              durationMs: decodedAudio.durationMs,
              processingMs: Math.max(0, now() - overallStartedAt),
              fallbackUsed: attempts.some((entry) => entry.outcome !== "succeeded"),
              attempts,
            };
          } catch (error) {
            const errMsg = redactVoiceErrorMessage(error);
            recordFailure("codex-legacy", errMsg);
            attempts.push({
              provider: "codex-legacy",
              outcome: "failed",
              reasonCode: "LEGACY_ERROR",
              errorMessage: errMsg,
              durationMs: Math.max(0, now() - attemptStart),
            });
          }
        }

        const failureSummary = attempts
          .map((attempt) =>
            attempt.outcome === "failed"
              ? `${attempt.provider}: ${attempt.errorMessage ?? attempt.reasonCode ?? "failed"}`
              : `${attempt.provider}: ${attempt.reasonCode ?? attempt.outcome}`,
          )
          .join("; ");

        throw new VoiceDictationError({
          code: "ALL_PROVIDERS_FAILED",
          message: redactVoiceErrorMessage(
            failureSummary.length > 0
              ? `All voice dictation providers failed (${failureSummary}).`
              : "No voice dictation providers were available.",
          ),
          attempts,
        });
      } finally {
        releaseAdmission();
      }
    };

    return {
      enabled: true,
      rootDir,

      transcribe: (request, callOptions) =>
        Effect.tryPromise({
          try: () => transcribeInternal(request, callOptions?.signal),
          catch: toVoiceDictationError,
        }),

      getConfig: () =>
        Effect.tryPromise({
          try: async () => hydrateConfigSummaries(await loadConfigInternal()),
          catch: toVoiceDictationError,
        }),

      updateConfig: (patch) =>
        Effect.tryPromise({
          try: () =>
            runConfigExclusive(async () => {
              const current = await loadConfigInternal();
              const merged = decodeConfigOrFail({
                ...current,
                ...patch,
                ...(patch.cloudProviders !== undefined || current.cloudProviders !== undefined
                  ? {
                      cloudProviders: {
                        ...current.cloudProviders,
                        ...patch.cloudProviders,
                      },
                    }
                  : {}),
              });
              await writeVoicePrivateJsonFile(
                rootDir,
                VOICE_DICTATION_CONFIG_FILE,
                merged,
                platform,
              );
              cachedConfig = merged;
              configLoaded = true;
              workerHost.setIdleUnloadMs(merged.idleUnloadMs);
              return hydrateConfigSummaries(merged);
            }),
          catch: toVoiceDictationError,
        }),

      setCloudProviderApiKey: (input) =>
        Effect.tryPromise({
          try: () => credentialStore.setApiKey(input.provider, input.apiKey),
          catch: toVoiceDictationError,
        }),

      removeCloudProviderApiKey: (provider) =>
        Effect.tryPromise({
          try: () => credentialStore.removeApiKey(provider),
          catch: toVoiceDictationError,
        }),

      listModelCatalog: () =>
        Effect.try({
          try: () => modelManager.listCatalog(),
          catch: toVoiceDictationError,
        }),

      listInstalledModels: () =>
        Effect.tryPromise({
          try: () => modelManager.listInstalledModels(),
          catch: toVoiceDictationError,
        }),

      downloadModel: (modelId, downloadOptions) =>
        Effect.tryPromise({
          try: () => modelManager.downloadModel(modelId, downloadOptions),
          catch: toVoiceDictationError,
        }),

      verifyModel: (modelId) =>
        Effect.tryPromise({
          try: () => modelManager.verifyInstalledModel(modelId),
          catch: toVoiceDictationError,
        }),

      removeModel: (modelId) =>
        Effect.tryPromise({
          try: () => modelManager.removeModel(modelId),
          catch: toVoiceDictationError,
        }),

      unloadLocalWorker: () =>
        Effect.tryPromise({
          try: () => workerHost.unload(),
          catch: toVoiceDictationError,
        }),

      getProviderHealth: () =>
        Effect.tryPromise({
          try: async () => computeProviderHealth(await loadConfigInternal()),
          catch: toVoiceDictationError,
        }),

      getStatusSnapshot: () =>
        Effect.tryPromise({
          try: async () => {
            const config = await loadConfigInternal();
            const [hydratedConfig, providers, installedModels] = await Promise.all([
              hydrateConfigSummaries(config),
              computeProviderHealth(config),
              modelManager.listInstalledModels(),
            ]);
            return {
              featureEnabled: true,
              config: hydratedConfig,
              providers: [...providers],
              installedModels: [...installedModels],
              capturedAt: new Date(now()).toISOString(),
            } satisfies VoiceDictationStatusSnapshot;
          },
          catch: toVoiceDictationError,
        }),
    } satisfies VoiceDictationServiceShape;
  });

export const makeVoiceDictationService = (options: MakeVoiceDictationServiceOptions = {}) =>
  Effect.gen(function* () {
    const rootDir =
      options.rootDir !== undefined
        ? path.resolve(options.rootDir)
        : options.qooqiHome !== undefined
          ? resolveVoiceModelsRootDir(options.qooqiHome)
          : path.join((yield* ServerConfig).stateDir, VOICE_MODELS_DIR_NAME);
    return yield* buildScopedVoiceDictationService(rootDir, options);
  });

/**
 * Standalone scoped Effect layer when `rootDir` or `qooqiHome` is supplied
 * explicitly (does not require `ServerConfig`).
 */
export const makeVoiceDictationServiceLayer = (
  options: MakeVoiceDictationServiceOptions &
    ({ readonly rootDir: string } | { readonly qooqiHome: string }),
): Layer.Layer<VoiceDictationService> =>
  Layer.effect(
    VoiceDictationService,
    buildScopedVoiceDictationService(
      options.rootDir !== undefined
        ? path.resolve(options.rootDir)
        : resolveVoiceModelsRootDir(options.qooqiHome!),
      options,
    ),
  );

/** Live layer wired to `ServerConfig` (`<stateDir>/voice-models`). */
export const VoiceDictationServiceLive = Layer.effect(
  VoiceDictationService,
  makeVoiceDictationService(),
);
