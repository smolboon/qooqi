// FILE: audioValidation.ts
// Purpose: Validates WAV/PCM voice dictation payloads against Qooqi's byte,
//          header, sample-rate, and duration invariants without external codecs.
// Layer: Server voice dictation audio security

import { Buffer } from "node:buffer";

import {
  VOICE_DICTATION_MAX_AUDIO_BYTES,
  VOICE_DICTATION_MAX_CLIP_DURATION_MS,
  VOICE_DICTATION_MAX_SAMPLE_RATE_HZ,
  VOICE_DICTATION_MIN_SAMPLE_RATE_HZ,
  type VoiceDictationAudioMimeType,
  type VoiceDictationRequest,
} from "@qooqi/contracts";

import { VoiceDictationError } from "./errors.ts";

export interface DecodedVoiceAudio {
  readonly audioBuffer: Buffer;
  readonly mimeType: VoiceDictationAudioMimeType;
  readonly sampleRateHz: number;
  readonly channels: number;
  readonly durationMs: number;
  readonly isWav: boolean;
}

export interface ValidateVoiceAudioOptions {
  readonly maxAudioBytes?: number;
  readonly maxDurationMs?: number;
}

function normalizeBase64(value: string): string | null {
  const normalized = value.trim().replace(/\s+/gu, "");
  return normalized.length > 0 ? normalized : null;
}

function isLikelyBase64(value: string): boolean {
  return value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value);
}

function expectedBase64DecodedLength(value: string): number {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

export function isWavMimeType(mimeType: VoiceDictationAudioMimeType): boolean {
  return mimeType === "audio/wav" || mimeType === "audio/x-wav" || mimeType === "audio/wave";
}

/**
 * Validates RIFF/WAVE header framing. Accepts minimal 12-byte RIFF/WAVE headers
 * as well as full PCM/IEEE-float WAV files, rejecting malformed fmt chunks or
 * non-WAV containers masquerading as WAV.
 */
export function validateWavHeader(buffer: Buffer): void {
  if (
    buffer.length < 12 ||
    buffer.toString("ascii", 0, 4) !== "RIFF" ||
    buffer.toString("ascii", 8, 12) !== "WAVE"
  ) {
    throw new VoiceDictationError({
      code: "INVALID_AUDIO",
      message: "The recorded audio is not a valid WAV file.",
    });
  }

  if (buffer.length === 12) {
    return;
  }

  if (buffer.length < 20) {
    throw new VoiceDictationError({
      code: "INVALID_AUDIO",
      message: "The WAV header is truncated.",
    });
  }

  let offset = 12;
  let sawFmtChunk = false;
  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString("ascii", offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;
    const payloadEnd = payloadStart + chunkSize;

    if (chunkId === "fmt ") {
      if (chunkSize < 16 || payloadEnd > buffer.length) {
        throw new VoiceDictationError({
          code: "INVALID_AUDIO",
          message: "The WAV fmt chunk is malformed or truncated.",
        });
      }
      const audioFormat = buffer.readUInt16LE(payloadStart);
      const channels = buffer.readUInt16LE(payloadStart + 2);
      const sampleRate = buffer.readUInt32LE(payloadStart + 4);
      const bitsPerSample = buffer.readUInt16LE(payloadStart + 14);
      // 1 = PCM, 3 = IEEE float, 0xfffe = WAVE_FORMAT_EXTENSIBLE
      if (audioFormat !== 1 && audioFormat !== 3 && audioFormat !== 0xfffe) {
        throw new VoiceDictationError({
          code: "INVALID_AUDIO",
          message: `Unsupported WAV audio format tag (${audioFormat}); expected PCM or IEEE float.`,
        });
      }
      if (channels < 1 || channels > 2) {
        throw new VoiceDictationError({
          code: "INVALID_AUDIO",
          message: `Unsupported WAV channel count (${channels}); expected mono or stereo.`,
        });
      }
      if (
        sampleRate < VOICE_DICTATION_MIN_SAMPLE_RATE_HZ ||
        sampleRate > VOICE_DICTATION_MAX_SAMPLE_RATE_HZ
      ) {
        throw new VoiceDictationError({
          code: "INVALID_AUDIO",
          message: `Unsupported WAV sample rate (${sampleRate} Hz).`,
        });
      }
      if (
        bitsPerSample !== 8 &&
        bitsPerSample !== 16 &&
        bitsPerSample !== 24 &&
        bitsPerSample !== 32
      ) {
        throw new VoiceDictationError({
          code: "INVALID_AUDIO",
          message: `Unsupported WAV bit depth (${bitsPerSample}-bit).`,
        });
      }
      sawFmtChunk = true;
    }

    // RIFF chunks are word-aligned (padded to even byte boundary).
    const paddedSize = chunkSize + (chunkSize % 2);
    if (paddedSize === 0 && chunkId === "\0\0\0\0") {
      break;
    }
    const nextOffset = payloadStart + paddedSize;
    if (nextOffset <= offset || nextOffset > buffer.length) {
      if (chunkId === "data") {
        // Streaming WAV recorders sometimes leave the final data size at 0xffffffff
        // or slightly exceeding captured bytes; accept if fmt was already valid.
        break;
      }
      throw new VoiceDictationError({
        code: "INVALID_AUDIO",
        message: "The WAV container chunk layout is invalid.",
      });
    }
    offset = nextOffset;
  }

  if (!sawFmtChunk) {
    throw new VoiceDictationError({
      code: "INVALID_AUDIO",
      message: "The WAV file does not contain a valid fmt chunk.",
    });
  }
}

/**
 * Decodes and validates a `VoiceDictationRequest` payload, enforcing strict
 * base64 integrity, byte cap (`<= 25 MiB` by default), duration bounds, sample
 * rate bounds, and WAV/PCM format framing.
 */
export function decodeAndValidateVoiceAudio(
  request: VoiceDictationRequest,
  options: ValidateVoiceAudioOptions = {},
): DecodedVoiceAudio {
  const maxAudioBytes = options.maxAudioBytes ?? VOICE_DICTATION_MAX_AUDIO_BYTES;
  const maxDurationMs = options.maxDurationMs ?? VOICE_DICTATION_MAX_CLIP_DURATION_MS;
  const channels = request.channels ?? 1;

  if (
    !Number.isSafeInteger(request.sampleRateHz) ||
    request.sampleRateHz < VOICE_DICTATION_MIN_SAMPLE_RATE_HZ ||
    request.sampleRateHz > VOICE_DICTATION_MAX_SAMPLE_RATE_HZ
  ) {
    throw new VoiceDictationError({
      code: "INVALID_AUDIO",
      message: `Sample rate must be between ${VOICE_DICTATION_MIN_SAMPLE_RATE_HZ} Hz and ${VOICE_DICTATION_MAX_SAMPLE_RATE_HZ} Hz.`,
    });
  }

  if (!Number.isSafeInteger(channels) || channels < 1 || channels > 2) {
    throw new VoiceDictationError({
      code: "INVALID_AUDIO",
      message: "Audio must be mono (1 channel) or stereo (2 channels).",
    });
  }

  if (!Number.isSafeInteger(request.durationMs) || request.durationMs <= 0) {
    throw new VoiceDictationError({
      code: "INVALID_AUDIO",
      message: "Voice messages must include a positive duration.",
    });
  }

  if (request.durationMs > maxDurationMs) {
    throw new VoiceDictationError({
      code: "INVALID_AUDIO",
      message: `Voice clip duration exceeds the ${Math.floor(maxDurationMs / 1_000)}-second limit.`,
    });
  }

  const normalizedBase64 = normalizeBase64(request.audioBase64);
  if (!normalizedBase64 || !isLikelyBase64(normalizedBase64)) {
    throw new VoiceDictationError({
      code: "INVALID_AUDIO",
      message: "The recorded audio could not be decoded.",
    });
  }

  const expectedLength = expectedBase64DecodedLength(normalizedBase64);
  if (expectedLength <= 0) {
    throw new VoiceDictationError({
      code: "INVALID_AUDIO",
      message: "The recorded audio payload is empty.",
    });
  }
  if (expectedLength > maxAudioBytes) {
    throw new VoiceDictationError({
      code: "INVALID_AUDIO",
      message: `Voice audio exceeds the ${maxAudioBytes}-byte limit.`,
    });
  }

  const audioBuffer = Buffer.from(normalizedBase64, "base64");
  if (audioBuffer.length !== expectedLength) {
    throw new VoiceDictationError({
      code: "INVALID_AUDIO",
      message: "The recorded audio could not be decoded.",
    });
  }
  if (audioBuffer.length > maxAudioBytes) {
    throw new VoiceDictationError({
      code: "INVALID_AUDIO",
      message: `Voice audio exceeds the ${maxAudioBytes}-byte limit.`,
    });
  }

  const isWav = isWavMimeType(request.mimeType);
  if (isWav) {
    validateWavHeader(audioBuffer);
  } else {
    const frameBytes = 2 * channels;
    if (audioBuffer.length < frameBytes || audioBuffer.length % frameBytes !== 0) {
      throw new VoiceDictationError({
        code: "INVALID_AUDIO",
        message: "Raw PCM audio byte length must align to 16-bit sample frames.",
      });
    }
  }

  return {
    audioBuffer,
    mimeType: request.mimeType,
    sampleRateHz: request.sampleRateHz,
    channels,
    durationMs: request.durationMs,
    isWav,
  };
}

/**
 * Wraps raw signed 16-bit little-endian PCM samples into a standard 44-byte
 * RIFF/WAVE container so cloud speech APIs receive valid `audio/wav` uploads.
 */
export function encodePcm16AsWav(pcmBytes: Uint8Array, sampleRateHz: number, channels = 1): Buffer {
  const bitsPerSample = 16;
  const blockAlign = (channels * bitsPerSample) / 8;
  const byteRate = sampleRateHz * blockAlign;
  const dataSize = pcmBytes.byteLength;
  const header = Buffer.alloc(44);

  header.write("RIFF", 0, 4, "ascii");
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8, 4, "ascii");
  header.write("fmt ", 12, 4, "ascii");
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // AudioFormat = PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRateHz, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, 4, "ascii");
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, Buffer.from(pcmBytes.buffer, pcmBytes.byteOffset, dataSize)]);
}

/** Ensures a validated `DecodedVoiceAudio` is represented as a WAV `Buffer`. */
export function ensureWavBuffer(decoded: DecodedVoiceAudio, maxAudioBytes?: number): Buffer {
  const cap = maxAudioBytes ?? VOICE_DICTATION_MAX_AUDIO_BYTES;
  const wav = decoded.isWav
    ? decoded.audioBuffer
    : encodePcm16AsWav(decoded.audioBuffer, decoded.sampleRateHz, decoded.channels);
  if (wav.byteLength > cap) {
    throw new VoiceDictationError({
      code: "INVALID_AUDIO",
      message: `WAV audio payload exceeds the ${cap}-byte limit.`,
    });
  }
  return wav;
}
