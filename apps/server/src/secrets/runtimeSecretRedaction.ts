// FILE: runtimeSecretRedaction.ts
// Purpose: Process-scoped dynamic secret registry with whole-token boundary matching (including URL-encoded forms).
// Layer: Server secrets security
// Exports: MIN_REGISTERED_SECRET_LENGTH, MAX_REGISTERED_SECRETS, RuntimeSecretRegistry, registerSecretValue, unregisterSecretValue, clearRegisteredSecrets, registeredSecretCount, redactRegisteredSecrets

/** Ignore empty or short values (< 8 chars) to avoid noisy false positives on ordinary text. */
export const MIN_REGISTERED_SECRET_LENGTH = 8;

/** Upper bound on retained process-scoped secrets (oldest entries evicted FIFO/LRU). */
export const MAX_REGISTERED_SECRETS = 512;

const WORD_CHAR_PATTERN = /[A-Za-z0-9_]/;
// Encoded URL/JSON delimiters that can legally precede a secret inside an encoded query/redirect URL.
const LEFT_WORD_BOUNDARY = "(?:(?<![A-Za-z0-9_])|(?<=%(?:2[0267cfCF]|3[abdfABDF]|40)))";
const RIGHT_WORD_BOUNDARY = "(?![A-Za-z0-9_])";

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Convert a URL-encoded string into a regex fragment that keeps non-escape
 * characters case-sensitive while matching `%XX` hex escapes case-insensitively.
 */
function buildCaseInsensitivePercentPattern(encoded: string): string {
  let pattern = "";
  for (let index = 0; index < encoded.length; ) {
    if (
      encoded[index] === "%" &&
      index + 2 < encoded.length &&
      /^[0-9A-Fa-f]{2}$/.test(encoded.slice(index + 1, index + 3))
    ) {
      const hex = encoded.slice(index + 1, index + 3);
      pattern += `%${[...hex]
        .map((ch) => (/[A-Za-z]/.test(ch) ? `[${ch.toUpperCase()}${ch.toLowerCase()}]` : ch))
        .join("")}`;
      index += 3;
      continue;
    }
    pattern += escapeRegExp(encoded[index]!);
    index += 1;
  }
  return pattern;
}

function wrapWithTokenBoundaries(candidateSample: string, patternBody: string): string {
  const first = candidateSample[0] ?? "";
  const last = candidateSample[candidateSample.length - 1] ?? "";
  const prefix = WORD_CHAR_PATTERN.test(first) ? LEFT_WORD_BOUNDARY : "";
  const suffix = WORD_CHAR_PATTERN.test(last) ? RIGHT_WORD_BOUNDARY : "";
  return `${prefix}${patternBody}${suffix}`;
}

interface CompiledCandidate {
  readonly sampleLength: number;
  readonly pattern: string;
}

function candidatePatternsForSecret(secret: string): ReadonlyArray<CompiledCandidate> {
  const candidates: CompiledCandidate[] = [
    {
      sampleLength: secret.length,
      pattern: wrapWithTokenBoundaries(secret, escapeRegExp(secret)),
    },
  ];
  const encoded = encodeURIComponent(secret);
  if (encoded !== secret) {
    candidates.push({
      sampleLength: encoded.length,
      pattern: wrapWithTokenBoundaries(encoded, buildCaseInsensitivePercentPattern(encoded)),
    });
    if (encoded.includes("%20")) {
      const formEncoded = encoded.replaceAll("%20", "+");
      candidates.push({
        sampleLength: formEncoded.length,
        pattern: wrapWithTokenBoundaries(
          formEncoded,
          buildCaseInsensitivePercentPattern(formEncoded),
        ),
      });
    }
  }
  return candidates;
}

/**
 * Bounded, deterministic registry of runtime secret values that redacts exact
 * and URL-encoded occurrences only at whole-token boundaries.
 */
export class RuntimeSecretRegistry {
  private readonly secrets = new Set<string>();
  private compiledRegex: RegExp | null = null;
  private dirty = false;

  constructor(private readonly maxEntries = MAX_REGISTERED_SECRETS) {}

  register(value: string): boolean {
    if (
      typeof value !== "string" ||
      value.length < MIN_REGISTERED_SECRET_LENGTH ||
      value.trim().length < MIN_REGISTERED_SECRET_LENGTH
    ) {
      return false;
    }
    if (this.secrets.has(value)) {
      // Refresh recency order without forcing unnecessary recompilation.
      this.secrets.delete(value);
      this.secrets.add(value);
      return true;
    }
    while (this.secrets.size >= this.maxEntries) {
      const oldest = this.secrets.values().next().value;
      if (oldest === undefined) break;
      this.secrets.delete(oldest);
    }
    this.secrets.add(value);
    this.dirty = true;
    return true;
  }

  unregister(value: string): boolean {
    const removed = this.secrets.delete(value);
    if (removed) {
      this.dirty = true;
    }
    return removed;
  }

  clear(): void {
    if (this.secrets.size === 0 && this.compiledRegex === null) return;
    this.secrets.clear();
    this.compiledRegex = null;
    this.dirty = false;
  }

  get size(): number {
    return this.secrets.size;
  }

  redact(text: string, replacement = "[redacted]"): string {
    if (text.length === 0 || this.secrets.size === 0) return text;
    const matcher = this.getMatcher();
    if (matcher === null) return text;
    return text.replace(matcher, () => replacement);
  }

  private getMatcher(): RegExp | null {
    if (!this.dirty && this.compiledRegex !== null) {
      return this.compiledRegex;
    }
    const candidates: CompiledCandidate[] = [];
    for (const secret of this.secrets) {
      candidates.push(...candidatePatternsForSecret(secret));
    }
    if (candidates.length === 0) {
      this.compiledRegex = null;
      this.dirty = false;
      return null;
    }
    // Longest-first ordering prevents a shorter secret from partially matching a longer one.
    candidates.sort((left, right) => right.sampleLength - left.sampleLength);
    this.compiledRegex = new RegExp(
      candidates.map((candidate) => candidate.pattern).join("|"),
      "g",
    );
    this.dirty = false;
    return this.compiledRegex;
  }
}

const defaultRuntimeSecretRegistry = new RuntimeSecretRegistry();

/** Register a runtime secret value in the process-scoped redaction registry. */
export function registerSecretValue(value: string): boolean {
  return defaultRuntimeSecretRegistry.register(value);
}

/** Remove a previously registered secret value from the process-scoped registry. */
export function unregisterSecretValue(value: string): boolean {
  return defaultRuntimeSecretRegistry.unregister(value);
}

/** Clear all registered runtime secrets (primarily for test isolation). */
export function clearRegisteredSecrets(): void {
  defaultRuntimeSecretRegistry.clear();
}

/** Number of secret values currently held in the process-scoped registry. */
export function registeredSecretCount(): number {
  return defaultRuntimeSecretRegistry.size;
}

/** Redact all registered runtime secrets from `text` using whole-token boundary matching. */
export function redactRegisteredSecrets(text: string, replacement = "[redacted]"): string {
  return defaultRuntimeSecretRegistry.redact(text, replacement);
}
