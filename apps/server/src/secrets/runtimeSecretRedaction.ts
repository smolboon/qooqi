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

function isHexDigitCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function formatHexEscapeChar(ch: string, code: number): string {
  if ((code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66)) {
    return `[${ch.toUpperCase()}${ch.toLowerCase()}]`;
  }
  return ch;
}

/**
 * Convert a URL-encoded string into a regex fragment that keeps non-escape
 * characters case-sensitive while matching `%XX` hex escapes case-insensitively.
 */
function buildCaseInsensitivePercentPattern(encoded: string): string {
  let pattern = "";
  for (let index = 0; index < encoded.length; ) {
    if (encoded.charCodeAt(index) === 0x25 && index + 2 < encoded.length) {
      const c1 = encoded.charCodeAt(index + 1);
      const c2 = encoded.charCodeAt(index + 2);
      if (isHexDigitCode(c1) && isHexDigitCode(c2)) {
        pattern += `%${formatHexEscapeChar(encoded[index + 1]!, c1)}${formatHexEscapeChar(encoded[index + 2]!, c2)}`;
        index += 3;
        continue;
      }
    }
    pattern += escapeRegExp(encoded[index]!);
    index += 1;
  }
  return pattern;
}

interface CompiledCandidate {
  readonly sampleLength: number;
  readonly body: string;
  readonly boundaryMask: number;
}

function candidateBoundaryMask(sample: string): number {
  const first = sample[0] ?? "";
  const last = sample[sample.length - 1] ?? "";
  return (WORD_CHAR_PATTERN.test(first) ? 1 : 0) | (WORD_CHAR_PATTERN.test(last) ? 2 : 0);
}

function wrapBoundaryGroup(boundaryMask: number, groupBody: string): string {
  const prefix = (boundaryMask & 1) !== 0 ? LEFT_WORD_BOUNDARY : "";
  const suffix = (boundaryMask & 2) !== 0 ? RIGHT_WORD_BOUNDARY : "";
  return `${prefix}${groupBody}${suffix}`;
}

function candidatePatternsForSecret(secret: string): ReadonlyArray<CompiledCandidate> {
  const candidates: CompiledCandidate[] = [
    {
      sampleLength: secret.length,
      body: escapeRegExp(secret),
      boundaryMask: candidateBoundaryMask(secret),
    },
  ];
  const encoded = encodeURIComponent(secret);
  if (encoded !== secret) {
    candidates.push({
      sampleLength: encoded.length,
      body: buildCaseInsensitivePercentPattern(encoded),
      boundaryMask: candidateBoundaryMask(encoded),
    });
    if (encoded.includes("%20")) {
      const formEncoded = encoded.replaceAll("%20", "+");
      candidates.push({
        sampleLength: formEncoded.length,
        body: buildCaseInsensitivePercentPattern(formEncoded),
        boundaryMask: candidateBoundaryMask(formEncoded),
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
  private readonly secretCandidates = new Map<string, ReadonlyArray<CompiledCandidate>>();
  private compiledRegex: RegExp | null = null;
  private minCandidateLength = Number.POSITIVE_INFINITY;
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
    const existing = this.secretCandidates.get(value);
    if (existing !== undefined) {
      // Refresh recency order without forcing unnecessary recompilation.
      this.secretCandidates.delete(value);
      this.secretCandidates.set(value, existing);
      return true;
    }
    while (this.secretCandidates.size >= this.maxEntries) {
      const oldest = this.secretCandidates.keys().next().value;
      if (oldest === undefined) break;
      this.secretCandidates.delete(oldest);
    }
    const candidates = candidatePatternsForSecret(value);
    this.secretCandidates.set(value, candidates);
    for (const candidate of candidates) {
      if (candidate.sampleLength < this.minCandidateLength) {
        this.minCandidateLength = candidate.sampleLength;
      }
    }
    this.dirty = true;
    return true;
  }

  unregister(value: string): boolean {
    const removed = this.secretCandidates.delete(value);
    if (removed) {
      this.dirty = true;
      if (this.secretCandidates.size === 0) {
        this.compiledRegex = null;
        this.minCandidateLength = Number.POSITIVE_INFINITY;
        this.dirty = false;
      }
    }
    return removed;
  }

  clear(): void {
    if (this.secretCandidates.size === 0 && this.compiledRegex === null) return;
    this.secretCandidates.clear();
    this.compiledRegex = null;
    this.minCandidateLength = Number.POSITIVE_INFINITY;
    this.dirty = false;
  }

  get size(): number {
    return this.secretCandidates.size;
  }

  redact(text: string, replacement = "[redacted]"): string {
    if (
      this.secretCandidates.size === 0 ||
      text.length === 0 ||
      text.length < this.minCandidateLength
    ) {
      return text;
    }
    const matcher = this.getMatcher();
    if (matcher === null) return text;
    return text.replace(matcher, () => replacement);
  }

  private getMatcher(): RegExp | null {
    if (!this.dirty && this.compiledRegex !== null) {
      return this.compiledRegex;
    }
    const candidates: CompiledCandidate[] = [];
    let minLen = Number.POSITIVE_INFINITY;
    for (const entries of this.secretCandidates.values()) {
      for (const candidate of entries) {
        candidates.push(candidate);
        if (candidate.sampleLength < minLen) {
          minLen = candidate.sampleLength;
        }
      }
    }
    this.minCandidateLength = minLen;
    if (candidates.length === 0) {
      this.compiledRegex = null;
      this.dirty = false;
      return null;
    }
    // Longest-first ordering prevents a shorter secret from partially matching a longer one.
    candidates.sort((left, right) => right.sampleLength - left.sampleLength);
    // Deduplicate identical pattern+boundary entries and factor shared boundary assertions
    // across consecutive runs so lookbehind/lookahead assertions aren't repeated per secret.
    const seen = new Set<string>();
    const grouped: string[] = [];
    let currentMask = -1;
    let currentBodies: string[] = [];
    const flushGroup = () => {
      if (currentBodies.length === 0) return;
      const body =
        currentBodies.length === 1 ? currentBodies[0]! : `(?:${currentBodies.join("|")})`;
      grouped.push(wrapBoundaryGroup(currentMask, body));
      currentBodies = [];
    };
    for (const candidate of candidates) {
      const dedupeKey = `${candidate.boundaryMask}\0${candidate.body}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      if (candidate.boundaryMask !== currentMask) {
        flushGroup();
        currentMask = candidate.boundaryMask;
      }
      currentBodies.push(candidate.body);
    }
    flushGroup();
    this.compiledRegex = new RegExp(grouped.join("|"), "g");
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
