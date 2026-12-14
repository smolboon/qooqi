// FILE: VoiceDictationService.ts
// Purpose: Effect ServiceMap tag and shape for Qooqi's decoupled offline voice
//          dictation and multi-cloud transcription fallback service.
// Layer: Server voice dictation service contract

import type {
  CloudVoiceDictationProviderKind,
  LocalVoiceModelId,
  LocalVoiceModelManifest,
  VoiceDictationConfig,
  VoiceDictationProviderHealth,
  VoiceDictationRequest,
  VoiceDictationResult,
  VoiceDictationStatusSnapshot,
} from "@qooqi/contracts";
import { ServiceMap, type Effect } from "effect";

import type { VoiceDictationError } from "../errors.ts";
import type { InstalledVoiceModelMetadata, VoiceModelDownloadProgress } from "../modelCatalog.ts";

export interface LegacyCodexVoiceTranscriberInput {
  readonly audioBuffer: Buffer;
  readonly mimeType: "audio/wav";
  readonly sampleRateHz: 24_000;
  readonly durationMs: number;
  readonly signal?: AbortSignal;
}

export type LegacyCodexVoiceTranscriber = (
  input: LegacyCodexVoiceTranscriberInput,
) => Promise<{ readonly text: string }>;

export interface VoiceDictationServiceShape {
  readonly enabled: boolean;
  readonly rootDir: string;

  readonly transcribe: (
    request: VoiceDictationRequest,
    options?: { readonly signal?: AbortSignal },
  ) => Effect.Effect<VoiceDictationResult, VoiceDictationError>;

  readonly getConfig: () => Effect.Effect<VoiceDictationConfig, VoiceDictationError>;
  readonly updateConfig: (
    patch: Partial<VoiceDictationConfig>,
  ) => Effect.Effect<VoiceDictationConfig, VoiceDictationError>;

  readonly setCloudProviderApiKey: (input: {
    readonly provider: CloudVoiceDictationProviderKind;
    readonly apiKey: string;
  }) => Effect.Effect<
    { readonly provider: CloudVoiceDictationProviderKind; readonly fingerprint: string },
    VoiceDictationError
  >;
  readonly removeCloudProviderApiKey: (
    provider: CloudVoiceDictationProviderKind,
  ) => Effect.Effect<boolean, VoiceDictationError>;

  readonly listModelCatalog: () => Effect.Effect<
    readonly LocalVoiceModelManifest[],
    VoiceDictationError
  >;
  readonly listInstalledModels: () => Effect.Effect<
    readonly LocalVoiceModelId[],
    VoiceDictationError
  >;
  readonly downloadModel: (
    modelId: LocalVoiceModelId,
    options?: {
      readonly signal?: AbortSignal;
      readonly onProgress?: (progress: VoiceModelDownloadProgress) => void;
    },
  ) => Effect.Effect<InstalledVoiceModelMetadata, VoiceDictationError>;
  readonly verifyModel: (modelId: LocalVoiceModelId) => Effect.Effect<boolean, VoiceDictationError>;
  readonly removeModel: (modelId: LocalVoiceModelId) => Effect.Effect<boolean, VoiceDictationError>;

  readonly unloadLocalWorker: () => Effect.Effect<void, VoiceDictationError>;
  readonly getProviderHealth: () => Effect.Effect<
    readonly VoiceDictationProviderHealth[],
    VoiceDictationError
  >;
  readonly getStatusSnapshot: () => Effect.Effect<
    VoiceDictationStatusSnapshot,
    VoiceDictationError
  >;
}

export class VoiceDictationService extends ServiceMap.Service<
  VoiceDictationService,
  VoiceDictationServiceShape
>()("qooqi/voiceDictation/Services/VoiceDictationService") {}
