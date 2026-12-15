// FILE: index.ts
// Purpose: Public entrypoint for Qooqi's decoupled offline voice dictation and
//          multi-cloud fallback subsystem.
// Layer: Server voice dictation

export {
  decodeAndValidateVoiceAudio,
  encodePcm16AsWav,
  ensureWavBuffer,
  isWavMimeType,
  validateWavHeader,
  type DecodedVoiceAudio,
  type ValidateVoiceAudioOptions,
} from "./audioValidation.ts";
export {
  CLOUD_PROVIDER_ENDPOINTS,
  CLOUD_VOICE_MAX_RESPONSE_BYTES,
  ELEVENLABS_TRANSCRIPTION_URL,
  GROQ_TRANSCRIPTION_URL,
  OPENAI_TRANSCRIPTION_URL,
  VOICE_CREDENTIALS_FILE,
  VoiceDictationCredentialStore,
  transcribeWithCloudProvider,
  validateCloudTranscriptionUrl,
  type CloudProviderEndpointSpec,
  type CloudTranscriptionInput,
  type CloudTranscriptionOutput,
  type VoiceCredentialSummary,
  type VoiceDictationFetch,
} from "./cloudTranscriptionProviders.ts";
export { VoiceDictationError, type VoiceDictationErrorCode } from "./errors.ts";
export {
  PINNED_LOCAL_VOICE_MODEL_CATALOG,
  PINNED_MODEL_DOWNLOAD_HOSTS,
  VOICE_MODEL_DEFAULT_DOWNLOAD_TIMEOUT_MS,
  VOICE_MODEL_DEFAULT_MAX_REDIRECTS,
  VOICE_MODEL_REGISTRY_FILE,
  VoiceModelManager,
  assertPinnedModelHostResolvesPublic,
  validatePinnedModelDownloadUrl,
  type InstalledVoiceModelArtifactMetadata,
  type InstalledVoiceModelMetadata,
  type ResolveHostAddresses,
  type VoiceModelDownloadProgress,
  type VoiceModelFetch,
  type VoiceModelManagerOptions,
} from "./modelCatalog.ts";
export {
  VOICE_REDACTED_PLACEHOLDER,
  redactVoiceErrorMessage,
  redactVoiceText,
  voiceCredentialFingerprint,
} from "./redaction.ts";
export {
  SHERPA_WORKER_DEFAULT_FORCE_EXIT_MS,
  SHERPA_WORKER_DEFAULT_GRACEFUL_TERM_MS,
  SHERPA_WORKER_DEFAULT_NUM_THREADS,
  SHERPA_WORKER_MAX_RPC_BUFFER_BYTES,
  SherpaOnnxWorkerHost,
  buildVoiceWorkerChildEnvironment,
  type SherpaOnnxRuntimeProbeResult,
  type SherpaOnnxTranscribeInput,
  type SherpaOnnxTranscribeOutput,
  type SherpaOnnxWorkerHostOptions,
  type SherpaOnnxWorkerLaunchSpec,
  type SherpaOnnxWorkerMetrics,
} from "./sherpaOnnxWorkerHost.ts";
export {
  VOICE_MODELS_DIR_MODE,
  VOICE_MODELS_FILE_MODE,
  ensureVoiceModelsRootDir,
  ensureVoiceModelsSubdir,
  readVoicePrivateJsonFile,
  resolveContainedModelArtifactPath,
  resolveContainedVoiceFilePath,
  resolveVoiceModelsRootDir,
  validateSafeVoiceSegment,
  writeVoicePrivateJsonFile,
} from "./voiceModelsPaths.ts";
export {
  VoiceDictationService,
  type LegacyCodexVoiceTranscriber,
  type LegacyCodexVoiceTranscriberInput,
  type VoiceDictationServiceShape,
} from "./Services/VoiceDictationService.ts";
export {
  VOICE_DICTATION_CONFIG_FILE,
  VoiceDictationServiceLive,
  makeVoiceDictationService,
  makeVoiceDictationServiceLayer,
  type MakeVoiceDictationServiceOptions,
} from "./Layers/VoiceDictationService.ts";
