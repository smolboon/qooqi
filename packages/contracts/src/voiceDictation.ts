// FILE: voiceDictation.ts
// Purpose: Cross-process Effect schemas for decoupled offline voice dictation
//          (local sherpa-onnx worker + multi-cloud fallback providers), model
//          manifests, requests, results, and secret-free provider health.
// Layer: Shared contracts (pure schemas only; no runtime orchestration or I/O)

import { Schema } from "effect";

import {
  boundedTrimmedNonEmptyString,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
} from "./baseSchemas";

/** Beta feature key aligned with `BETA_ONLY_FEATURES` in `@qooqi/shared/betaFeatures`. */
export const OFFLINE_VOICE_DICTATION_BETA_FEATURE_KEY = "offlineVoiceDictation" as const;

/** Subdirectory under `<qooqiHome>/userdata/` where voice models and metadata are stored. */
export const VOICE_MODELS_DIR_NAME = "voice-models" as const;

/** Hard upper bound on decoded audio bytes (25 MiB). */
export const VOICE_DICTATION_MAX_AUDIO_BYTES = 25 * 1024 * 1024;

/** Hard upper bound on base64-encoded audio payload characters (~25 MiB decoded). */
export const VOICE_DICTATION_MAX_AUDIO_BASE64_CHARS = 35_000_000;

/** Maximum supported utterance duration in milliseconds (10 minutes). */
export const VOICE_DICTATION_MAX_CLIP_DURATION_MS = 600_000;

export const VOICE_DICTATION_MIN_SAMPLE_RATE_HZ = 8_000;
export const VOICE_DICTATION_MAX_SAMPLE_RATE_HZ = 48_000;

export const VOICE_DICTATION_DEFAULT_UTTERANCE_TIMEOUT_MS = 30_000;
export const VOICE_DICTATION_MIN_UTTERANCE_TIMEOUT_MS = 1_000;
export const VOICE_DICTATION_MAX_UTTERANCE_TIMEOUT_MS = 120_000;

/** Default worker inactivity unload window (5 minutes) to reclaim RAM. */
export const VOICE_DICTATION_DEFAULT_IDLE_UNLOAD_MS = 5 * 60_000;
export const VOICE_DICTATION_MAX_IDLE_UNLOAD_MS = 86_400_000;

export const VOICE_DICTATION_MAX_ERROR_MESSAGE_LENGTH = 512;
export const VOICE_DICTATION_MAX_TRANSCRIPT_CHARS = 256_000;
export const VOICE_DICTATION_MAX_LANGUAGE_TAG_LENGTH = 32;
export const VOICE_DICTATION_MAX_PROMPT_CHARS = 1_000;

function hasNoControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return false;
    }
  }
  return true;
}

function isSafeHttpsUrl(value: string): boolean {
  if (!hasNoControlChars(value)) return false;
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname.length > 0 &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.port === ""
    );
  } catch {
    return false;
  }
}

function hasUniqueStrings(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

const SafeSingleLineString = (maxLength: number) =>
  boundedTrimmedNonEmptyString(maxLength).check(Schema.makeFilter(hasNoControlChars));

export const VoiceModelSha256Hex = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export type VoiceModelSha256Hex = typeof VoiceModelSha256Hex.Type;

/** Non-reversible 16-hex-char SHA-256 credential fingerprint (never a raw API key). */
export const VoiceCredentialFingerprint = Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/));
export type VoiceCredentialFingerprint = typeof VoiceCredentialFingerprint.Type;

export const VOICE_DICTATION_PROVIDER_KINDS = [
  "local-sherpa-onnx",
  "openai",
  "groq",
  "elevenlabs",
  "codex-legacy",
] as const;
export const VoiceDictationProviderKind = Schema.Literals(VOICE_DICTATION_PROVIDER_KINDS);
export type VoiceDictationProviderKind = typeof VoiceDictationProviderKind.Type;

export const CLOUD_VOICE_DICTATION_PROVIDER_KINDS = ["openai", "groq", "elevenlabs"] as const;
export const CloudVoiceDictationProviderKind = Schema.Literals(
  CLOUD_VOICE_DICTATION_PROVIDER_KINDS,
);
export type CloudVoiceDictationProviderKind = typeof CloudVoiceDictationProviderKind.Type;

export const LOCAL_VOICE_MODEL_IDS = [
  "parakeet-tdt-0.6b-v3-int8",
  "whisper-turbo-int8",
  "silero-vad-v5",
] as const;
export const LocalVoiceModelId = Schema.Literals(LOCAL_VOICE_MODEL_IDS);
export type LocalVoiceModelId = typeof LocalVoiceModelId.Type;

export const LOCAL_VOICE_ASR_MODEL_IDS = [
  "parakeet-tdt-0.6b-v3-int8",
  "whisper-turbo-int8",
] as const;
export const LocalVoiceAsrModelId = Schema.Literals(LOCAL_VOICE_ASR_MODEL_IDS);
export type LocalVoiceAsrModelId = typeof LocalVoiceAsrModelId.Type;

export const LocalVoiceModelRole = Schema.Literals(["asr", "vad"]);
export type LocalVoiceModelRole = typeof LocalVoiceModelRole.Type;

const SafeArtifactFileName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
  Schema.makeFilter((value) => !value.includes("..")),
);

export const LocalVoiceModelArtifact = Schema.Struct({
  fileName: SafeArtifactFileName,
  url: boundedTrimmedNonEmptyString(2_048).check(Schema.makeFilter(isSafeHttpsUrl)),
  sha256: VoiceModelSha256Hex,
  expectedBytes: Schema.optional(PositiveInt),
  maxBytes: PositiveInt,
});
export type LocalVoiceModelArtifact = typeof LocalVoiceModelArtifact.Type;

export const LocalVoiceModelManifest = Schema.Struct({
  modelId: LocalVoiceModelId,
  displayName: SafeSingleLineString(160),
  role: LocalVoiceModelRole,
  license: SafeSingleLineString(64),
  version: SafeSingleLineString(64),
  supportedLanguages: Schema.Array(SafeSingleLineString(VOICE_DICTATION_MAX_LANGUAGE_TAG_LENGTH))
    .check(Schema.isMinLength(1), Schema.isMaxLength(128))
    .check(Schema.makeFilter(hasUniqueStrings)),
  sampleRateHz: Schema.Int.check(
    Schema.isBetween({
      minimum: VOICE_DICTATION_MIN_SAMPLE_RATE_HZ,
      maximum: VOICE_DICTATION_MAX_SAMPLE_RATE_HZ,
    }),
  ),
  totalMaxBytes: PositiveInt,
  artifacts: Schema.Array(LocalVoiceModelArtifact)
    .check(Schema.isMinLength(1), Schema.isMaxLength(16))
    .check(
      Schema.makeFilter((artifacts) =>
        hasUniqueStrings(artifacts.map((artifact) => artifact.fileName)),
      ),
    ),
});
export type LocalVoiceModelManifest = typeof LocalVoiceModelManifest.Type;

/**
 * Non-secret configuration for a cloud transcription provider.
 * Raw API keys are stored exclusively in `0600` credential storage and never
 * represented in config or status contracts.
 */
export const VoiceDictationCloudProviderConfig = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  model: Schema.optional(SafeSingleLineString(128)),
  credentialConfigured: Schema.optional(Schema.Boolean),
  credentialFingerprint: Schema.optional(Schema.NullOr(VoiceCredentialFingerprint)),
});
export type VoiceDictationCloudProviderConfig = typeof VoiceDictationCloudProviderConfig.Type;

export const DEFAULT_VOICE_DICTATION_PROVIDER_ORDER: readonly VoiceDictationProviderKind[] = [
  "local-sherpa-onnx",
  "openai",
  "groq",
  "elevenlabs",
  "codex-legacy",
];

export const VoiceDictationProviderOrder = Schema.Array(VoiceDictationProviderKind).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(VOICE_DICTATION_PROVIDER_KINDS.length),
  Schema.makeFilter(hasUniqueStrings),
);
export type VoiceDictationProviderOrder = typeof VoiceDictationProviderOrder.Type;

/**
 * Secret-free configuration controlling local offline dictation and cloud
 * provider failover order.
 */
export const VoiceDictationConfig = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  providerOrder: VoiceDictationProviderOrder.pipe(
    Schema.withDecodingDefault(() => [...DEFAULT_VOICE_DICTATION_PROVIDER_ORDER]),
  ),
  localModelId: LocalVoiceAsrModelId.pipe(
    Schema.withDecodingDefault(() => "parakeet-tdt-0.6b-v3-int8" as const),
  ),
  enableVad: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  utteranceTimeoutMs: Schema.Int.check(
    Schema.isBetween({
      minimum: VOICE_DICTATION_MIN_UTTERANCE_TIMEOUT_MS,
      maximum: VOICE_DICTATION_MAX_UTTERANCE_TIMEOUT_MS,
    }),
  ).pipe(Schema.withDecodingDefault(() => VOICE_DICTATION_DEFAULT_UTTERANCE_TIMEOUT_MS)),
  idleUnloadMs: Schema.Int.check(
    Schema.isBetween({
      minimum: 0,
      maximum: VOICE_DICTATION_MAX_IDLE_UNLOAD_MS,
    }),
  ).pipe(Schema.withDecodingDefault(() => VOICE_DICTATION_DEFAULT_IDLE_UNLOAD_MS)),
  defaultLanguage: Schema.optional(SafeSingleLineString(VOICE_DICTATION_MAX_LANGUAGE_TAG_LENGTH)),
  allowLegacyCodexFallback: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  cloudProviders: Schema.optional(
    Schema.Struct({
      openai: Schema.optional(VoiceDictationCloudProviderConfig),
      groq: Schema.optional(VoiceDictationCloudProviderConfig),
      elevenlabs: Schema.optional(VoiceDictationCloudProviderConfig),
    }),
  ),
});
export type VoiceDictationConfig = typeof VoiceDictationConfig.Type;

export const VOICE_DICTATION_AUDIO_MIME_TYPES = [
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/pcm",
  "audio/L16",
] as const;
export const VoiceDictationAudioMimeType = Schema.Literals(VOICE_DICTATION_AUDIO_MIME_TYPES);
export type VoiceDictationAudioMimeType = typeof VoiceDictationAudioMimeType.Type;

export const VoiceDictationRequest = Schema.Struct({
  mimeType: VoiceDictationAudioMimeType,
  sampleRateHz: Schema.Int.check(
    Schema.isBetween({
      minimum: VOICE_DICTATION_MIN_SAMPLE_RATE_HZ,
      maximum: VOICE_DICTATION_MAX_SAMPLE_RATE_HZ,
    }),
  ),
  channels: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2 })).pipe(
    Schema.withDecodingDefault(() => 1),
  ),
  durationMs: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: VOICE_DICTATION_MAX_CLIP_DURATION_MS }),
  ),
  audioBase64: TrimmedNonEmptyString.check(
    Schema.isMaxLength(VOICE_DICTATION_MAX_AUDIO_BASE64_CHARS),
  ),
  language: Schema.optional(SafeSingleLineString(VOICE_DICTATION_MAX_LANGUAGE_TAG_LENGTH)),
  prompt: Schema.optional(SafeSingleLineString(VOICE_DICTATION_MAX_PROMPT_CHARS)),
  preferredProvider: Schema.optional(VoiceDictationProviderKind),
  allowFallback: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
});
export type VoiceDictationRequest = typeof VoiceDictationRequest.Type;

export const VoiceDictationAttemptOutcome = Schema.Literals(["succeeded", "skipped", "failed"]);
export type VoiceDictationAttemptOutcome = typeof VoiceDictationAttemptOutcome.Type;

export const VoiceDictationAttemptSummary = Schema.Struct({
  provider: VoiceDictationProviderKind,
  outcome: VoiceDictationAttemptOutcome,
  reasonCode: Schema.optional(SafeSingleLineString(64)),
  errorMessage: Schema.optional(
    Schema.String.check(
      Schema.isMaxLength(VOICE_DICTATION_MAX_ERROR_MESSAGE_LENGTH),
      Schema.makeFilter(hasNoControlChars),
    ),
  ),
  durationMs: NonNegativeInt,
});
export type VoiceDictationAttemptSummary = typeof VoiceDictationAttemptSummary.Type;

export const VoiceDictationResult = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(VOICE_DICTATION_MAX_TRANSCRIPT_CHARS)),
  provider: VoiceDictationProviderKind,
  modelId: Schema.optional(SafeSingleLineString(128)),
  language: Schema.optional(SafeSingleLineString(VOICE_DICTATION_MAX_LANGUAGE_TAG_LENGTH)),
  durationMs: NonNegativeInt,
  processingMs: NonNegativeInt,
  fallbackUsed: Schema.Boolean,
  attempts: Schema.Array(VoiceDictationAttemptSummary).check(Schema.isMaxLength(10)),
});
export type VoiceDictationResult = typeof VoiceDictationResult.Type;

export const VOICE_DICTATION_PROVIDER_HEALTH_STATES = [
  "ready",
  "runtime-unavailable",
  "model-not-installed",
  "unconfigured",
  "degraded",
  "disabled",
] as const;
export const VoiceDictationProviderHealthState = Schema.Literals(
  VOICE_DICTATION_PROVIDER_HEALTH_STATES,
);
export type VoiceDictationProviderHealthState = typeof VoiceDictationProviderHealthState.Type;

/**
 * Secret-free operational health summary for a single voice dictation provider.
 * Never carries raw API keys, auth headers, or credentials.
 */
export const VoiceDictationProviderHealth = Schema.Struct({
  provider: VoiceDictationProviderKind,
  state: VoiceDictationProviderHealthState,
  configured: Schema.Boolean,
  available: Schema.Boolean,
  credentialFingerprint: Schema.optional(Schema.NullOr(VoiceCredentialFingerprint)),
  activeModelId: Schema.optional(Schema.NullOr(SafeSingleLineString(128))),
  workerRunning: Schema.optional(Schema.Boolean),
  workerPid: Schema.optional(Schema.NullOr(PositiveInt)),
  lastUsedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  lastError: Schema.optional(
    Schema.NullOr(
      Schema.String.check(
        Schema.isMaxLength(VOICE_DICTATION_MAX_ERROR_MESSAGE_LENGTH),
        Schema.makeFilter(hasNoControlChars),
      ),
    ),
  ),
  checkedAt: IsoDateTime,
});
export type VoiceDictationProviderHealth = typeof VoiceDictationProviderHealth.Type;

export const VoiceDictationStatusSnapshot = Schema.Struct({
  featureEnabled: Schema.Boolean,
  config: VoiceDictationConfig,
  providers: Schema.Array(VoiceDictationProviderHealth),
  installedModels: Schema.Array(LocalVoiceModelId),
  capturedAt: IsoDateTime,
});
export type VoiceDictationStatusSnapshot = typeof VoiceDictationStatusSnapshot.Type;
