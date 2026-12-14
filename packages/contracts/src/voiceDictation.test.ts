import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_VOICE_DICTATION_PROVIDER_ORDER,
  LOCAL_VOICE_MODEL_IDS,
  LocalVoiceModelId,
  LocalVoiceModelManifest,
  OFFLINE_VOICE_DICTATION_BETA_FEATURE_KEY,
  VOICE_DICTATION_DEFAULT_IDLE_UNLOAD_MS,
  VOICE_DICTATION_DEFAULT_UTTERANCE_TIMEOUT_MS,
  VOICE_DICTATION_MAX_AUDIO_BYTES,
  VOICE_DICTATION_MAX_CLIP_DURATION_MS,
  VOICE_DICTATION_PROVIDER_KINDS,
  VOICE_MODELS_DIR_NAME,
  VoiceDictationConfig,
  VoiceDictationProviderHealth,
  VoiceDictationProviderKind,
  VoiceDictationRequest,
  VoiceDictationResult,
  VoiceDictationStatusSnapshot,
} from "./voiceDictation";

const decodeProviderKind = Schema.decodeUnknownSync(VoiceDictationProviderKind);
const decodeModelId = Schema.decodeUnknownSync(LocalVoiceModelId);
const decodeManifest = Schema.decodeUnknownSync(LocalVoiceModelManifest);
const decodeConfig = Schema.decodeUnknownSync(VoiceDictationConfig);
const decodeRequest = Schema.decodeUnknownSync(VoiceDictationRequest);
const decodeResult = Schema.decodeUnknownSync(VoiceDictationResult);
const decodeHealth = Schema.decodeUnknownSync(VoiceDictationProviderHealth);
const decodeStatus = Schema.decodeUnknownSync(VoiceDictationStatusSnapshot);

const VALID_SHA256 = "a".repeat(64);
const VALID_FINGERPRINT = "0123456789abcdef";

describe("voiceDictation contracts", () => {
  it("exports stable constants and literal unions", () => {
    expect(OFFLINE_VOICE_DICTATION_BETA_FEATURE_KEY).toBe("offlineVoiceDictation");
    expect(VOICE_MODELS_DIR_NAME).toBe("voice-models");
    expect(VOICE_DICTATION_MAX_AUDIO_BYTES).toBe(25 * 1024 * 1024);

    for (const provider of VOICE_DICTATION_PROVIDER_KINDS) {
      expect(decodeProviderKind(provider)).toBe(provider);
    }
    expect(() => decodeProviderKind("unknown-provider")).toThrow();

    for (const modelId of LOCAL_VOICE_MODEL_IDS) {
      expect(decodeModelId(modelId)).toBe(modelId);
    }
    expect(() => decodeModelId("whisper-large-unpinned")).toThrow();
  });

  it("validates LocalVoiceModelManifest with SHA-256, HTTPS URLs, and safe filenames", () => {
    const manifest = decodeManifest({
      modelId: "silero-vad-v5",
      displayName: "Silero VAD v5",
      role: "vad",
      license: "MIT",
      version: "5.0.0",
      supportedLanguages: ["multilingual"],
      sampleRateHz: 16_000,
      totalMaxBytes: 4 * 1024 * 1024,
      artifacts: [
        {
          fileName: "silero_vad_v5.onnx",
          url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad_v5.onnx",
          sha256: VALID_SHA256,
          expectedBytes: 2_313_101,
          maxBytes: 4 * 1024 * 1024,
        },
      ],
    });
    expect(manifest.modelId).toBe("silero-vad-v5");
    expect(manifest.artifacts).toHaveLength(1);

    // Rejects non-HTTPS artifact URLs.
    expect(() =>
      decodeManifest({
        ...manifest,
        artifacts: [
          {
            ...manifest.artifacts[0]!,
            url: "http://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad_v5.onnx",
          },
        ],
      }),
    ).toThrow();

    // Rejects URL with embedded credentials or custom port.
    expect(() =>
      decodeManifest({
        ...manifest,
        artifacts: [
          {
            ...manifest.artifacts[0]!,
            url: "https://user:pass@github.com/silero_vad_v5.onnx",
          },
        ],
      }),
    ).toThrow();
    expect(() =>
      decodeManifest({
        ...manifest,
        artifacts: [
          {
            ...manifest.artifacts[0]!,
            url: "https://github.com:8443/silero_vad_v5.onnx",
          },
        ],
      }),
    ).toThrow();

    // Rejects invalid SHA-256 checksums.
    expect(() =>
      decodeManifest({
        ...manifest,
        artifacts: [{ ...manifest.artifacts[0]!, sha256: "not-a-sha256" }],
      }),
    ).toThrow();
    expect(() =>
      decodeManifest({
        ...manifest,
        artifacts: [{ ...manifest.artifacts[0]!, sha256: "A".repeat(64) }],
      }),
    ).toThrow();

    // Rejects traversal filenames and duplicate artifact names.
    expect(() =>
      decodeManifest({
        ...manifest,
        artifacts: [{ ...manifest.artifacts[0]!, fileName: "../escape.onnx" }],
      }),
    ).toThrow();
    expect(() =>
      decodeManifest({
        ...manifest,
        artifacts: [manifest.artifacts[0]!, manifest.artifacts[0]!],
      }),
    ).toThrow();
  });

  it("applies defaults on VoiceDictationConfig and excludes raw API keys", () => {
    const config = decodeConfig({});
    expect(config).toEqual({
      enabled: true,
      providerOrder: [...DEFAULT_VOICE_DICTATION_PROVIDER_ORDER],
      localModelId: "parakeet-tdt-0.6b-v3-int8",
      enableVad: true,
      utteranceTimeoutMs: VOICE_DICTATION_DEFAULT_UTTERANCE_TIMEOUT_MS,
      idleUnloadMs: VOICE_DICTATION_DEFAULT_IDLE_UNLOAD_MS,
      allowLegacyCodexFallback: false,
    });

    // Duplicate providers in order are rejected.
    expect(() =>
      decodeConfig({
        providerOrder: ["local-sherpa-onnx", "local-sherpa-onnx"],
      }),
    ).toThrow();

    // Out-of-bounds timeout rejected.
    expect(() => decodeConfig({ utteranceTimeoutMs: 100 })).toThrow();

    // Raw API key fields are stripped and never represented in VoiceDictationConfig.
    const cloudConfig = decodeConfig({
      cloudProviders: {
        openai: {
          enabled: true,
          model: "whisper-1",
          credentialConfigured: true,
          credentialFingerprint: VALID_FINGERPRINT,
          apiKey: "sk-must-not-survive",
        },
      },
    });
    expect(cloudConfig.cloudProviders?.openai?.credentialFingerprint).toBe(VALID_FINGERPRINT);
    expect("apiKey" in (cloudConfig.cloudProviders?.openai ?? {})).toBe(false);
    expect(JSON.stringify(cloudConfig)).not.toContain("sk-must-not-survive");
  });

  it("validates VoiceDictationRequest bounds and defaults", () => {
    const req = decodeRequest({
      mimeType: "audio/wav",
      sampleRateHz: 16_000,
      durationMs: 2_500,
      audioBase64: Buffer.from("RIFF0000WAVE", "ascii").toString("base64"),
    });
    expect(req.channels).toBe(1);
    expect(req.allowFallback).toBe(true);

    expect(() =>
      decodeRequest({
        mimeType: "audio/mp3",
        sampleRateHz: 16_000,
        durationMs: 1_000,
        audioBase64: "UklGRjAwMDBXQVZF",
      }),
    ).toThrow();

    expect(() =>
      decodeRequest({
        mimeType: "audio/wav",
        sampleRateHz: 16_000,
        durationMs: VOICE_DICTATION_MAX_CLIP_DURATION_MS + 1,
        audioBase64: "UklGRjAwMDBXQVZF",
      }),
    ).toThrow();

    expect(() =>
      decodeRequest({
        mimeType: "audio/wav",
        sampleRateHz: 4_000,
        durationMs: 1_000,
        audioBase64: "UklGRjAwMDBXQVZF",
      }),
    ).toThrow();
  });

  it("validates VoiceDictationResult, VoiceDictationProviderHealth, and StatusSnapshot", () => {
    const result = decodeResult({
      text: "hello offline voice dictation",
      provider: "local-sherpa-onnx",
      modelId: "parakeet-tdt-0.6b-v3-int8",
      language: "en",
      durationMs: 1_200,
      processingMs: 180,
      fallbackUsed: false,
      attempts: [
        {
          provider: "local-sherpa-onnx",
          outcome: "succeeded",
          durationMs: 180,
        },
      ],
    });
    expect(result.text).toBe("hello offline voice dictation");

    const health = decodeHealth({
      provider: "openai",
      state: "ready",
      configured: true,
      available: true,
      credentialFingerprint: VALID_FINGERPRINT,
      activeModelId: "whisper-1",
      lastUsedAt: "2026-12-14T05:00:00.000Z",
      lastError: null,
      checkedAt: "2026-12-14T05:01:00.000Z",
      apiKey: "sk-secret-never-in-health",
    });
    expect(health.credentialFingerprint).toBe(VALID_FINGERPRINT);
    expect("apiKey" in health).toBe(false);
    expect(JSON.stringify(health)).not.toContain("sk-secret-never-in-health");

    const snapshot = decodeStatus({
      featureEnabled: true,
      config: {},
      providers: [health],
      installedModels: ["parakeet-tdt-0.6b-v3-int8", "silero-vad-v5"],
      capturedAt: "2026-12-14T05:01:00.000Z",
    });
    expect(snapshot.installedModels).toEqual(["parakeet-tdt-0.6b-v3-int8", "silero-vad-v5"]);
  });
});
