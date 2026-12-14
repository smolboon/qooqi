// FILE: voiceTranscription.test.ts
// Purpose: Verifies ChatGPT-session voice transcription, Stable legacy preservation,
//          non-Stable decoupled VoiceDictationService fast path (local & cloud),
//          seamless fallback, admission-gate enforcement, and zero secret leakage.
// Layer: Server test
// Exports: Vitest cases
// Depends on: voiceTranscription utility, VoiceDictationService, and mocked responses.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { ServerVoiceTranscriptionInput } from "@qooqi/contracts";
import {
  QOOQI_DESKTOP_BUNDLE_ID_ENV,
  QOOQI_PRODUCTION_BUNDLE_ID,
  QOOQI_REMOTE_BUNDLE_ID,
} from "@qooqi/shared/desktopIdentity";
import { outboundHttp, type OutboundHttpResponse } from "@qooqi/shared/outboundHttp";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearRegisteredSecrets, registerSecretValue } from "./secrets/runtimeSecretRedaction.ts";
import { encodePcm16AsWav } from "./voiceDictation/audioValidation.ts";
import {
  OPENAI_TRANSCRIPTION_URL,
  type VoiceDictationFetch,
} from "./voiceDictation/cloudTranscriptionProviders.ts";
import { VoiceDictationError } from "./voiceDictation/errors.ts";
import { makeVoiceDictationServiceLayer } from "./voiceDictation/Layers/VoiceDictationService.ts";
import {
  VoiceDictationService,
  type VoiceDictationServiceShape,
} from "./voiceDictation/Services/VoiceDictationService.ts";
import {
  isOfflineVoiceDictationFeatureEnabled,
  transcribeVoiceWithChatGptSession,
} from "./voiceTranscription";
import {
  VOICE_UPLOAD_CAPACITY_ERROR_MESSAGE,
  VoiceUploadAdmissionGate,
} from "./voiceUploadAdmission.ts";

const WAV_BASE64 = encodePcm16AsWav(Buffer.alloc(320, 0x05), 24_000, 1).toString("base64");

const baseRequest: ServerVoiceTranscriptionInput = {
  provider: "codex",
  cwd: "/tmp/project",
  mimeType: "audio/wav",
  sampleRateHz: 24_000,
  durationMs: 1_000,
  audioBase64: WAV_BASE64,
};

function outboundJson(body: unknown, status = 200): OutboundHttpResponse {
  return {
    status,
    headers: new Headers({ "content-type": "application/json" }),
    body: new TextEncoder().encode(JSON.stringify(body)),
    url: "https://chatgpt.com/backend-api/transcribe",
  };
}

function makeStubVoiceDictationService(
  overrides: Partial<VoiceDictationServiceShape>,
): VoiceDictationServiceShape {
  return {
    enabled: true,
    rootDir: "/tmp/voice-models-stub",
    transcribe: () =>
      Effect.fail(
        new VoiceDictationError({
          code: "ALL_PROVIDERS_FAILED",
          message: "No providers configured.",
        }),
      ),
    getConfig: () => Effect.die("unused"),
    updateConfig: () => Effect.die("unused"),
    setCloudProviderApiKey: () => Effect.die("unused"),
    removeCloudProviderApiKey: () => Effect.die("unused"),
    listModelCatalog: () => Effect.die("unused"),
    listInstalledModels: () => Effect.die("unused"),
    downloadModel: () => Effect.die("unused"),
    verifyModel: () => Effect.die("unused"),
    removeModel: () => Effect.die("unused"),
    unloadLocalWorker: () => Effect.void,
    getProviderHealth: () => Effect.succeed([]),
    getStatusSnapshot: () => Effect.die("unused"),
    ...overrides,
  };
}

let tempHome: string | null = null;

beforeEach(() => {
  clearRegisteredSecrets();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  tempHome = null;
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  clearRegisteredSecrets();
  if (tempHome) {
    await fs.rm(tempHome, { recursive: true, force: true });
    tempHome = null;
  }
});

describe("transcribeVoiceWithChatGptSession", () => {
  it("uses the ChatGPT transcription backend", async () => {
    const request = vi
      .spyOn(outboundHttp, "request")
      .mockResolvedValue(outboundJson({ text: "hello" }));

    await transcribeVoiceWithChatGptSession({
      request: baseRequest,
      resolveAuth: async () => ({ token: "chatgpt-token" }),
    });

    const outbound = request.mock.calls[0]?.[0];
    expect(outbound?.url).toBe("https://chatgpt.com/backend-api/transcribe");
    expect(new TextDecoder().decode(outbound?.body as Uint8Array)).not.toContain('name="model"');
  });

  it("refreshes the ChatGPT session once when the upload is unauthorized", async () => {
    const request = vi
      .spyOn(outboundHttp, "request")
      .mockResolvedValueOnce(outboundJson({}, 401))
      .mockResolvedValueOnce(outboundJson({ text: "hello" }));
    const resolveAuth = vi.fn(async (refreshToken: boolean) => ({
      token: refreshToken ? "fresh-chatgpt-token" : "stale-chatgpt-token",
    }));

    await transcribeVoiceWithChatGptSession({
      request: baseRequest,
      resolveAuth,
    });

    expect(resolveAuth).toHaveBeenNthCalledWith(1, false);
    expect(resolveAuth).toHaveBeenNthCalledWith(2, true);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("rejects a provider-returned transcription origin before forwarding the token", async () => {
    await expect(
      transcribeVoiceWithChatGptSession({
        request: baseRequest,
        resolveAuth: async () => ({
          token: "chatgpt-token",
          transcriptionUrl: "https://attacker.example/transcribe",
        }),
      }),
    ).rejects.toThrow(/not allowed/u);
  });

  it("preserves 100% legacy ChatGPT transcription on Stable (production) without touching VoiceDictationService", async () => {
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_PRODUCTION_BUNDLE_ID);
    expect(isOfflineVoiceDictationFeatureEnabled()).toBe(false);

    const request = vi
      .spyOn(outboundHttp, "request")
      .mockResolvedValue(outboundJson({ text: "legacy stable transcript" }));
    const resolveAuth = vi.fn(async () => ({ token: "stable-chatgpt-token" }));
    const transcribeSpy = vi.fn();
    const voiceDictation = makeStubVoiceDictationService({
      enabled: true,
      transcribe: transcribeSpy,
    });

    const result = await transcribeVoiceWithChatGptSession({
      request: baseRequest,
      resolveAuth,
      voiceDictation,
    });

    expect(result).toEqual({ text: "legacy stable transcript" });
    expect(transcribeSpy).not.toHaveBeenCalled();
    expect(resolveAuth).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
  });

  it("uses decoupled local sherpa-onnx VoiceDictationService fast path on non-Stable without invoking Codex", async () => {
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_REMOTE_BUNDLE_ID);
    expect(isOfflineVoiceDictationFeatureEnabled()).toBe(true);

    const outboundSpy = vi.spyOn(outboundHttp, "request");
    const resolveAuth = vi.fn(async () => ({ token: "should-not-be-called" }));
    const transcribeSpy = vi.fn(() =>
      Effect.succeed({
        text: "hello from local sherpa",
        provider: "local-sherpa-onnx" as const,
        modelId: "parakeet-tdt-0.6b-v3-int8",
        durationMs: 1_000,
        processingMs: 14,
        fallbackUsed: false,
        attempts: [
          { provider: "local-sherpa-onnx" as const, outcome: "succeeded" as const, durationMs: 14 },
        ],
      }),
    );

    const result = await transcribeVoiceWithChatGptSession({
      request: {
        ...baseRequest,
        // Decoupled service supports 16 kHz WAV as well as 24 kHz WAV
        sampleRateHz: 16_000,
        audioBase64: encodePcm16AsWav(Buffer.alloc(320, 0x03), 16_000, 1).toString("base64"),
      },
      resolveAuth,
      voiceDictation: makeStubVoiceDictationService({ transcribe: transcribeSpy }),
    });

    expect(result).toEqual({ text: "hello from local sherpa" });
    expect(transcribeSpy).toHaveBeenCalledOnce();
    expect(resolveAuth).not.toHaveBeenCalled();
    expect(outboundSpy).not.toHaveBeenCalled();
  });

  it("uses real VoiceDictationService cloud fast path on non-Stable and falls back seamlessly to Codex when unconfigured", async () => {
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_REMOTE_BUNDLE_ID);
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-voice-bridge-"));

    // 1. Configured real VoiceDictationService (OpenAI cloud provider) succeeds without Codex
    const openaiKey = "sk-proj-testvoicekey1234567890abcdef";
    const cloudFetch = vi.fn<VoiceDictationFetch>(async (url) => {
      expect(url).toBe(OPENAI_TRANSCRIPTION_URL);
      return new Response(JSON.stringify({ text: "hello from cloud openai" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const configuredLayer = makeVoiceDictationServiceLayer({
      qooqiHome: tempHome,
      desktopFlavor: "remote",
      cloudFetchImpl: cloudFetch,
      workerOptions: {
        resolveRuntime: async () => ({ available: false, reason: "no local runtime in test" }),
      },
    });

    const configuredResult = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const voiceDictation = yield* VoiceDictationService;
          yield* voiceDictation.setCloudProviderApiKey({ provider: "openai", apiKey: openaiKey });
          const resolveAuth = vi.fn(async () => ({ token: "unused-codex-token" }));
          const out = yield* Effect.promise(() =>
            transcribeVoiceWithChatGptSession({
              request: baseRequest,
              resolveAuth,
              voiceDictation,
            }),
          );
          expect(resolveAuth).not.toHaveBeenCalled();
          return out;
        }).pipe(Effect.provide(configuredLayer)),
      ),
    );
    expect(configuredResult).toEqual({ text: "hello from cloud openai" });
    expect(cloudFetch).toHaveBeenCalledOnce();

    // 2. Unconfigured real VoiceDictationService (no local runtime, no cloud keys) falls back seamlessly to Codex
    const unconfiguredHome = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-voice-unconfigured-"));
    try {
      const outboundSpy = vi
        .spyOn(outboundHttp, "request")
        .mockResolvedValue(outboundJson({ text: "fallback codex transcript" }));
      const resolveAuth = vi.fn(async () => ({ token: "fallback-codex-token" }));
      const fallbackReasons: string[] = [];

      const unconfiguredLayer = makeVoiceDictationServiceLayer({
        qooqiHome: unconfiguredHome,
        desktopFlavor: "remote",
        workerOptions: {
          resolveRuntime: async () => ({ available: false, reason: "no local runtime" }),
        },
      });

      const fallbackResult = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const voiceDictation = yield* VoiceDictationService;
            return yield* Effect.promise(() =>
              transcribeVoiceWithChatGptSession({
                request: baseRequest,
                resolveAuth,
                voiceDictation,
                onDecoupledFallback: (reason) => {
                  fallbackReasons.push(reason);
                },
              }),
            );
          }).pipe(Effect.provide(unconfiguredLayer)),
        ),
      );

      expect(fallbackResult).toEqual({ text: "fallback codex transcript" });
      expect(resolveAuth).toHaveBeenCalledOnce();
      expect(outboundSpy).toHaveBeenCalledOnce();
      expect(fallbackReasons).toHaveLength(1);
    } finally {
      await fs.rm(unconfiguredHome, { recursive: true, force: true });
    }
  });

  it("enforces VoiceUploadAdmissionGate limits without bypassing to Codex and releases slots cleanly", async () => {
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_REMOTE_BUNDLE_ID);

    // 1. Caller admissionGate at capacity -> rejects before calling voiceDictation or Codex
    const gate = new VoiceUploadAdmissionGate(1);
    const holdSlot = gate.tryAcquire();
    expect(holdSlot).not.toBeNull();

    const transcribeSpy = vi.fn();
    const resolveAuth = vi.fn(async () => ({ token: "token" }));

    await expect(
      transcribeVoiceWithChatGptSession({
        request: baseRequest,
        resolveAuth,
        admissionGate: gate,
        voiceDictation: makeStubVoiceDictationService({ transcribe: transcribeSpy }),
      }),
    ).rejects.toThrow(VOICE_UPLOAD_CAPACITY_ERROR_MESSAGE);
    expect(transcribeSpy).not.toHaveBeenCalled();
    expect(resolveAuth).not.toHaveBeenCalled();

    holdSlot?.();

    // 2. VoiceDictationService CAPACITY_EXCEEDED must NOT fall back to Codex
    const capacityService = makeStubVoiceDictationService({
      transcribe: () =>
        Effect.fail(
          new VoiceDictationError({
            code: "CAPACITY_EXCEEDED",
            message: VOICE_UPLOAD_CAPACITY_ERROR_MESSAGE,
            retryable: true,
          }),
        ),
    });

    await expect(
      transcribeVoiceWithChatGptSession({
        request: baseRequest,
        resolveAuth,
        admissionGate: gate,
        voiceDictation: capacityService,
      }),
    ).rejects.toThrow(VOICE_UPLOAD_CAPACITY_ERROR_MESSAGE);
    expect(resolveAuth).not.toHaveBeenCalled();

    // Slot must have been released after the rejected attempt
    const afterRelease = gate.tryAcquire();
    expect(afterRelease).not.toBeNull();
    afterRelease?.();
  });

  it("propagates aborts without falling back and scrubs registered/session secrets from all error paths", async () => {
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_REMOTE_BUNDLE_ID);
    const runtimeSecret = "runtime-voice-secret-token-778899";
    const sessionToken = "chatgpt-session-secret-11223344";
    registerSecretValue(runtimeSecret);

    // 1. Aborted signal does not fall back to Codex
    const controller = new AbortController();
    controller.abort();
    const resolveAuthAbort = vi.fn(async () => ({ token: sessionToken }));
    await expect(
      transcribeVoiceWithChatGptSession({
        request: baseRequest,
        resolveAuth: resolveAuthAbort,
        signal: controller.signal,
        voiceDictation: makeStubVoiceDictationService({}),
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(resolveAuthAbort).not.toHaveBeenCalled();

    // 2. Leaky decoupled failure is redacted before onDecoupledFallback, and leaky Codex error scrubs secrets
    const fallbackReasons: string[] = [];
    vi.spyOn(outboundHttp, "request").mockResolvedValue(
      outboundJson(
        {
          error: {
            message: `Upstream failed for Bearer ${sessionToken} and ${runtimeSecret}`,
          },
        },
        502,
      ),
    );

    const leakyVoiceService = makeStubVoiceDictationService({
      transcribe: () =>
        Effect.fail(
          new VoiceDictationError({
            code: "PROVIDER_HTTP_ERROR",
            message: `Cloud rejected Authorization: Bearer sk-live-secret1234567890 and ${runtimeSecret}`,
          }),
        ),
    });

    let caughtMessage = "";
    try {
      await transcribeVoiceWithChatGptSession({
        request: baseRequest,
        resolveAuth: async () => ({ token: sessionToken }),
        voiceDictation: leakyVoiceService,
        onDecoupledFallback: (reason) => {
          fallbackReasons.push(reason);
        },
      });
    } catch (error) {
      caughtMessage = error instanceof Error ? error.message : String(error);
    }

    expect(fallbackReasons).toHaveLength(1);
    expect(fallbackReasons[0]).not.toContain("sk-live-secret1234567890");
    expect(fallbackReasons[0]).not.toContain(runtimeSecret);

    expect(caughtMessage).toContain("Upstream failed");
    expect(caughtMessage).not.toContain(sessionToken);
    expect(caughtMessage).not.toContain(runtimeSecret);
  });
});
