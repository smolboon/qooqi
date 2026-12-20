import { redactSensitiveProcessArgs } from "../processArgumentRedaction.ts";

const SENSITIVE_KEY = /(?:authorization|cookie|credential|password|secret|token|api[-_]?key)/i;
const MAX_STRING_CHARS = 4_000;
const MAX_ARRAY_ITEMS = 50;
const MAX_OBJECT_KEYS = 50;
/**
 * Tool payloads nest deeper than ordinary diagnostics: a projected activity
 * carries `data.rawOutput.details.structuredContent` before the driver's own
 * result begins (browser bind results put the `tabs` inventory one level
 * below that). At the former 5 the packaged E2E's own `qooqi_read_thread_*`
 * reads returned `"[depth limit]"` for exactly the tab list the model needed
 * to recover its target/tab ids. 12 clears every projected tool envelope with
 * room to spare; the item/key/string caps still bound the output, and secret
 * redaction runs at every level.
 */
const MAX_DEPTH = 12;

// Only the normalized usage event has a known numeric counter schema. Keep
// credentials, element tokens and provider-authored payloads redacted even when
// they borrow one of these names elsewhere in the diagnostic envelope.
const USAGE_COUNTER_KEYS = new Set([
  "usedTokens",
  "totalProcessedTokens",
  "maxTokens",
  "inputTokens",
  "cachedInputTokens",
  "outputTokens",
  "reasoningOutputTokens",
  "lastUsedTokens",
  "lastInputTokens",
  "lastCachedInputTokens",
  "lastOutputTokens",
  "lastReasoningOutputTokens",
  "cacheCreationInputTokens",
]);
type UsageContext = "event" | "payload" | "usage" | "cumulative" | undefined;

function redactSensitiveDiagnosticString(value: string): string {
  return redactSensitiveProcessArgs(value)
    .replace(
      /\b((?:authorization|proxy-authorization)\s*:\s*)(?:(?:basic|bearer)\s+)?[^\s,;]+/giu,
      "$1[redacted]",
    )
    .replace(
      /([?&](?:access[-_]?token|api[-_]?key|auth|authorization|cookie|credential|password|secret|token)=)[^&#\s]*/giu,
      "$1[redacted]",
    )
    .replace(
      /\b((?:access[-_]?token|api[-_]?key|auth|authorization|cookie|credential|password|secret|token)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&]+)/giu,
      "$1[redacted]",
    );
}

export function sanitizeDiagnosticValue(value: unknown, depth = 0): unknown {
  const isUsageEvent =
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).type === "thread.token-usage.updated";
  return sanitizeValue(value, depth, isUsageEvent ? "event" : undefined);
}

function sanitizeValue(value: unknown, depth: number, usageContext: UsageContext): unknown {
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") {
    const redacted = redactSensitiveDiagnosticString(value);
    return redacted.length <= MAX_STRING_CHARS
      ? redacted
      : `${redacted.slice(0, MAX_STRING_CHARS)}… [truncated ${redacted.length - MAX_STRING_CHARS} chars]`;
  }
  if (depth >= MAX_DEPTH) return "[depth limit]";
  if (Array.isArray(value)) {
    const length = Math.min(value.length, MAX_ARRAY_ITEMS);
    const out: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      out.push(sanitizeValue(value[index], depth + 1, undefined));
    }
    return out;
  }
  if (typeof value !== "object") return String(value);
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    if (count >= MAX_OBJECT_KEYS) break;
    count += 1;
    const entry = record[key];
    const isUsageCounter =
      (usageContext === "usage" || usageContext === "cumulative") &&
      (USAGE_COUNTER_KEYS.has(key) || (key === "tokenAccountingVersion" && entry === 1)) &&
      typeof entry === "number" &&
      Number.isSafeInteger(entry) &&
      entry >= 0;
    const childContext: UsageContext =
      usageContext === "event" && key === "payload"
        ? "payload"
        : usageContext === "payload" && key === "usage"
          ? "usage"
          : usageContext === "usage" && key === "cumulativeUsage"
            ? "cumulative"
            : undefined;
    const sanitized =
      SENSITIVE_KEY.test(key) && !isUsageCounter
        ? "[redacted]"
        : sanitizeValue(entry, depth + 1, childContext);
    if (key === "__proto__") {
      Object.defineProperty(out, key, {
        value: sanitized,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    } else {
      out[key] = sanitized;
    }
  }
  return out;
}
