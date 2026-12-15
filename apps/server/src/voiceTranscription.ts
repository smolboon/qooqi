// FILE: voiceTranscription.ts
// Purpose: Validates Remodex-style WAV payloads, optionally routes non-Stable
//          transcription through the decoupled VoiceDictationService (local
//          sherpa-onnx or cloud providers) with seamless fallback to ChatGPT
//          transcription, and preserves 100% legacy Codex behavior on Stable.
// Layer: Server utility
// Exports: transcribeVoiceWithChatGptSession, isOfflineVoiceDictationFeatureEnabled,
//          tryTranscribeWithVoiceDictationServiceEffect, tryTranscribeWithVoiceDictationService
// Depends on: Optional VoiceDictationService, ChatGPT session auth supplied by Codex callers.

import { Buffer } from "node:buffer";

import {
  SERVER_VOICE_TRANSCRIPTION_MAX_AUDIO_BYTES,
  SERVER_VOICE_TRANSCRIPTION_MAX_CLIP_DURATION_MS,
  VOICE_DICTATION_MAX_AUDIO_BASE64_CHARS,
  VOICE_DICTATION_MAX_CLIP_DURATION_MS,
  VOICE_DICTATION_MAX_SAMPLE_RATE_HZ,
  VOICE_DICTATION_MIN_SAMPLE_RATE_HZ,
  VoiceDictationAudioMimeType,
  type ServerVoiceTranscriptionInput,
  type ServerVoiceTranscriptionResult,
  type VoiceDictationProviderKind,
  type VoiceDictationRequest,
} from "@qooqi/contracts";
import {
  OFFLINE_VOICE_DICTATION_BETA_FEATURE,
  desktopFlavorFromBundleId,
  isBetaFeatureEnabled,
} from "@qooqi/shared/betaFeatures";
import { requestChatGptVoiceTranscription } from "@qooqi/shared/chatGptVoiceTranscription";
import {
  QOOQI_DESKTOP_BUNDLE_ID_ENV,
  type QooqiDesktopFlavor,
} from "@qooqi/shared/desktopIdentity";
import { decodeOutboundJson, type OutboundHttpResponse } from "@qooqi/shared/outboundHttp";
import { Cause, Effect, Exit, Schema } from "effect";

import { VoiceDictationError } from "./voiceDictation/errors.ts";
import { redactVoiceErrorMessage } from "./voiceDictation/redaction.ts";
import type { VoiceDictationServiceShape } from "./voiceDictation/Services/VoiceDictationService.ts";
import {
  VOICE_UPLOAD_CAPACITY_ERROR_MESSAGE,
  type VoiceUploadAdmissionGate,
} from "./voiceUploadAdmission.ts";

export interface ChatGptVoiceAuthContext {
  readonly token: string;
  readonly transcriptionUrl?: string;
}

export interface OfflineVoiceDictationGateOptions {
  /** Explicit desktop flavor override (defaults to `QOOQI_DESKTOP_BUNDLE_ID` env). */
  readonly desktopFlavor?: QooqiDesktopFlavor | "unknown" | undefined;
  /** Explicit feature-gate override (takes highest precedence). */
  readonly isOfflineVoiceDictationEnabled?: (() => boolean) | undefined;
}

export interface DecoupledVoiceDictationAttemptInput extends OfflineVoiceDictationGateOptions {
  readonly request: ServerVoiceTranscriptionInput;
  readonly voiceDictation?: VoiceDictationServiceShape | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly language?: string | undefined;
  readonly prompt?: string | undefined;
  readonly preferredProvider?: VoiceDictationProviderKind | undefined;
}

export type DecoupledVoiceDictationOutcome =
  | {
      readonly kind: "succeeded";
      readonly result: ServerVoiceTranscriptionResult;
      readonly provider: VoiceDictationProviderKind;
    }
  | { readonly kind: "capacity-exceeded" }
  | { readonly kind: "aborted" }
  | { readonly kind: "fallback"; readonly reason: string };

/**
 * Authoritative beta gate check for decoupled offline voice dictation.
 * Always returns `false` on Stable (`production`) builds so legacy Codex
 * transcription behavior remains 100% preserved with zero extra I/O.
 */
export function isOfflineVoiceDictationFeatureEnabled(
  options: OfflineVoiceDictationGateOptions = {},
): boolean {
  if (options.isOfflineVoiceDictationEnabled !== undefined) {
    return options.isOfflineVoiceDictationEnabled();
  }
  const flavor =
    options.desktopFlavor ?? desktopFlavorFromBundleId(process.env[QOOQI_DESKTOP_BUNDLE_ID_ENV]);
  return isBetaFeatureEnabled(OFFLINE_VOICE_DICTATION_BETA_FEATURE, flavor);
}

function createAbortError(): Error {
  const error = new Error("Voice transcription was cancelled.");
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): boolean {
  if (error instanceof VoiceDictationError && error.code === "ABORTED") {
    return true;
  }
  if (error instanceof Error && error.name === "AbortError") {
    return true;
  }
  return false;
}

function toVoiceDictationRequest(
  input: DecoupledVoiceDictationAttemptInput,
): VoiceDictationRequest | null {
  const { request } = input;
  if (!Schema.is(VoiceDictationAudioMimeType)(request.mimeType)) {
    return null;
  }
  if (
    !Number.isSafeInteger(request.sampleRateHz) ||
    request.sampleRateHz < VOICE_DICTATION_MIN_SAMPLE_RATE_HZ ||
    request.sampleRateHz > VOICE_DICTATION_MAX_SAMPLE_RATE_HZ
  ) {
    return null;
  }
  if (
    !Number.isSafeInteger(request.durationMs) ||
    request.durationMs < 1 ||
    request.durationMs > VOICE_DICTATION_MAX_CLIP_DURATION_MS
  ) {
    return null;
  }
  const normalizedBase64 = normalizeBase64(request.audioBase64);
  if (!normalizedBase64 || normalizedBase64.length > VOICE_DICTATION_MAX_AUDIO_BASE64_CHARS) {
    return null;
  }
  return {
    mimeType: request.mimeType,
    sampleRateHz: request.sampleRateHz,
    channels: 1,
    durationMs: request.durationMs,
    audioBase64: normalizedBase64,
    allowFallback: true,
    ...(input.language !== undefined ? { language: input.language } : {}),
    ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
    ...(input.preferredProvider !== undefined
      ? { preferredProvider: input.preferredProvider }
      : {}),
  };
}

/**
 * Effect-native attempt to transcribe via the optional decoupled `VoiceDictationService`
 * (local `sherpa-onnx` -> cloud fallback) on non-Stable builds. Returns a typed outcome
 * so HTTP routes and async callers can cleanly fall back to legacy Codex transcription
 * without leaking secrets or bypassing capacity/abort limits.
 */
export function tryTranscribeWithVoiceDictationServiceEffect(
  input: DecoupledVoiceDictationAttemptInput,
): Effect.Effect<DecoupledVoiceDictationOutcome> {
  if (!isOfflineVoiceDictationFeatureEnabled(input)) {
    return Effect.succeed({
      kind: "fallback",
      reason: "Offline voice dictation is disabled on this server build.",
    });
  }
  if (!input.voiceDictation || !input.voiceDictation.enabled) {
    return Effect.succeed({
      kind: "fallback",
      reason: "Decoupled voice dictation service is unavailable.",
    });
  }
  if (input.signal?.aborted) {
    return Effect.succeed({ kind: "aborted" });
  }

  const dictationRequest = toVoiceDictationRequest(input);
  if (!dictationRequest) {
    return Effect.succeed({
      kind: "fallback",
      reason: "Audio format is incompatible with decoupled voice dictation.",
    });
  }

  const voiceDictation = input.voiceDictation;
  return Effect.exit(
    voiceDictation.transcribe(
      dictationRequest,
      input.signal !== undefined ? { signal: input.signal } : undefined,
    ),
  ).pipe(
    Effect.map((exit): DecoupledVoiceDictationOutcome => {
      if (Exit.isSuccess(exit)) {
        const text = readString(exit.value.text);
        if (!text) {
          return {
            kind: "fallback",
            reason: "Decoupled voice dictation returned an empty transcript.",
          };
        }
        return {
          kind: "succeeded",
          result: { text },
          provider: exit.value.provider,
        };
      }

      if (input.signal?.aborted) {
        return { kind: "aborted" };
      }

      const squashed = Cause.squash(exit.cause);
      if (isAbortError(squashed)) {
        return { kind: "aborted" };
      }
      if (squashed instanceof VoiceDictationError && squashed.code === "CAPACITY_EXCEEDED") {
        return { kind: "capacity-exceeded" };
      }
      return {
        kind: "fallback",
        reason: redactVoiceErrorMessage(squashed),
      };
    }),
  );
}

/** Async wrapper around `tryTranscribeWithVoiceDictationServiceEffect`. */
export async function tryTranscribeWithVoiceDictationService(
  input: DecoupledVoiceDictationAttemptInput,
): Promise<DecoupledVoiceDictationOutcome> {
  return Effect.runPromise(tryTranscribeWithVoiceDictationServiceEffect(input));
}

// Validate the captured WAV clip and retry once if the ChatGPT session needs a refresh.
// On non-Stable builds when an optional VoiceDictationService is supplied and enabled,
// attempts decoupled local/cloud dictation first and falls back seamlessly to ChatGPT.
export async function transcribeVoiceWithChatGptSession(input: {
  readonly request: ServerVoiceTranscriptionInput;
  readonly resolveAuth: (refreshToken: boolean) => Promise<ChatGptVoiceAuthContext>;
  readonly signal?: AbortSignal;
  readonly voiceDictation?: VoiceDictationServiceShape | undefined;
  readonly desktopFlavor?: QooqiDesktopFlavor | "unknown" | undefined;
  readonly isOfflineVoiceDictationEnabled?: (() => boolean) | undefined;
  readonly admissionGate?: VoiceUploadAdmissionGate | undefined;
  readonly admissionAlreadyAcquired?: boolean | undefined;
  readonly language?: string | undefined;
  readonly prompt?: string | undefined;
  readonly preferredProvider?: VoiceDictationProviderKind | undefined;
  readonly onDecoupledFallback?: ((reason: string) => void) | undefined;
}): Promise<ServerVoiceTranscriptionResult> {
  let releaseAdmission: (() => void) | null = null;
  if (input.admissionGate && !input.admissionAlreadyAcquired) {
    releaseAdmission = input.admissionGate.tryAcquire();
    if (!releaseAdmission) {
      throw new Error(VOICE_UPLOAD_CAPACITY_ERROR_MESSAGE);
    }
  }

  try {
    if (input.signal?.aborted) {
      throw createAbortError();
    }

    if (input.voiceDictation && isOfflineVoiceDictationFeatureEnabled(input)) {
      const decoupled = await tryTranscribeWithVoiceDictationService({
        request: input.request,
        voiceDictation: input.voiceDictation,
        signal: input.signal,
        desktopFlavor: input.desktopFlavor,
        isOfflineVoiceDictationEnabled: input.isOfflineVoiceDictationEnabled,
        language: input.language,
        prompt: input.prompt,
        preferredProvider: input.preferredProvider,
      });

      if (decoupled.kind === "succeeded") {
        return decoupled.result;
      }
      if (decoupled.kind === "capacity-exceeded") {
        throw new Error(VOICE_UPLOAD_CAPACITY_ERROR_MESSAGE);
      }
      if (decoupled.kind === "aborted") {
        throw createAbortError();
      }
      input.onDecoupledFallback?.(decoupled.reason);
    }

    return await transcribeVoiceWithLegacyChatGptPath({
      request: input.request,
      resolveAuth: input.resolveAuth,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
  } finally {
    releaseAdmission?.();
  }
}

async function transcribeVoiceWithLegacyChatGptPath(input: {
  readonly request: ServerVoiceTranscriptionInput;
  readonly resolveAuth: (refreshToken: boolean) => Promise<ChatGptVoiceAuthContext>;
  readonly signal?: AbortSignal;
}): Promise<ServerVoiceTranscriptionResult> {
  const audioBuffer = decodeVoiceAudio(input.request);
  let auth = await input.resolveAuth(false);
  let response = await requestTranscription({
    audioBuffer,
    mimeType: input.request.mimeType,
    token: auth.token,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(auth.transcriptionUrl ? { transcriptionUrl: auth.transcriptionUrl } : {}),
  });

  if (response.status === 401 || response.status === 403) {
    auth = await input.resolveAuth(true);
    response = await requestTranscription({
      audioBuffer,
      mimeType: input.request.mimeType,
      token: auth.token,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(auth.transcriptionUrl ? { transcriptionUrl: auth.transcriptionUrl } : {}),
    });
  }

  if (response.status < 200 || response.status >= 300) {
    throw new Error(readTranscriptionErrorMessage(response, [auth.token]));
  }

  let payload: { text?: unknown; transcript?: unknown } | null = null;
  try {
    payload = decodeOutboundJson(response, { maxDepth: 16, maxNodes: 1_000 }) as {
      text?: unknown;
      transcript?: unknown;
    };
  } catch {
    payload = null;
  }
  const text = readString(payload?.text) ?? readString(payload?.transcript);
  if (!text) {
    throw new Error("The transcription response did not include any text.");
  }

  return { text };
}

// Keep the server-side contract strict so the private backend only sees normalized clips.
function decodeVoiceAudio(input: ServerVoiceTranscriptionInput): Buffer {
  if (input.mimeType !== "audio/wav") {
    throw new Error("Only WAV audio is supported for voice transcription.");
  }
  if (input.sampleRateHz !== 24_000) {
    throw new Error("Voice transcription requires 24 kHz mono WAV audio.");
  }
  if (input.durationMs <= 0) {
    throw new Error("Voice messages must include a positive duration.");
  }
  if (input.durationMs > SERVER_VOICE_TRANSCRIPTION_MAX_CLIP_DURATION_MS) {
    throw new Error("Voice messages are limited to 120 seconds.");
  }

  const normalizedBase64 = normalizeBase64(input.audioBase64);
  if (!normalizedBase64 || !isLikelyBase64(normalizedBase64)) {
    throw new Error("The recorded audio could not be decoded.");
  }

  const audioBuffer = Buffer.from(normalizedBase64, "base64");
  // `isLikelyBase64` already pins the alphabet and padding shape, so comparing
  // the decoded length against what the base64 length implies catches a
  // truncated or mis-padded payload without re-encoding ~13 MB just to compare.
  if (!audioBuffer.length || audioBuffer.length !== expectedBase64DecodedLength(normalizedBase64)) {
    throw new Error("The recorded audio could not be decoded.");
  }
  if (audioBuffer.length > SERVER_VOICE_TRANSCRIPTION_MAX_AUDIO_BYTES) {
    throw new Error("Voice messages are limited to 10 MB.");
  }
  if (!isLikelyWavBuffer(audioBuffer)) {
    throw new Error("The recorded audio is not a valid WAV file.");
  }

  return audioBuffer;
}

async function requestTranscription(input: {
  readonly audioBuffer: Buffer;
  readonly mimeType: string;
  readonly token: string;
  readonly transcriptionUrl?: string;
  readonly signal?: AbortSignal;
}): Promise<OutboundHttpResponse> {
  return requestChatGptVoiceTranscription({
    audio: input.audioBuffer,
    mimeType: input.mimeType,
    token: input.token,
    ...(input.transcriptionUrl ? { transcriptionUrl: input.transcriptionUrl } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

function readTranscriptionErrorMessage(
  response: OutboundHttpResponse,
  extraSecrets?: readonly string[],
): string {
  let errorMessage = `Transcription failed with status ${response.status}.`;
  try {
    const payload = decodeOutboundJson(response, { maxDepth: 16, maxNodes: 1_000 }) as {
      error?: { message?: unknown };
      message?: unknown;
    } | null;
    const providerMessage =
      readString(payload?.error?.message) ?? readString(payload?.message) ?? null;
    if (providerMessage) {
      errorMessage = providerMessage;
    }
  } catch {
    // Keep the generic status-based message when the provider body is empty or invalid.
  }

  if (response.status === 401 || response.status === 403) {
    return "Your ChatGPT login has expired. Sign in again.";
  }

  return redactVoiceErrorMessage(errorMessage, extraSecrets);
}

function normalizeBase64(value: string): string | null {
  const normalized = value.trim().replace(/\s+/g, "");
  return normalized.length > 0 ? normalized : null;
}

function isLikelyBase64(value: string): boolean {
  return value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value);
}

function expectedBase64DecodedLength(value: string): number {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

function isLikelyWavBuffer(buffer: Buffer): boolean {
  return (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WAVE"
  );
}

function readString(value: unknown): string | null {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized.length > 0 ? normalized : null;
}
