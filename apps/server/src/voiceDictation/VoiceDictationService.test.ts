import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type {
  LocalVoiceModelId,
  LocalVoiceModelManifest,
  VoiceDictationRequest,
} from "@qooqi/contracts";
import {
  QOOQI_DESKTOP_BUNDLE_ID_ENV,
  QOOQI_PRODUCTION_BUNDLE_ID,
  QOOQI_REMOTE_BUNDLE_ID,
} from "@qooqi/shared/desktopIdentity";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearRegisteredSecrets } from "../secrets/runtimeSecretRedaction.ts";
import { encodePcm16AsWav } from "./audioValidation.ts";
import {
  ELEVENLABS_TRANSCRIPTION_URL,
  GROQ_TRANSCRIPTION_URL,
  OPENAI_TRANSCRIPTION_URL,
  type VoiceDictationFetch,
} from "./cloudTranscriptionProviders.ts";
import { PINNED_LOCAL_VOICE_MODEL_CATALOG, type VoiceModelFetch } from "./modelCatalog.ts";
import { resolveVoiceModelsRootDir } from "./voiceModelsPaths.ts";
import { makeVoiceDictationServiceLayer } from "./Layers/VoiceDictationService.ts";
import { VoiceDictationService } from "./Services/VoiceDictationService.ts";

function sha256Hex(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function makeWavRequest(overrides: Partial<VoiceDictationRequest> = {}): VoiceDictationRequest {
  const wav = encodePcm16AsWav(Buffer.alloc(160, 0x03), 16_000, 1);
  return {
    mimeType: "audio/wav",
    sampleRateHz: 16_000,
    channels: 1,
    durationMs: 1_200,
    audioBase64: wav.toString("base64"),
    allowFallback: true,
    ...overrides,
  };
}

function makeSmallCatalog(payloads: {
  readonly parakeetEncoder: Buffer;
  readonly vadBytes: Buffer;
}): Readonly<Record<LocalVoiceModelId, LocalVoiceModelManifest>> {
  const whisperBytes = Buffer.from("whisper-model-bytes");
  return {
    "parakeet-tdt-0.6b-v3-int8": {
      ...PINNED_LOCAL_VOICE_MODEL_CATALOG["parakeet-tdt-0.6b-v3-int8"],
      totalMaxBytes: 1024,
      artifacts: [
        {
          fileName: "encoder.int8.onnx",
          url: "https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/test/encoder.int8.onnx",
          sha256: sha256Hex(payloads.parakeetEncoder),
          expectedBytes: payloads.parakeetEncoder.byteLength,
          maxBytes: 512,
        },
      ],
    },
    "whisper-turbo-int8": {
      ...PINNED_LOCAL_VOICE_MODEL_CATALOG["whisper-turbo-int8"],
      totalMaxBytes: 1024,
      artifacts: [
        {
          fileName: "turbo-encoder.int8.onnx",
          url: "https://huggingface.co/csukuangfj/sherpa-onnx-whisper-turbo/resolve/test/turbo-encoder.int8.onnx",
          sha256: sha256Hex(whisperBytes),
          expectedBytes: whisperBytes.byteLength,
          maxBytes: 512,
        },
      ],
    },
    "silero-vad-v5": {
      ...PINNED_LOCAL_VOICE_MODEL_CATALOG["silero-vad-v5"],
      totalMaxBytes: 1024,
      artifacts: [
        {
          fileName: "silero_vad_v5.onnx",
          url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad_v5.onnx",
          sha256: sha256Hex(payloads.vadBytes),
          expectedBytes: payloads.vadBytes.byteLength,
          maxBytes: 512,
        },
      ],
    },
  };
}

const LOCAL_WORKER_SCRIPT = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.params && req.params.prompt === "SIMULATE_LOCAL_TIMEOUT") {
    setInterval(() => {}, 60_000);
    return;
  }
  process.stdout.write(JSON.stringify({
    id: req.id,
    ok: true,
    text: "local-sherpa:" + req.params.modelId + (req.params.vadModelPath ? "+vad" : ""),
    language: req.params.language || "en",
    processingMs: 15,
  }) + "\\n");
});
`;

describe("VoiceDictationService", () => {
  let tempHome: string;
  let workerScriptPath: string;

  beforeEach(async () => {
    clearRegisteredSecrets();
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-voice-service-test-"));
    workerScriptPath = path.join(tempHome, "local-worker.cjs");
    await fs.writeFile(workerScriptPath, LOCAL_WORKER_SCRIPT, "utf8");
  });

  afterEach(async () => {
    clearRegisteredSecrets();
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.restoreAllMocks();
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  it("refuses authoritatively and stays completely inert on Stable (production) with zero disk, network, or process I/O", async () => {
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_PRODUCTION_BUNDLE_ID);
    vi.resetModules();

    const { makeVoiceDictationServiceLayer: makeFreshLayer } =
      await import("./Layers/VoiceDictationService.ts");
    const { VoiceDictationService: FreshTag } = await import("./Services/VoiceDictationService.ts");

    const cloudFetchSpy = vi.fn<VoiceDictationFetch>();
    const modelFetchSpy = vi.fn<VoiceModelFetch>();
    const resolveRuntimeSpy = vi.fn(async () => ({
      available: true,
      launch: { command: process.execPath, args: [workerScriptPath] },
    }));

    const layer = makeFreshLayer({
      qooqiHome: tempHome,
      cloudFetchImpl: cloudFetchSpy,
      modelFetchImpl: modelFetchSpy,
      workerOptions: { resolveRuntime: resolveRuntimeSpy },
    });

    const outcome = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* FreshTag;
          expect(service.enabled).toBe(false);

          const snapshot = yield* service.getStatusSnapshot();
          expect(snapshot.featureEnabled).toBe(false);
          expect(snapshot.installedModels).toEqual([]);
          expect(snapshot.providers.every((p) => p.state === "disabled")).toBe(true);

          const transcribeErr = yield* Effect.flip(service.transcribe(makeWavRequest()));
          const downloadErr = yield* Effect.flip(service.downloadModel("silero-vad-v5"));
          const keyErr = yield* Effect.flip(
            service.setCloudProviderApiKey({
              provider: "openai",
              apiKey: "sk-stable-should-never-write",
            }),
          );
          const configErr = yield* Effect.flip(service.updateConfig({ enableVad: false }));
          return { transcribeErr, downloadErr, keyErr, configErr };
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(outcome.transcribeErr.code).toBe("FEATURE_DISABLED");
    expect(outcome.downloadErr.code).toBe("FEATURE_DISABLED");
    expect(outcome.keyErr.code).toBe("FEATURE_DISABLED");
    expect(outcome.configErr.code).toBe("FEATURE_DISABLED");

    // Zero network I/O, zero worker probes/spawns, zero filesystem mutations.
    expect(cloudFetchSpy).not.toHaveBeenCalled();
    expect(modelFetchSpy).not.toHaveBeenCalled();
    expect(resolveRuntimeSpy).not.toHaveBeenCalled();
    await expect(fs.stat(resolveVoiceModelsRootDir(tempHome))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("enables VoiceDictationService on Remote builds via server beta feature gate", async () => {
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_REMOTE_BUNDLE_ID);
    vi.resetModules();

    const { makeVoiceDictationServiceLayer: makeFreshLayer } =
      await import("./Layers/VoiceDictationService.ts");
    const { VoiceDictationService: FreshTag } = await import("./Services/VoiceDictationService.ts");

    const layer = makeFreshLayer({ qooqiHome: tempHome });
    const enabled = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* FreshTag;
          return service.enabled;
        }).pipe(Effect.provide(layer)),
      ),
    );
    expect(enabled).toBe(true);
  });

  it("downloads SHA-256-pinned models and transcribes offline via isolated sherpa-onnx worker with VAD", async () => {
    const parakeetBytes = Buffer.from("verified-parakeet-onnx-model");
    const vadBytes = Buffer.from("verified-silero-vad-model");
    const catalog = makeSmallCatalog({ parakeetEncoder: parakeetBytes, vadBytes });

    const modelFetchImpl = vi.fn<VoiceModelFetch>(async (input) => {
      if (String(input).includes("silero_vad_v5")) {
        return new Response(vadBytes, { status: 200 });
      }
      return new Response(parakeetBytes, { status: 200 });
    });
    const cloudFetchSpy = vi.fn<VoiceDictationFetch>();

    const layer = makeVoiceDictationServiceLayer({
      qooqiHome: tempHome,
      desktopFlavor: "remote",
      modelCatalog: catalog,
      modelFetchImpl,
      resolveModelHostAddresses: async () => ["93.184.216.34"],
      cloudFetchImpl: cloudFetchSpy,
      workerOptions: {
        workerLaunch: { command: process.execPath, args: [workerScriptPath] },
        idleUnloadMs: 60_000,
      },
    });

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* VoiceDictationService;
          yield* service.downloadModel("parakeet-tdt-0.6b-v3-int8");
          yield* service.downloadModel("silero-vad-v5");
          expect(yield* service.verifyModel("parakeet-tdt-0.6b-v3-int8")).toBe(true);

          const transcribed = yield* service.transcribe(makeWavRequest({ language: "en" }));
          const snapshot = yield* service.getStatusSnapshot();
          return { transcribed, snapshot };
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(result.transcribed.provider).toBe("local-sherpa-onnx");
    expect(result.transcribed.text).toBe("local-sherpa:parakeet-tdt-0.6b-v3-int8+vad");
    expect(result.transcribed.fallbackUsed).toBe(false);
    expect(result.snapshot.installedModels).toEqual(["parakeet-tdt-0.6b-v3-int8", "silero-vad-v5"]);
    expect(result.snapshot.providers.find((p) => p.provider === "local-sherpa-onnx")?.state).toBe(
      "ready",
    );
    expect(cloudFetchSpy).not.toHaveBeenCalled();
  });

  it("falls back seamlessly from unavailable local runtime through OpenAI -> Groq -> ElevenLabs and redacts leaked API keys", async () => {
    const openaiKey = "sk-proj-OpenAISecretFailover_112233";
    const groqKey = "gsk_GroqSecretFailover_445566";
    const elevenKey = "xi_ElevenSecretSuccess_778899";

    const cloudFetchImpl = vi.fn<VoiceDictationFetch>(async (input) => {
      const url = String(input);
      if (url === OPENAI_TRANSCRIPTION_URL) {
        return new Response(
          JSON.stringify({
            error: { message: `Invalid Authorization: Bearer ${openaiKey}` },
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        );
      }
      if (url === GROQ_TRANSCRIPTION_URL) {
        return new Response(
          JSON.stringify({
            error: { message: `Rate limited for key ${groqKey}` },
          }),
          { status: 429, headers: { "content-type": "application/json" } },
        );
      }
      if (url === ELEVENLABS_TRANSCRIPTION_URL) {
        return new Response(
          JSON.stringify({
            text: "transcribed by elevenlabs fallback",
            language_code: "en",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const layer = makeVoiceDictationServiceLayer({
      qooqiHome: tempHome,
      desktopFlavor: "canary",
      cloudFetchImpl,
      // No sherpa-onnx runtime installed -> must cleanly skip local and fail over.
      workerOptions: {
        runtimeBinaryPath: path.join(tempHome, "missing-sherpa-binary"),
      },
    });

    const { transcribed, health, config } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* VoiceDictationService;
          yield* service.setCloudProviderApiKey({ provider: "openai", apiKey: openaiKey });
          yield* service.setCloudProviderApiKey({ provider: "groq", apiKey: groqKey });
          yield* service.setCloudProviderApiKey({ provider: "elevenlabs", apiKey: elevenKey });

          const out = yield* service.transcribe(makeWavRequest());
          const providerHealth = yield* service.getProviderHealth();
          const currentConfig = yield* service.getConfig();
          return { transcribed: out, health: providerHealth, config: currentConfig };
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(transcribed.provider).toBe("elevenlabs");
    expect(transcribed.text).toBe("transcribed by elevenlabs fallback");
    expect(transcribed.fallbackUsed).toBe(true);
    expect(transcribed.attempts.map((a) => [a.provider, a.outcome])).toEqual([
      ["local-sherpa-onnx", "skipped"],
      ["openai", "failed"],
      ["groq", "failed"],
      ["elevenlabs", "succeeded"],
    ]);
    expect(transcribed.attempts[0]?.reasonCode).toBe("runtime-unavailable");

    // Verify ZERO raw API keys appear anywhere in attempts, provider health, or config.
    const serialized = JSON.stringify({ transcribed, health, config });
    expect(serialized).not.toContain(openaiKey);
    expect(serialized).not.toContain(groqKey);
    expect(serialized).not.toContain(elevenKey);
    expect(health.find((h) => h.provider === "local-sherpa-onnx")?.state).toBe(
      "runtime-unavailable",
    );
    expect(health.find((h) => h.provider === "openai")?.lastError).toContain("[redacted]");
    expect(health.find((h) => h.provider === "groq")?.lastError).toContain("[redacted]");
  });

  it("falls back to cloud provider when local sherpa-onnx worker hits hard timeout", async () => {
    const parakeetBytes = Buffer.from("parakeet-timeout-test");
    const vadBytes = Buffer.from("vad-timeout-test");
    const catalog = makeSmallCatalog({ parakeetEncoder: parakeetBytes, vadBytes });

    const cloudFetchImpl = vi.fn<VoiceDictationFetch>(async (input) => {
      expect(String(input)).toBe(OPENAI_TRANSCRIPTION_URL);
      return new Response(JSON.stringify({ text: "rescued by openai after local timeout" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const layer = makeVoiceDictationServiceLayer({
      qooqiHome: tempHome,
      desktopFlavor: "development",
      initialConfig: { utteranceTimeoutMs: 1_000 },
      modelCatalog: catalog,
      modelFetchImpl: async () => new Response(parakeetBytes, { status: 200 }),
      resolveModelHostAddresses: async () => ["93.184.216.34"],
      cloudFetchImpl,
      workerOptions: {
        workerLaunch: { command: process.execPath, args: [workerScriptPath] },
        utteranceTimeoutMs: 160,
        idleUnloadMs: 60_000,
      },
    });

    const transcribed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* VoiceDictationService;
          yield* service.downloadModel("parakeet-tdt-0.6b-v3-int8");
          yield* service.setCloudProviderApiKey({
            provider: "openai",
            apiKey: "sk-proj-timeoutFallbackKey_123456",
          });
          // Force short timeout by updating config? Use minimum 1000ms schema or worker default;
          // wait: config.utteranceTimeoutMs is passed to workerHost.transcribe, so test at 1000ms.
          return yield* service.transcribe(makeWavRequest({ prompt: "SIMULATE_LOCAL_TIMEOUT" }));
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(transcribed.provider).toBe("openai");
    expect(transcribed.text).toBe("rescued by openai after local timeout");
    expect(transcribed.fallbackUsed).toBe(true);
    expect(transcribed.attempts[0]).toMatchObject({
      provider: "local-sherpa-onnx",
      outcome: "failed",
      reasonCode: "WORKER_TIMEOUT",
    });
  });

  it("supports opt-in codex-legacy fallback only when enabled and 24 kHz WAV invariants match", async () => {
    const legacySpy = vi.fn(async () => ({ text: "legacy codex transcript" }));
    const wav24k = encodePcm16AsWav(Buffer.alloc(160, 0x02), 24_000, 1);

    const layer = makeVoiceDictationServiceLayer({
      qooqiHome: tempHome,
      desktopFlavor: "cua",
      initialConfig: { allowLegacyCodexFallback: true },
      legacyTranscriber: legacySpy,
      workerOptions: {
        runtimeBinaryPath: path.join(tempHome, "missing-sherpa-binary"),
      },
    });

    const transcribed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* VoiceDictationService;
          return yield* service.transcribe({
            mimeType: "audio/wav",
            sampleRateHz: 24_000,
            channels: 1,
            durationMs: 1_000,
            audioBase64: wav24k.toString("base64"),
            allowFallback: true,
          });
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(legacySpy).toHaveBeenCalledTimes(1);
    expect(transcribed.provider).toBe("codex-legacy");
    expect(transcribed.text).toBe("legacy codex transcript");
    expect(transcribed.fallbackUsed).toBe(true);
  });

  it("returns redacted ALL_PROVIDERS_FAILED error when every provider fails or is unconfigured", async () => {
    const secretKey = "sk-proj-AllFailSecretKey_999888";
    const layer = makeVoiceDictationServiceLayer({
      qooqiHome: tempHome,
      desktopFlavor: "remote",
      cloudFetchImpl: async () =>
        new Response(JSON.stringify({ error: { message: `Denied key ${secretKey}` } }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
      workerOptions: {
        runtimeBinaryPath: path.join(tempHome, "missing-sherpa-binary"),
      },
    });

    const err = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* VoiceDictationService;
          yield* service.setCloudProviderApiKey({ provider: "openai", apiKey: secretKey });
          return yield* Effect.flip(service.transcribe(makeWavRequest()));
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(err.code).toBe("ALL_PROVIDERS_FAILED");
    expect(err.message).not.toContain(secretKey);
    expect(err.message).toContain("[redacted]");
    expect(err.attempts?.length).toBe(5);
  });

  it("respects preferredProvider with allowFallback=false and rejects concurrent excess via VoiceUploadAdmissionGate", async () => {
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let inFlightCalls = 0;

    const cloudFetchImpl = vi.fn<VoiceDictationFetch>(async (input) => {
      const url = String(input);
      if (url === OPENAI_TRANSCRIPTION_URL) {
        inFlightCalls += 1;
        await firstBlocked;
        return new Response(JSON.stringify({ text: "openai ok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ text: "groq ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const layer = makeVoiceDictationServiceLayer({
      qooqiHome: tempHome,
      desktopFlavor: "remote",
      cloudFetchImpl,
      workerOptions: {
        runtimeBinaryPath: path.join(tempHome, "missing-sherpa-binary"),
      },
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* VoiceDictationService;
          yield* service.setCloudProviderApiKey({
            provider: "openai",
            apiKey: "sk-proj-PreferredOnlyKey_123456",
          });
          yield* service.setCloudProviderApiKey({
            provider: "groq",
            apiKey: "gsk_PreferredOnlyKey_654321",
          });

          // Direct preferredProvider with allowFallback=false skips everything else.
          const groqOnly = yield* service.transcribe(
            makeWavRequest({ preferredProvider: "groq", allowFallback: false }),
          );
          expect(groqOnly.provider).toBe("groq");
          expect(groqOnly.attempts).toHaveLength(1);

          // Admission gate caps concurrent utterances at 2: 3rd concurrent request fails with CAPACITY_EXCEEDED.
          const req1 = Effect.runPromise(
            service.transcribe(
              makeWavRequest({ preferredProvider: "openai", allowFallback: false }),
            ),
          );
          const req2 = Effect.runPromise(
            service.transcribe(
              makeWavRequest({ preferredProvider: "openai", allowFallback: false }),
            ),
          );

          // Wait until both in-flight cloud requests are active.
          yield* Effect.promise(() =>
            vi.waitFor(() => {
              expect(inFlightCalls).toBe(2);
            }),
          );

          const capErr = yield* Effect.flip(
            service.transcribe(makeWavRequest({ preferredProvider: "groq", allowFallback: false })),
          );
          expect(capErr.code).toBe("CAPACITY_EXCEEDED");

          releaseFirst();
          const [r1, r2] = yield* Effect.promise(() => Promise.all([req1, req2]));
          expect(r1.text).toBe("openai ok");
          expect(r2.text).toBe("openai ok");
        }).pipe(Effect.provide(layer)),
      ),
    );
  });
});
