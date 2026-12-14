import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { VOICE_DICTATION_MAX_AUDIO_BYTES, type VoiceDictationRequest } from "@qooqi/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearRegisteredSecrets } from "../secrets/runtimeSecretRedaction.ts";
import { encodePcm16AsWav } from "./audioValidation.ts";
import {
  ELEVENLABS_TRANSCRIPTION_URL,
  GROQ_TRANSCRIPTION_URL,
  OPENAI_TRANSCRIPTION_URL,
  VoiceDictationCredentialStore,
  transcribeWithCloudProvider,
  validateCloudTranscriptionUrl,
  type VoiceDictationFetch,
} from "./cloudTranscriptionProviders.ts";

function makeWavRequest(overrides: Partial<VoiceDictationRequest> = {}): VoiceDictationRequest {
  const wav = encodePcm16AsWav(Buffer.alloc(160, 0x05), 16_000, 1);
  return {
    mimeType: "audio/wav",
    sampleRateHz: 16_000,
    channels: 1,
    durationMs: 1_500,
    audioBase64: wav.toString("base64"),
    allowFallback: true,
    ...overrides,
  };
}

describe("cloudTranscriptionProviders", () => {
  let tempDir: string;

  beforeEach(async () => {
    clearRegisteredSecrets();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-voice-cloud-test-"));
  });

  afterEach(async () => {
    clearRegisteredSecrets();
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("strictly pins HTTPS endpoints for OpenAI, Groq, and ElevenLabs", () => {
    expect(validateCloudTranscriptionUrl("openai", OPENAI_TRANSCRIPTION_URL).href).toBe(
      OPENAI_TRANSCRIPTION_URL,
    );
    expect(validateCloudTranscriptionUrl("groq", GROQ_TRANSCRIPTION_URL).href).toBe(
      GROQ_TRANSCRIPTION_URL,
    );
    expect(validateCloudTranscriptionUrl("elevenlabs", ELEVENLABS_TRANSCRIPTION_URL).href).toBe(
      ELEVENLABS_TRANSCRIPTION_URL,
    );

    // Reject HTTP, wrong host, wrong path, custom port, credentials, query params.
    expect(() =>
      validateCloudTranscriptionUrl("openai", "http://api.openai.com/v1/audio/transcriptions"),
    ).toThrow(/refuses non-pinned/);
    expect(() =>
      validateCloudTranscriptionUrl("openai", "https://evil.example/v1/audio/transcriptions"),
    ).toThrow(/refuses non-pinned/);
    expect(() =>
      validateCloudTranscriptionUrl("openai", "https://api.openai.com/v1/chat/completions"),
    ).toThrow(/refuses non-pinned/);
    expect(() =>
      validateCloudTranscriptionUrl(
        "groq",
        "https://api.groq.com:8443/openai/v1/audio/transcriptions",
      ),
    ).toThrow(/refuses non-pinned/);
    expect(() =>
      validateCloudTranscriptionUrl(
        "elevenlabs",
        "https://user:pass@api.elevenlabs.io/v1/speech-to-text",
      ),
    ).toThrow(/refuses non-pinned/);
    expect(() =>
      validateCloudTranscriptionUrl(
        "elevenlabs",
        "https://api.elevenlabs.io/v1/../v1/speech-to-text",
      ),
    ).toThrow(/traversal/);
  });

  it("sends multipart audio with redirect: 'error' and provider-specific auth headers for OpenAI, Groq, and ElevenLabs", async () => {
    const calls: Array<{
      url: string;
      redirect: RequestInit["redirect"];
      headers: Record<string, string>;
      bodyText: string;
    }> = [];

    const fetchImpl = vi.fn<VoiceDictationFetch>(async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const bodyBytes = init?.body as Uint8Array;
      calls.push({
        url: String(input),
        redirect: init?.redirect,
        headers,
        bodyText: new TextDecoder().decode(bodyBytes),
      });
      return new Response(JSON.stringify({ text: "hello cloud", language: "en" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const openaiKey = "sk-proj-openaiTestKey_1234567890";
    const groqKey = "gsk_groqTestKey_1234567890";
    const elevenKey = "xi_elevenLabsTestKey_1234567890";

    const openaiResult = await transcribeWithCloudProvider({
      provider: "openai",
      request: makeWavRequest({ language: "en" }),
      apiKey: openaiKey,
      fetchImpl,
    });
    expect(openaiResult.text).toBe("hello cloud");
    expect(openaiResult.modelId).toBe("whisper-1");

    const groqResult = await transcribeWithCloudProvider({
      provider: "groq",
      request: makeWavRequest({
        mimeType: "audio/pcm",
        audioBase64: Buffer.alloc(64).toString("base64"),
      }),
      apiKey: groqKey,
      fetchImpl,
    });
    expect(groqResult.text).toBe("hello cloud");
    expect(groqResult.modelId).toBe("whisper-large-v3-turbo");

    const elevenResult = await transcribeWithCloudProvider({
      provider: "elevenlabs",
      request: makeWavRequest({ language: "fr" }),
      apiKey: elevenKey,
      fetchImpl,
    });
    expect(elevenResult.text).toBe("hello cloud");
    expect(elevenResult.modelId).toBe("scribe_v1");

    expect(calls).toHaveLength(3);
    expect(calls[0]?.url).toBe(OPENAI_TRANSCRIPTION_URL);
    expect(calls[0]?.redirect).toBe("error");
    expect(calls[0]?.headers.Authorization).toBe(`Bearer ${openaiKey}`);
    expect(calls[0]?.bodyText).toContain('name="model"');
    expect(calls[0]?.bodyText).toContain("whisper-1");

    expect(calls[1]?.url).toBe(GROQ_TRANSCRIPTION_URL);
    expect(calls[1]?.redirect).toBe("error");
    expect(calls[1]?.headers.Authorization).toBe(`Bearer ${groqKey}`);
    // Raw PCM was automatically wrapped in a RIFF/WAVE header before upload.
    expect(calls[1]?.bodyText).toContain("RIFF");
    expect(calls[1]?.bodyText).toContain("WAVE");

    expect(calls[2]?.url).toBe(ELEVENLABS_TRANSCRIPTION_URL);
    expect(calls[2]?.redirect).toBe("error");
    expect(calls[2]?.headers["xi-api-key"]).toBe(elevenKey);
    expect(calls[2]?.headers.Authorization).toBeUndefined();
    expect(calls[2]?.bodyText).toContain('name="model_id"');
    expect(calls[2]?.bodyText).toContain("scribe_v1");
    expect(calls[2]?.bodyText).toContain('name="language_code"');
  });

  it("refuses > 25 MiB audio payloads before making any network request", async () => {
    const fetchImpl = vi.fn<VoiceDictationFetch>();
    // Construct base64 string whose decoded length is 25 MiB + 3 bytes without huge allocation.
    const oversizedBase64 = "AAAA".repeat(Math.ceil((VOICE_DICTATION_MAX_AUDIO_BYTES + 3) / 3));

    await expect(
      transcribeWithCloudProvider({
        provider: "openai",
        request: makeWavRequest({ audioBase64: oversizedBase64 }),
        apiKey: "sk-proj-validKey_12345678",
        fetchImpl,
      }),
    ).rejects.toMatchObject({ code: "INVALID_AUDIO" });

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects HTTP 3xx redirects even if a custom fetch returns a redirect response", async () => {
    const fetchImpl = vi.fn<VoiceDictationFetch>(
      async () =>
        new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } }),
    );

    await expect(
      transcribeWithCloudProvider({
        provider: "openai",
        request: makeWavRequest(),
        apiKey: "sk-proj-validKey_12345678",
        fetchImpl,
      }),
    ).rejects.toMatchObject({ code: "REDIRECT_BLOCKED" });
  });

  it("enforces timeout guard on stalled cloud transcription requests", async () => {
    const fetchImpl = vi.fn<VoiceDictationFetch>(
      async (_url, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        }),
    );

    await expect(
      transcribeWithCloudProvider({
        provider: "groq",
        request: makeWavRequest(),
        apiKey: "gsk_timeoutKey_12345678",
        timeoutMs: 60,
        fetchImpl,
      }),
    ).rejects.toMatchObject({
      code: "PROVIDER_TIMEOUT",
      provider: "groq",
      retryable: true,
    });
  });

  it("never leaks Authorization headers, xi-api-key headers, or raw API keys in error messages", async () => {
    const openaiSecret = "sk-proj-UltraSecretOpenAIKey_99887766";
    const elevenSecret = "xi_UltraSecretElevenKey_55443322";

    // Case 1: upstream HTTP 401 echoes back the Authorization header and raw key.
    const openaiError = await transcribeWithCloudProvider({
      provider: "openai",
      request: makeWavRequest(),
      apiKey: openaiSecret,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: {
              message: `Incorrect API key provided: Authorization: Bearer ${openaiSecret} (${openaiSecret})`,
            },
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
    }).catch((err: unknown) => err);

    expect(openaiError).toMatchObject({ code: "PROVIDER_AUTH_ERROR", statusCode: 401 });
    const openaiMsg = (openaiError as Error).message;
    expect(openaiMsg).not.toContain(openaiSecret);
    expect(openaiMsg).toContain("[redacted]");

    // Case 2: network exception echoes back xi-api-key header and raw key.
    const elevenError = await transcribeWithCloudProvider({
      provider: "elevenlabs",
      request: makeWavRequest(),
      apiKey: elevenSecret,
      fetchImpl: async () => {
        throw new Error(`Socket failed with header xi-api-key: ${elevenSecret}`);
      },
    }).catch((err: unknown) => err);

    expect(elevenError).toMatchObject({ code: "NETWORK_ERROR", provider: "elevenlabs" });
    const elevenMsg = (elevenError as Error).message;
    expect(elevenMsg).not.toContain(elevenSecret);
    expect(elevenMsg).toContain("[redacted]");
  });

  it("persists cloud provider credentials in 0600 storage and exposes only fingerprints", async () => {
    const store = new VoiceDictationCredentialStore({ rootDir: tempDir });
    const saved = await store.setApiKey("groq", "gsk_persistedSecretKey_445566");
    expect(saved.provider).toBe("groq");
    expect(saved.fingerprint).toMatch(/^[a-f0-9]{16}$/);

    if (process.platform !== "win32") {
      const credStat = await fs.stat(path.join(tempDir, "credentials.json"));
      expect(credStat.mode & 0o777).toBe(0o600);
    }

    // Re-load from disk with a fresh instance.
    const reloaded = new VoiceDictationCredentialStore({ rootDir: tempDir });
    const summary = await reloaded.getSummary("groq");
    expect(summary).toEqual({
      provider: "groq",
      configured: true,
      fingerprint: saved.fingerprint,
    });
    expect(await reloaded.getApiKey("groq")).toBe("gsk_persistedSecretKey_445566");

    expect(await reloaded.removeApiKey("groq")).toBe(true);
    expect(await reloaded.getSummary("groq")).toEqual({
      provider: "groq",
      configured: false,
      fingerprint: null,
    });
  });
});
