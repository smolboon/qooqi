// FILE: secretRedaction.ts
// Purpose: Mandatory secret scrubbing for typed automation outputs, DAG downstream contexts,
//          probe summaries, and wakeup payloads.
// Layer: Server automation DAG security

import { redactRegisteredSecrets } from "../secrets/runtimeSecretRedaction.ts";

export const AUTOMATION_DAG_REDACTED_PLACEHOLDER = "[redacted]";

// Linear-time static credential patterns (no nested quantifiers).
const STATIC_SECRET_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly replacement: string;
}> = [
  {
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    replacement: AUTOMATION_DAG_REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\bsk-(?:proj-|ant-(?:api\d+-|oat\d+-)?|live_|test_)?[A-Za-z0-9_-]{12,}\b/g,
    replacement: AUTOMATION_DAG_REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\b(?:rk|pk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g,
    replacement: AUTOMATION_DAG_REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    replacement: AUTOMATION_DAG_REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replacement: AUTOMATION_DAG_REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}\b/g,
    replacement: AUTOMATION_DAG_REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replacement: AUTOMATION_DAG_REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    replacement: AUTOMATION_DAG_REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\bhf_[A-Za-z0-9]{20,}\b/g,
    replacement: AUTOMATION_DAG_REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\bqooqi_(?:pair|mcp|tok|sk)_[A-Za-z0-9_-]{8,}\b/g,
    replacement: AUTOMATION_DAG_REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\bwhsec_[A-Za-z0-9+/=_-]{16,}\b/g,
    replacement: AUTOMATION_DAG_REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: AUTOMATION_DAG_REDACTED_PLACEHOLDER,
  },
  {
    pattern: /(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: `$1${AUTOMATION_DAG_REDACTED_PLACEHOLDER}`,
  },
  {
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)[^/?#\s:@]+:[^/?#\s@]+@/giu,
    replacement: `$1${AUTOMATION_DAG_REDACTED_PLACEHOLDER}@`,
  },
  {
    pattern:
      /(\b(?:[A-Za-z0-9_.-]*?(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|webhook[_-]?secret|password|passwd|passphrase))\s*[:=]\s*["']?)([^\s"'`,;}\]]{6,})/gi,
    replacement: `$1${AUTOMATION_DAG_REDACTED_PLACEHOLDER}`,
  },
];

// Field names that directly store credentials rather than benign metrics like `tokenCount`.
const SENSITIVE_FIELD_NAME_PATTERN =
  /^(?:[a-z0-9_.-]*[_.-])?(?:password|passwd|passphrase|secret|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|bearer[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|webhook[_-]?secret|credential|credentials)$|^(?:apiKey|accessToken|authToken|refreshToken|bearerToken|clientSecret|privateKey|secretKey|webhookSecret)$/i;

export function isSensitiveOutputFieldName(fieldName: string): boolean {
  return SENSITIVE_FIELD_NAME_PATTERN.test(fieldName);
}

/**
 * Redacts both dynamically registered runtime secrets and static credential patterns from `text`.
 */
export function redactAutomationDagText(text: string): {
  readonly value: string;
  readonly redacted: boolean;
} {
  if (text.length === 0) {
    return { value: text, redacted: false };
  }
  const afterRegistered = redactRegisteredSecrets(text, AUTOMATION_DAG_REDACTED_PLACEHOLDER);
  let current = afterRegistered;
  for (let i = 0; i < STATIC_SECRET_PATTERNS.length; i += 1) {
    const { pattern, replacement } = STATIC_SECRET_PATTERNS[i]!;
    current = current.replace(pattern, replacement);
  }
  if (current !== afterRegistered) {
    current = redactRegisteredSecrets(current, AUTOMATION_DAG_REDACTED_PLACEHOLDER);
  }
  return {
    value: current,
    redacted: current !== text,
  };
}

export function redactText(text: string): string {
  return redactAutomationDagText(text).value;
}

export function redactNullableText(text: string | null | undefined): string | null {
  if (text === null || text === undefined) return null;
  return redactText(text);
}

export function redactStringRecord(
  record: Readonly<Record<string, string>>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    result[redactText(key)] = isSensitiveOutputFieldName(key)
      ? AUTOMATION_DAG_REDACTED_PLACEHOLDER
      : redactText(value);
  }
  return result;
}
