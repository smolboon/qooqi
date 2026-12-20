// FILE: secretRedaction.ts
// Purpose: Mandatory secret redaction for agent-table query results and error strings.
// Layer: Server agent tables security

import { redactRegisteredSecrets } from "../secrets/runtimeSecretRedaction.ts";
import type { AgentTablesQueryResult } from "./agentTablesSchema.ts";

const REDACTED = "[redacted]";

// Standard static secret patterns (all linear-time, no nested quantifiers).
const STATIC_SECRET_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly replacement: string;
}> = [
  // Private key PEM blocks (complete or truncated)
  {
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    replacement: REDACTED,
  },
  // OpenAI / Anthropic / Stripe sk- keys
  {
    pattern: /\bsk-(?:proj-|ant-(?:api\d+-|oat\d+-)?|live_|test_)?[A-Za-z0-9_-]{12,}\b/g,
    replacement: REDACTED,
  },
  // Stripe restricted / publishable keys
  {
    pattern: /\b(?:rk|pk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g,
    replacement: REDACTED,
  },
  // GitHub classic and fine-grained PATs
  {
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    replacement: REDACTED,
  },
  {
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replacement: REDACTED,
  },
  // AWS access key IDs
  {
    pattern: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}\b/g,
    replacement: REDACTED,
  },
  // Google API keys
  {
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replacement: REDACTED,
  },
  // Slack tokens
  {
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    replacement: REDACTED,
  },
  // Hugging Face tokens
  {
    pattern: /\bhf_[A-Za-z0-9]{20,}\b/g,
    replacement: REDACTED,
  },
  // Qooqi internal tokens
  {
    pattern: /\bqooqi_(?:pair|mcp|tok|sk)_[A-Za-z0-9_-]{8,}\b/g,
    replacement: REDACTED,
  },
  // JWT tokens (3 base64url segments beginning with eyJ)
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: REDACTED,
  },
  // Bearer / Basic credentials
  {
    pattern: /(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: `$1${REDACTED}`,
  },
  // URL embedded credentials: scheme://user:pass@host
  {
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)[^/?#\s:@]+:[^/?#\s@]+@/giu,
    replacement: `$1${REDACTED}@`,
  },
  // Key-value assignments for common secret field names (e.g. api_key=..., password: "...")
  {
    pattern:
      /(\b(?:[A-Za-z0-9_.-]*?(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|password|passwd|passphrase))\s*[:=]\s*["']?)([^\s"'`,;}\]]{6,})/gi,
    replacement: `$1${REDACTED}`,
  },
];

/**
 * Redacts both dynamically registered runtime secrets (via `redactRegisteredSecrets`)
 * and standard static credential patterns from text.
 */
export function redactAgentTableText(text: string): string {
  if (text.length === 0) return text;
  // Run dynamic registered secrets first so multi-character secrets containing delimiters
  // are masked intact before pattern matchers run.
  const afterFirstDynamic = redactRegisteredSecrets(text, REDACTED);
  let redacted = afterFirstDynamic;
  for (const { pattern, replacement } of STATIC_SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, replacement);
  }
  // Second pass handles cases where static scrubbing exposed token boundaries around registered secrets.
  return redacted === afterFirstDynamic ? redacted : redactRegisteredSecrets(redacted, REDACTED);
}

function isSerializedBlob(
  value: unknown,
): value is { readonly __encoding: "base64"; readonly data: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "__encoding" in value &&
    (value as { readonly __encoding?: unknown }).__encoding === "base64" &&
    "data" in value &&
    typeof (value as { readonly data?: unknown }).data === "string"
  );
}

/**
 * Recursively redacts strings and UTF-8 decodable BLOB payloads within a query result value.
 */
export function redactAgentTableValue(value: unknown): unknown {
  if (typeof value === "string") {
    return redactAgentTableText(value);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (isSerializedBlob(value)) {
    const decoded = Buffer.from(value.data, "base64").toString("utf8");
    const scrubbed = redactAgentTableText(decoded);
    if (scrubbed !== decoded) {
      return {
        __encoding: "base64",
        data: Buffer.from(scrubbed, "utf8").toString("base64"),
        redacted: true,
      };
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactAgentTableValue(item));
  }
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    output[key] = redactAgentTableValue(entry);
  }
  return output;
}

/**
 * Applies mandatory secret redaction to every row value and re-enforces `maxBytes`
 * in case redaction placeholders (`[redacted]`) lengthened any string.
 */
export function redactAndBoundQueryResult(
  result: AgentTablesQueryResult,
  maxBytes: number,
  offset: number,
): AgentTablesQueryResult {
  const boundedRows: Record<string, unknown>[] = [];
  let bytes = 2; // "[]"
  let truncated = result.truncated;
  let truncationReason = result.truncationReason;

  for (const rawRow of result.rows) {
    const row = redactAgentTableValue(rawRow) as Record<string, unknown>;
    const rowBytes =
      Buffer.byteLength(JSON.stringify(row), "utf8") + (boundedRows.length > 0 ? 1 : 0);
    if (bytes + rowBytes > maxBytes) {
      truncated = true;
      truncationReason = "max_bytes";
      break;
    }
    boundedRows.push(row);
    bytes += rowBytes;
  }

  return {
    columns: result.columns.map((column) => redactAgentTableText(column)),
    rows: boundedRows,
    rowCount: boundedRows.length,
    changes: result.changes,
    lastInsertRowid: result.lastInsertRowid,
    truncated,
    ...(truncated && truncationReason !== undefined ? { truncationReason } : {}),
    ...(truncated ? { nextOffset: offset + boundedRows.length } : {}),
    bytes,
  };
}
