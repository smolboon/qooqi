// FILE: cloudTranscriptionProviders.ts
// Purpose: Clean-room HTTPS transcription clients for OpenAI Whisper, Groq, and
//          ElevenLabs with strict HTTPS host/path pinning (`redirect: "error"`),
//          <= 25 MiB audio cap, timeout guard, injectable fetch, 0600 credential
//          store, and secret-free error mapping.
// Layer: Server voice dictation cloud fallback

import {
  VOICE_DICTATION_DEFAULT_UTTERANCE_TIMEOUT_MS,
  VOICE_DICTATION_MAX_AUDIO_BYTES,
  VOICE_DICTATION_MAX_TRANSCRIPT_CHARS,
  type CloudVoiceDictationProviderKind,
  type VoiceDictationRequest,
} from "@qooqi/contracts";
import { encodeOutboundMultipart } from "@qooqi/shared/outboundHttp";
import { assertJsonWithinLimits } from "@qooqi/shared/outboundHttpPolicy";

import { discardResponseBody } from "../httpResponseBounds.ts";
import { registerSecretValue, unregisterSecretValue } from "../secrets/runtimeSecretRedaction.ts";
import { decodeAndValidateVoiceAudio, ensureWavBuffer } from "./audioValidation.ts";
import { VoiceDictationError } from "./errors.ts";
import { redactVoiceErrorMessage, voiceCredentialFingerprint } from "./redaction.ts";
import { readVoicePrivateJsonFile, writeVoicePrivateJsonFile } from "./voiceModelsPaths.ts";

export const VOICE_CREDENTIALS_FILE = "credentials.json";
export const CLOUD_VOICE_MAX_RESPONSE_BYTES = 1 * 1024 * 1024;
const CLOUD_MULTIPART_OVERHEAD_BYTES = 64 * 1024;
const CLOUD_API_KEY_MIN_LENGTH = 8;
const INVALID_HEADER_SECRET_PATTERN = /[\r\n\s]/u;

export const OPENAI_TRANSCRIPTION_URL = "https://api.openai.com/v1/audio/transcriptions";
export const GROQ_TRANSCRIPTION_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
export const ELEVENLABS_TRANSCRIPTION_URL = "https://api.elevenlabs.io/v1/speech-to-text";

export interface CloudProviderEndpointSpec {
  readonly provider: CloudVoiceDictationProviderKind;
  readonly url: string;
  readonly hostname: string;
  readonly pathname: string;
  readonly defaultModel: string;
  readonly authHeader: "Authorization" | "xi-api-key";
}

export const CLOUD_PROVIDER_ENDPOINTS: Readonly<
  Record<CloudVoiceDictationProviderKind, CloudProviderEndpointSpec>
> = {
  openai: {
    provider: "openai",
    url: OPENAI_TRANSCRIPTION_URL,
    hostname: "api.openai.com",
    pathname: "/v1/audio/transcriptions",
    defaultModel: "whisper-1",
    authHeader: "Authorization",
  },
  groq: {
    provider: "groq",
    url: GROQ_TRANSCRIPTION_URL,
    hostname: "api.groq.com",
    pathname: "/openai/v1/audio/transcriptions",
    defaultModel: "whisper-large-v3-turbo",
    authHeader: "Authorization",
  },
  elevenlabs: {
    provider: "elevenlabs",
    url: ELEVENLABS_TRANSCRIPTION_URL,
    hostname: "api.elevenlabs.io",
    pathname: "/v1/speech-to-text",
    defaultModel: "scribe_v1",
    authHeader: "xi-api-key",
  },
};

export type VoiceDictationFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

interface StoredCloudCredential {
  readonly apiKey: string;
  readonly fingerprint: string;
  readonly updatedAt: string;
}

interface PersistedVoiceCredentialsFile {
  readonly version: 1;
  readonly providers: Partial<Record<CloudVoiceDictationProviderKind, StoredCloudCredential>>;
}

export interface VoiceCredentialSummary {
  readonly provider: CloudVoiceDictationProviderKind;
  readonly configured: boolean;
  readonly fingerprint: string | null;
}

/**
 * Validates that a cloud transcription URL matches the exact pinned HTTPS
 * origin and path for `provider` (no HTTP, no custom ports, no userinfo,
 * no path traversal, no query/fragment injection).
 */
export function validateCloudTranscriptionUrl(
  provider: CloudVoiceDictationProviderKind,
  rawUrl: string | URL,
): URL {
  const spec = CLOUD_PROVIDER_ENDPOINTS[provider];
  const rawString = rawUrl instanceof URL ? rawUrl.toString() : rawUrl;
  const rawBeforeQuery = rawString.split(/[?#]/, 1)[0] ?? "";
  let decodedPathPart: string;
  try {
    decodedPathPart = decodeURIComponent(rawBeforeQuery);
  } catch {
    throw new VoiceDictationError({
      code: "HOST_PIN_VIOLATION",
      provider,
      message: `${provider} transcription URL contains malformed percent-encoding.`,
    });
  }
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(decodedPathPart) || decodedPathPart.includes("\\")) {
    throw new VoiceDictationError({
      code: "HOST_PIN_VIOLATION",
      provider,
      message: `${provider} transcription URL contains disallowed path traversal.`,
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(rawString);
  } catch {
    throw new VoiceDictationError({
      code: "HOST_PIN_VIOLATION",
      provider,
      message: `Invalid ${provider} transcription endpoint URL.`,
    });
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== spec.hostname ||
    parsed.pathname !== spec.pathname ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new VoiceDictationError({
      code: "HOST_PIN_VIOLATION",
      provider,
      message: `${provider} transcription client refuses non-pinned endpoint "${parsed.origin}${parsed.pathname}"; only ${spec.url} is allowed.`,
    });
  }

  return parsed;
}

function validateApiKey(provider: CloudVoiceDictationProviderKind, rawKey: string): string {
  const trimmed = rawKey.trim();
  if (
    trimmed.length < CLOUD_API_KEY_MIN_LENGTH ||
    trimmed.includes("\0") ||
    INVALID_HEADER_SECRET_PATTERN.test(trimmed)
  ) {
    throw new VoiceDictationError({
      code: "INVALID_CONFIG",
      provider,
      message: `${provider} API key must be at least ${CLOUD_API_KEY_MIN_LENGTH} non-whitespace characters without control characters.`,
    });
  }
  return trimmed;
}

/**
 * Isolated `0600` credential store for OpenAI, Groq, and ElevenLabs voice
 * dictation API keys under `<qooqiHome>/userdata/voice-models/credentials.json`.
 * Registers every stored/loaded secret in Qooqi's runtime redaction registry
 * and exposes only non-reversible 16-hex fingerprints in summaries.
 */
export class VoiceDictationCredentialStore {
  private readonly rootDir: string;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;
  private loaded = false;
  private credentials: Partial<Record<CloudVoiceDictationProviderKind, StoredCloudCredential>> = {};
  private mutex: Promise<void> = Promise.resolve();

  constructor(options: {
    readonly rootDir: string;
    readonly now?: () => number;
    readonly platform?: NodeJS.Platform;
  }) {
    this.rootDir = options.rootDir;
    this.now = options.now ?? (() => Date.now());
    this.platform = options.platform ?? process.platform;
  }

  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.mutex.then(operation, operation);
    this.mutex = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    const disk = await readVoicePrivateJsonFile<PersistedVoiceCredentialsFile>(
      this.rootDir,
      VOICE_CREDENTIALS_FILE,
      this.platform,
    );
    if (disk && disk.version === 1 && typeof disk.providers === "object" && disk.providers) {
      const next: Partial<Record<CloudVoiceDictationProviderKind, StoredCloudCredential>> = {};
      for (const provider of ["openai", "groq", "elevenlabs"] as const) {
        const entry = disk.providers[provider];
        if (
          entry &&
          typeof entry.apiKey === "string" &&
          entry.apiKey.trim().length >= CLOUD_API_KEY_MIN_LENGTH
        ) {
          const cleanKey = entry.apiKey.trim();
          registerSecretValue(cleanKey);
          next[provider] = {
            apiKey: cleanKey,
            fingerprint: voiceCredentialFingerprint(cleanKey),
            updatedAt:
              typeof entry.updatedAt === "string"
                ? entry.updatedAt
                : new Date(this.now()).toISOString(),
          };
        }
      }
      this.credentials = next;
    }
    this.loaded = true;
  }

  private async persist(
    providers: Partial<Record<CloudVoiceDictationProviderKind, StoredCloudCredential>> = this
      .credentials,
  ): Promise<void> {
    await writeVoicePrivateJsonFile(
      this.rootDir,
      VOICE_CREDENTIALS_FILE,
      {
        version: 1,
        providers,
      } satisfies PersistedVoiceCredentialsFile,
      this.platform,
    );
  }

  async setApiKey(
    provider: CloudVoiceDictationProviderKind,
    apiKey: string,
  ): Promise<{ readonly provider: CloudVoiceDictationProviderKind; readonly fingerprint: string }> {
    return this.runExclusive(async () => {
      await this.ensureLoaded();
      const validated = validateApiKey(provider, apiKey);
      const previous = this.credentials[provider];
      const fingerprint = voiceCredentialFingerprint(validated);
      const nextCredentials: Partial<
        Record<CloudVoiceDictationProviderKind, StoredCloudCredential>
      > = {
        ...this.credentials,
        [provider]: {
          apiKey: validated,
          fingerprint,
          updatedAt: new Date(this.now()).toISOString(),
        },
      };
      registerSecretValue(validated);
      try {
        await this.persist(nextCredentials);
      } catch (error) {
        if (!previous || previous.apiKey !== validated) {
          unregisterSecretValue(validated);
        }
        throw error;
      }
      if (previous && previous.apiKey !== validated) {
        unregisterSecretValue(previous.apiKey);
      }
      this.credentials = nextCredentials;
      return { provider, fingerprint };
    });
  }

  async removeApiKey(provider: CloudVoiceDictationProviderKind): Promise<boolean> {
    return this.runExclusive(async () => {
      await this.ensureLoaded();
      const existing = this.credentials[provider];
      if (!existing) return false;
      const next = { ...this.credentials };
      delete next[provider];
      await this.persist(next);
      this.credentials = next;
      unregisterSecretValue(existing.apiKey);
      return true;
    });
  }

  async getApiKey(provider: CloudVoiceDictationProviderKind): Promise<string | null> {
    return this.runExclusive(async () => {
      await this.ensureLoaded();
      return this.credentials[provider]?.apiKey ?? null;
    });
  }

  async getSummary(provider: CloudVoiceDictationProviderKind): Promise<VoiceCredentialSummary> {
    return this.runExclusive(async () => {
      await this.ensureLoaded();
      const entry = this.credentials[provider];
      return {
        provider,
        configured: Boolean(entry),
        fingerprint: entry?.fingerprint ?? null,
      };
    });
  }
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  provider: CloudVoiceDictationProviderKind,
  signal: AbortSignal,
): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discardResponseBody(response);
    throw new VoiceDictationError({
      code: "PROVIDER_HTTP_ERROR",
      provider,
      statusCode: response.status,
      message: `${provider} transcription response exceeded the ${maxBytes}-byte limit.`,
      retryable: true,
    });
  }
  if (signal.aborted) {
    await discardResponseBody(response);
    throw signal.reason ?? new Error("Aborted");
  }
  if (!response.body) return "";

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined);
        throw signal.reason ?? new Error("Aborted");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new VoiceDictationError({
          code: "PROVIDER_HTTP_ERROR",
          provider,
          statusCode: response.status,
          message: `${provider} transcription response exceeded the ${maxBytes}-byte limit.`,
          retryable: true,
        });
      }
      chunks.push(value);
    }
    if (signal.aborted) {
      throw signal.reason ?? new Error("Aborted");
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors when the stream was already cancelled or closed.
    }
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function readStringField(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function extractCloudErrorDetail(bodyText: string, apiKey: string): string | null {
  const trimmed = bodyText.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: unknown } | string;
      detail?: { message?: unknown } | string;
      message?: unknown;
    };
    assertJsonWithinLimits(parsed, { maxDepth: 16, maxNodes: 2_000 });
    const rawDetail =
      (typeof parsed.error === "object" && parsed.error !== null
        ? readStringField(parsed.error.message)
        : readStringField(parsed.error)) ??
      (typeof parsed.detail === "object" && parsed.detail !== null
        ? readStringField(parsed.detail.message)
        : readStringField(parsed.detail)) ??
      readStringField(parsed.message);
    if (rawDetail) {
      return redactVoiceErrorMessage(rawDetail, [apiKey]);
    }
  } catch {
    // Fall back to redacted plain text snippet.
  }
  return redactVoiceErrorMessage(trimmed, [apiKey], 240);
}

export interface CloudTranscriptionInput {
  readonly provider: CloudVoiceDictationProviderKind;
  readonly request: VoiceDictationRequest;
  readonly apiKey: string;
  readonly model?: string;
  readonly language?: string;
  readonly endpointUrl?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: VoiceDictationFetch;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

export interface CloudTranscriptionOutput {
  readonly text: string;
  readonly provider: CloudVoiceDictationProviderKind;
  readonly modelId: string;
  readonly language?: string;
  readonly processingMs: number;
}

/**
 * Clean-room HTTPS transcription request for OpenAI, Groq, or ElevenLabs.
 * Enforces exact HTTPS endpoint pinning, `redirect: "error"`, `<= 25 MiB`
 * audio cap, bounded timeout, and secret-free error mapping.
 */
export async function transcribeWithCloudProvider(
  input: CloudTranscriptionInput,
): Promise<CloudTranscriptionOutput> {
  const spec = CLOUD_PROVIDER_ENDPOINTS[input.provider];
  const now = input.now ?? (() => Date.now());
  const startedAt = now();

  const apiKey = validateApiKey(input.provider, input.apiKey);
  registerSecretValue(apiKey);

  const endpoint = validateCloudTranscriptionUrl(input.provider, input.endpointUrl ?? spec.url);

  // Enforce <= 25 MiB audio cap & WAV/PCM structural validity BEFORE uploading.
  const decoded = decodeAndValidateVoiceAudio(input.request, {
    maxAudioBytes: VOICE_DICTATION_MAX_AUDIO_BYTES,
  });
  const wavBuffer = ensureWavBuffer(decoded, VOICE_DICTATION_MAX_AUDIO_BYTES);

  const modelId = input.model?.trim() || spec.defaultModel;
  const language = input.language?.trim() || input.request.language?.trim();
  const prompt = input.request.prompt?.trim();

  const parts: Array<{
    readonly name: string;
    readonly filename?: string;
    readonly contentType?: string;
    readonly body: string | Uint8Array;
  }> = [
    {
      name: "file",
      filename: "voice.wav",
      contentType: "audio/wav",
      body: wavBuffer,
    },
  ];

  if (input.provider === "elevenlabs") {
    parts.push({ name: "model_id", body: modelId });
    if (language) {
      parts.push({ name: "language_code", body: language });
    }
  } else {
    parts.push({ name: "model", body: modelId });
    parts.push({ name: "response_format", body: "json" });
    if (language) {
      parts.push({ name: "language", body: language });
    }
    if (prompt) {
      parts.push({ name: "prompt", body: prompt });
    }
  }

  const multipart = encodeOutboundMultipart(parts, {
    maxBytes: VOICE_DICTATION_MAX_AUDIO_BYTES + CLOUD_MULTIPART_OVERHEAD_BYTES,
  });

  const headers: Record<string, string> = {
    "Content-Type": multipart.contentType,
    Accept: "application/json",
  };
  if (spec.authHeader === "Authorization") {
    headers.Authorization = `Bearer ${apiKey}`;
  } else {
    headers["xi-api-key"] = apiKey;
  }

  const rawTimeoutMs = input.timeoutMs ?? VOICE_DICTATION_DEFAULT_UTTERANCE_TIMEOUT_MS;
  const timeoutMs =
    Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0
      ? Math.trunc(rawTimeoutMs)
      : VOICE_DICTATION_DEFAULT_UTTERANCE_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;

  const onCallerAbort = () => controller.abort(input.signal?.reason);
  if (input.signal?.aborted) {
    onCallerAbort();
  } else {
    input.signal?.addEventListener("abort", onCallerAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(
      new VoiceDictationError({
        code: "PROVIDER_TIMEOUT",
        provider: input.provider,
        message: `${input.provider} transcription request timed out after ${timeoutMs}ms.`,
        retryable: true,
      }),
    );
  }, timeoutMs);
  timer.unref?.();

  const fetchImpl = input.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));

  try {
    let response: Response;
    try {
      const requestBody: Uint8Array<ArrayBuffer> =
        multipart.body.buffer instanceof ArrayBuffer
          ? new Uint8Array(
              multipart.body.buffer,
              multipart.body.byteOffset,
              multipart.body.byteLength,
            )
          : new Uint8Array(multipart.body);
      response = await fetchImpl(endpoint.toString(), {
        method: "POST",
        redirect: "error",
        headers,
        body: requestBody,
        signal: controller.signal,
      });
    } catch (error) {
      if (timedOut) {
        throw new VoiceDictationError({
          code: "PROVIDER_TIMEOUT",
          provider: input.provider,
          message: `${input.provider} transcription request timed out after ${timeoutMs}ms.`,
          retryable: true,
        });
      }
      if (input.signal?.aborted) {
        throw new VoiceDictationError({
          code: "ABORTED",
          provider: input.provider,
          message: `${input.provider} transcription request was cancelled.`,
          retryable: false,
        });
      }
      // Check if fetch rejected due to redirect: "error".
      const rawMessage = error instanceof Error ? error.message : String(error);
      if (/redirect/i.test(rawMessage)) {
        throw new VoiceDictationError({
          code: "REDIRECT_BLOCKED",
          provider: input.provider,
          message: `${input.provider} transcription refused an HTTP redirect.`,
          retryable: true,
        });
      }
      throw new VoiceDictationError({
        code: "NETWORK_ERROR",
        provider: input.provider,
        message: `${input.provider} transcription network error: ${redactVoiceErrorMessage(error, [apiKey])}`,
        retryable: true,
      });
    }

    if (response.status >= 300 && response.status < 400) {
      await discardResponseBody(response);
      throw new VoiceDictationError({
        code: "REDIRECT_BLOCKED",
        provider: input.provider,
        statusCode: response.status,
        message: `${input.provider} transcription refused HTTP ${response.status} redirect.`,
        retryable: true,
      });
    }

    let bodyText: string;
    try {
      bodyText = await readBoundedResponseText(
        response,
        CLOUD_VOICE_MAX_RESPONSE_BYTES,
        input.provider,
        controller.signal,
      );
    } catch (error) {
      if (error instanceof VoiceDictationError) throw error;
      if (timedOut) {
        throw new VoiceDictationError({
          code: "PROVIDER_TIMEOUT",
          provider: input.provider,
          message: `${input.provider} transcription request timed out after ${timeoutMs}ms.`,
          retryable: true,
        });
      }
      if (input.signal?.aborted) {
        throw new VoiceDictationError({
          code: "ABORTED",
          provider: input.provider,
          message: `${input.provider} transcription request was cancelled.`,
          retryable: false,
        });
      }
      throw new VoiceDictationError({
        code: "NETWORK_ERROR",
        provider: input.provider,
        message: `${input.provider} transcription network error: ${redactVoiceErrorMessage(error, [apiKey])}`,
        retryable: true,
      });
    }

    if (response.status === 401 || response.status === 403) {
      const detail = extractCloudErrorDetail(bodyText, apiKey);
      throw new VoiceDictationError({
        code: "PROVIDER_AUTH_ERROR",
        provider: input.provider,
        statusCode: response.status,
        message: detail
          ? `${input.provider} transcription authentication failed (HTTP ${response.status}): ${detail}`
          : `${input.provider} transcription authentication failed (HTTP ${response.status}).`,
        retryable: true,
      });
    }

    if (response.status === 429) {
      const detail = extractCloudErrorDetail(bodyText, apiKey);
      throw new VoiceDictationError({
        code: "PROVIDER_RATE_LIMITED",
        provider: input.provider,
        statusCode: response.status,
        message: detail
          ? `${input.provider} transcription rate limited (HTTP 429): ${detail}`
          : `${input.provider} transcription rate limited (HTTP 429).`,
        retryable: true,
      });
    }

    if (response.status < 200 || response.status >= 300) {
      const detail = extractCloudErrorDetail(bodyText, apiKey);
      throw new VoiceDictationError({
        code: "PROVIDER_HTTP_ERROR",
        provider: input.provider,
        statusCode: response.status,
        message: detail
          ? `${input.provider} transcription failed (HTTP ${response.status}): ${detail}`
          : `${input.provider} transcription failed with HTTP ${response.status}.`,
        retryable: true,
      });
    }

    let payload: unknown;
    try {
      payload = JSON.parse(bodyText);
      assertJsonWithinLimits(payload, { maxDepth: 16, maxNodes: 2_000 });
    } catch {
      throw new VoiceDictationError({
        code: "PROVIDER_HTTP_ERROR",
        provider: input.provider,
        statusCode: response.status,
        message: `${input.provider} transcription returned invalid JSON.`,
        retryable: true,
      });
    }

    const record =
      typeof payload === "object" && payload !== null
        ? (payload as {
            text?: unknown;
            transcript?: unknown;
            language?: unknown;
            language_code?: unknown;
          })
        : null;
    const text = readStringField(record?.text) ?? readStringField(record?.transcript);
    if (!text) {
      throw new VoiceDictationError({
        code: "PROVIDER_HTTP_ERROR",
        provider: input.provider,
        statusCode: response.status,
        message: `${input.provider} transcription response did not include any text.`,
        retryable: true,
      });
    }
    if (text.length > VOICE_DICTATION_MAX_TRANSCRIPT_CHARS) {
      throw new VoiceDictationError({
        code: "PROVIDER_HTTP_ERROR",
        provider: input.provider,
        statusCode: response.status,
        message: `${input.provider} transcription exceeded the maximum transcript length.`,
        retryable: true,
      });
    }

    const detectedLanguage =
      readStringField(record?.language) ?? readStringField(record?.language_code) ?? undefined;

    return {
      text,
      provider: input.provider,
      modelId,
      ...(detectedLanguage !== undefined ? { language: detectedLanguage.slice(0, 32) } : {}),
      processingMs: Math.max(0, now() - startedAt),
    };
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onCallerAbort);
  }
}
