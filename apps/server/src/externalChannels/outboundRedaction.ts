// FILE: outboundRedaction.ts
// Purpose: Mandatory outbound secret redaction reusing `redactRegisteredSecrets` plus static
//          token, PEM, Telegram bot-URL, WhatsApp Agent API key, and credential scrubbing.
// Layer: Server external channels security

import { createHash } from "node:crypto";

import {
  EXTERNAL_CHANNEL_LAST_ERROR_MAX_LENGTH,
  type ExternalOutboundMessage,
} from "@qooqi/contracts";

import {
  RuntimeSecretRegistry,
  redactRegisteredSecrets,
} from "../secrets/runtimeSecretRedaction.ts";

export const OUTBOUND_REDACTED_PLACEHOLDER = "[redacted]";

// All static secret patterns are linear-time with no nested quantifiers.
const STATIC_OUTBOUND_SECRET_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly replacement: string;
}> = [
  // Private key PEM blocks (complete or truncated)
  {
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    replacement: OUTBOUND_REDACTED_PLACEHOLDER,
  },
  // Telegram Bot API URLs embedding `/bot<id>:<token>` or `/file/bot<id>:<token>`
  {
    pattern: /(https?:\/\/api\.telegram\.org\/(?:file\/)?bot)\d{6,16}:[A-Za-z0-9_-]{20,}/gi,
    replacement: `$1${OUTBOUND_REDACTED_PLACEHOLDER}`,
  },
  // Standalone Telegram BotFather tokens (`<bot_id>:<secret>`)
  {
    pattern: /\b\d{6,16}:[A-Za-z0-9_-]{30,}\b/g,
    replacement: OUTBOUND_REDACTED_PLACEHOLDER,
  },
  // WhatsApp Agent Platform & Meta Graph API access tokens
  {
    pattern: /\bEAA[A-Za-z0-9]{20,}\b/g,
    replacement: OUTBOUND_REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\b(?:wa_agent|waba|wa_live|wa_test)_[A-Za-z0-9_-]{12,}\b/g,
    replacement: OUTBOUND_REDACTED_PLACEHOLDER,
  },
  // OpenAI / Anthropic / Stripe sk- keys
  {
    pattern: /\bsk-(?:proj-|ant-(?:api\d+-|oat\d+-)?|live_|test_)?[A-Za-z0-9_-]{12,}\b/g,
    replacement: OUTBOUND_REDACTED_PLACEHOLDER,
  },
  // Stripe restricted / publishable keys
  {
    pattern: /\b(?:rk|pk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g,
    replacement: OUTBOUND_REDACTED_PLACEHOLDER,
  },
  // GitHub classic & fine-grained PATs
  {
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    replacement: OUTBOUND_REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replacement: OUTBOUND_REDACTED_PLACEHOLDER,
  },
  // AWS access key IDs
  {
    pattern: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}\b/g,
    replacement: OUTBOUND_REDACTED_PLACEHOLDER,
  },
  // Google API keys
  {
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replacement: OUTBOUND_REDACTED_PLACEHOLDER,
  },
  // Slack tokens (bot/user OAuth and Socket Mode app-level tokens)
  {
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    replacement: OUTBOUND_REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\bxapp-[0-9A-Za-z-]{10,}\b/g,
    replacement: OUTBOUND_REDACTED_PLACEHOLDER,
  },
  // Hugging Face tokens
  {
    pattern: /\bhf_[A-Za-z0-9]{20,}\b/g,
    replacement: OUTBOUND_REDACTED_PLACEHOLDER,
  },
  // Qooqi internal tokens and Standard Webhooks signing secrets
  {
    pattern: /\bqooqi_(?:pair|mcp|tok|sk|wh)_[A-Za-z0-9_-]{8,}\b/g,
    replacement: OUTBOUND_REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\bwhsec_[A-Za-z0-9+/=_-]{12,}\b/g,
    replacement: OUTBOUND_REDACTED_PLACEHOLDER,
  },
  // JWT tokens (3 base64url segments beginning with eyJ)
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: OUTBOUND_REDACTED_PLACEHOLDER,
  },
  // HTTP Bearer / Basic authorization values
  {
    pattern: /(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: `$1${OUTBOUND_REDACTED_PLACEHOLDER}`,
  },
  // URL embedded credentials: scheme://user:pass@host
  {
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)[^/?#\s:@]+:[^/?#\s@]+@/giu,
    replacement: `$1${OUTBOUND_REDACTED_PLACEHOLDER}@`,
  },
  // Key-value assignments for common secret names
  {
    pattern:
      /(\b(?:[A-Za-z0-9_.-]*?(?:bot[_-]?token|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|webhook[_-]?secret|private[_-]?key|secret[_-]?key|password|passwd|passphrase))\s*[:=]\s*["']?)([^\s"'`,;}\]]{6,})/gi,
    replacement: `$1${OUTBOUND_REDACTED_PLACEHOLDER}`,
  },
];

export interface OutboundRedactionResult {
  readonly text: string;
  readonly redacted: boolean;
}

function buildLocalSecretRegistry(extraSecrets?: readonly string[]): RuntimeSecretRegistry | null {
  if (!extraSecrets || extraSecrets.length === 0) return null;
  const localRegistry = new RuntimeSecretRegistry(Math.max(16, extraSecrets.length));
  let registeredAny = false;
  for (const secret of extraSecrets) {
    if (localRegistry.register(secret)) {
      registeredAny = true;
    }
  }
  return registeredAny ? localRegistry : null;
}

function redactOutboundTextWithRegistry(
  text: string,
  localRegistry: RuntimeSecretRegistry | null,
): OutboundRedactionResult {
  if (text.length === 0) {
    return { text, redacted: false };
  }

  let scrubbed = localRegistry ? localRegistry.redact(text, OUTBOUND_REDACTED_PLACEHOLDER) : text;
  scrubbed = redactRegisteredSecrets(scrubbed, OUTBOUND_REDACTED_PLACEHOLDER);

  for (const { pattern, replacement } of STATIC_OUTBOUND_SECRET_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, replacement);
  }

  // Second pass catches dynamic secrets whose token boundaries became visible after static scrubbing.
  if (localRegistry) {
    scrubbed = localRegistry.redact(scrubbed, OUTBOUND_REDACTED_PLACEHOLDER);
  }
  scrubbed = redactRegisteredSecrets(scrubbed, OUTBOUND_REDACTED_PLACEHOLDER);

  return {
    text: scrubbed,
    redacted: scrubbed !== text,
  };
}

/**
 * Creates a scoped redactor that pre-compiles `extraSecrets` once for a multi-item batch
 * (e.g., email/recap digests) without retaining secrets globally beyond the caller's lifetime.
 */
export function createOutboundTextRedactor(
  extraSecrets?: readonly string[],
): (text: string) => OutboundRedactionResult {
  const localRegistry = buildLocalSecretRegistry(extraSecrets);
  return (text: string) => redactOutboundTextWithRegistry(text, localRegistry);
}

/**
 * Redacts dynamically registered process secrets (via `redactRegisteredSecrets`),
 * optional channel-scoped secrets, and static credential/PEM patterns.
 */
export function redactOutboundText(
  text: string,
  extraSecrets?: readonly string[],
): OutboundRedactionResult {
  if (text.length === 0) {
    return { text, redacted: false };
  }
  const localRegistry = buildLocalSecretRegistry(extraSecrets);
  return redactOutboundTextWithRegistry(text, localRegistry);
}

/**
 * Redacts and bounds an arbitrary error value for safe inclusion in status
 * snapshots, delivery logs, or operator diagnostics.
 */
export function redactOutboundError(
  error: unknown,
  extraSecrets?: readonly string[],
  maxLength = EXTERNAL_CHANNEL_LAST_ERROR_MAX_LENGTH,
): string {
  const raw =
    error instanceof Error ? error.message : typeof error === "string" ? error : String(error);
  const singleLine = raw.replace(/\s+/gu, " ").trim();
  const scrubbed = redactOutboundText(singleLine, extraSecrets).text;
  if (scrubbed.length <= maxLength) return scrubbed;
  return `${scrubbed.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

/**
 * Enforces mandatory outbound secret redaction on a structured outbound message.
 */
export function redactOutboundMessage(
  message: ExternalOutboundMessage,
  extraSecrets?: readonly string[],
): ExternalOutboundMessage {
  const result = redactOutboundText(message.text, extraSecrets);
  return {
    ...message,
    text: result.text,
    redacted: message.redacted || result.redacted,
  };
}

/**
 * Computes a non-reversible 16-hex-char fingerprint for a bot token or API key.
 * Safe for status snapshots without disclosing any characters of the raw secret.
 */
export function credentialFingerprint(secret: string): string {
  return createHash("sha256")
    .update("qooqi-external-channel-credential-v1:")
    .update(secret)
    .digest("hex")
    .slice(0, 16);
}
