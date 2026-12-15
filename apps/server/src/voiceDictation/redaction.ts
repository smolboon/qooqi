// FILE: redaction.ts
// Purpose: Secret-free error/diagnostic redaction and non-reversible credential
//          fingerprinting for voice dictation providers.
// Layer: Server voice dictation security

import { createHash } from "node:crypto";

import { VOICE_DICTATION_MAX_ERROR_MESSAGE_LENGTH } from "@qooqi/contracts";

import {
  RuntimeSecretRegistry,
  redactRegisteredSecrets,
} from "../secrets/runtimeSecretRedaction.ts";

export const VOICE_REDACTED_PLACEHOLDER = "[redacted]";

// All static patterns are linear-time without nested quantifiers.
const STATIC_VOICE_SECRET_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly replacement: string;
}> = [
  // Private key PEM blocks
  {
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    replacement: VOICE_REDACTED_PLACEHOLDER,
  },
  // HTTP Authorization / xi-api-key headers
  {
    pattern: /(\bAuthorization\s*[:=]\s*)(?:Bearer|Basic)?\s*[^\s"',;}\]]+/gi,
    replacement: `$1${VOICE_REDACTED_PLACEHOLDER}`,
  },
  {
    pattern: /(\b(?:xi-api-key|x-api-key)\s*[:=]\s*["']?)[^\s"',;}\]]+/gi,
    replacement: `$1${VOICE_REDACTED_PLACEHOLDER}`,
  },
  {
    pattern: /(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{6,}/gi,
    replacement: `$1${VOICE_REDACTED_PLACEHOLDER}`,
  },
  // OpenAI / Anthropic / ElevenLabs sk- / sk_ keys
  {
    pattern: /\bsk[-_](?:proj-|svcacct-|ant-(?:api\d+-|oat\d+-)?|live_|test_)?[A-Za-z0-9_-]{8,}\b/g,
    replacement: VOICE_REDACTED_PLACEHOLDER,
  },
  // Groq gsk_ keys
  {
    pattern: /\bgsk_[A-Za-z0-9_-]{8,}\b/g,
    replacement: VOICE_REDACTED_PLACEHOLDER,
  },
  // ElevenLabs xi_ / el_ keys
  {
    pattern: /\b(?:xi|el)_[A-Za-z0-9_-]{8,}\b/g,
    replacement: VOICE_REDACTED_PLACEHOLDER,
  },
  // Hugging Face tokens
  {
    pattern: /\bhf_[A-Za-z0-9]{12,}\b/g,
    replacement: VOICE_REDACTED_PLACEHOLDER,
  },
  // JWTs
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: VOICE_REDACTED_PLACEHOLDER,
  },
  // Embedded URL credentials
  {
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)[^/?#\s:@]+:[^/?#\s@]+@/giu,
    replacement: `$1${VOICE_REDACTED_PLACEHOLDER}@`,
  },
  // Key-value assignments for common secret names
  {
    pattern:
      /(\b(?:[A-Za-z0-9_.-]*?(?:api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|secret[_-]?key|private[_-]?key|password|passwd))\s*[:=]\s*["']?)([^\s"'`,;}\]]{4,})/gi,
    replacement: `$1${VOICE_REDACTED_PLACEHOLDER}`,
  },
];

function redactExplicitSecrets(text: string, extraSecrets?: readonly string[]): string {
  if (!extraSecrets || extraSecrets.length === 0 || text.length === 0) return text;
  let result = text;
  const registry = new RuntimeSecretRegistry(Math.max(16, extraSecrets.length));
  let registered = false;
  for (const secret of extraSecrets) {
    const trimmed = secret.trim();
    if (!trimmed) continue;
    if (registry.register(trimmed)) {
      registered = true;
    } else if (trimmed.length >= 4) {
      // Short test secrets (< 8 chars) still get scrubbed when explicitly passed.
      result = result.split(trimmed).join(VOICE_REDACTED_PLACEHOLDER);
    }
  }
  return registered ? registry.redact(result, VOICE_REDACTED_PLACEHOLDER) : result;
}

function stripControlChars(value: string): string {
  let out = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    out += code <= 0x1f || code === 0x7f ? " " : value[index]!;
  }
  return out.replace(/\s+/gu, " ").trim();
}

/**
 * Redacts explicit secrets, dynamically registered runtime secrets, and static
 * header/token patterns from free text.
 */
export function redactVoiceText(text: string, extraSecrets?: readonly string[]): string {
  if (text.length === 0) return text;
  let scrubbed = redactExplicitSecrets(text, extraSecrets);
  scrubbed = redactRegisteredSecrets(scrubbed, VOICE_REDACTED_PLACEHOLDER);
  for (const { pattern, replacement } of STATIC_VOICE_SECRET_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, replacement);
  }
  // Second pass catches explicit/dynamic secrets revealed after header stripping.
  scrubbed = redactExplicitSecrets(scrubbed, extraSecrets);
  scrubbed = redactRegisteredSecrets(scrubbed, VOICE_REDACTED_PLACEHOLDER);
  return scrubbed;
}

/**
 * Produces a bounded, single-line, secret-free error message safe for
 * `VoiceDictationAttemptSummary`, `VoiceDictationProviderHealth`, and logs.
 */
export function redactVoiceErrorMessage(
  error: unknown,
  extraSecrets?: readonly string[],
  maxLength = VOICE_DICTATION_MAX_ERROR_MESSAGE_LENGTH,
): string {
  const raw =
    error instanceof Error ? error.message : typeof error === "string" ? error : String(error);
  const scrubbed = stripControlChars(redactVoiceText(raw, extraSecrets));
  if (scrubbed.length === 0) {
    return "Voice dictation request failed.";
  }
  if (scrubbed.length <= maxLength) {
    return scrubbed;
  }
  return `${scrubbed.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

/**
 * Computes a non-reversible 16-hex-char SHA-256 fingerprint for a cloud
 * transcription API key. Safe for config and provider health snapshots.
 */
export function voiceCredentialFingerprint(secret: string): string {
  return createHash("sha256")
    .update("qooqi-voice-dictation-credential-v1:")
    .update(secret)
    .digest("hex")
    .slice(0, 16);
}
