// FILE: sanitizedBackupExport.ts
// Purpose: Pure-TS + node:zlib deterministic ZIP backup exporter for strictly allowlisted
//          non-secret Qooqi config/metadata with hard security denylist, symlink defense,
//          secret scrubbing, and strict byte/file caps.
// Layer: Desktop headless backup/export utility (zero external binaries, zero UI)
// Exports: exportSanitizedBackup, buildDeterministicZip, parseZipArchive, computeCrc32,
//          scrubSecretsFromText, scrubSecretsFromJsonValue, isBackupPathAllowed,
//          isBackupPathDenied, SanitizedBackupLimitError

import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import * as zlib from "node:zlib";

const deflateRawAsync = promisify(zlib.deflateRaw);

function inflateRawBounded(data: Buffer, maxOutputLength: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zlib.inflateRaw(data, { maxOutputLength }, (error, result) => {
      if (error) reject(error);
      else resolve(result);
    });
  });
}

export const MAX_BACKUP_UNCOMPRESSED_BYTES = 25 * 1024 * 1024; // 25 MiB
export const MAX_BACKUP_FILE_COUNT = 500;
export const BACKUP_MANIFEST_SCHEMA_VERSION = 1;
export const REDACTED_VALUE = "[REDACTED]";

const ZIP_LOCAL_FILE_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;
const ZIP_UTF8_FLAG = 0x0800;
const ZIP_VERSION_NEEDED = 20;
const ZIP_VERSION_MADE_BY = 0x0314; // Unix, ZIP 2.0
const ZIP_EXTERNAL_ATTR_REGULAR_FILE = 0x81a40000; // 0100644 << 16
// Deterministic DOS timestamp: 1980-01-01 00:00:00
const ZIP_FIXED_DOS_TIME = 0x0000;
const ZIP_FIXED_DOS_DATE = 0x0021;

const ALLOWLISTED_ROOT_FILES: ReadonlySet<string> = new Set([
  "settings.json",
  "keybindings.json",
  "skills-lock.json",
  "appearance.json",
  "preferences.json",
  "window-state.json",
]);

const ALLOWLISTED_DIAGNOSTIC_FILES: ReadonlySet<string> = new Set([
  "diagnostics/summary.json",
  "diagnostics/usage-snapshot.json",
]);

const DENIED_DIRECTORY_SEGMENTS: ReadonlySet<string> = new Set([
  "secrets",
  "secret",
  "credentials",
  "credential",
  "vault",
  "vaults",
  "cookies",
  "tokens",
  "oauth",
  "auth",
  "ssh",
  ".ssh",
  "gnupg",
  ".gnupg",
  "keychain",
  "sessions",
  "session",
  "browser-profile",
  "browser-profiles",
  "userdata",
  "user-data",
  "workspaces",
  "workspace",
  "worktrees",
  "projects",
  "repos",
  "repositories",
  "node_modules",
  ".git",
  "cache",
  "caches",
  "logs",
  "tmp",
  "temp",
  "crashpad",
  "dumps",
]);

const DENIED_EXACT_FILENAMES: ReadonlySet<string> = new Set([
  "vault.enc",
  "sessions.enc",
  "vault.key",
  "key-protection.json",
  "cookies",
  "cookies-journal",
  "login data",
  "web data",
  "local state",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "known_hosts",
  "authorized_keys",
  "netrc",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  ".dockerconfigjson",
  "state.sqlite",
  "state.sqlite-wal",
  "state.sqlite-shm",
  "state.sqlite-journal",
]);

const DENIED_FILENAME_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /\.env$/i,
  /\.(?:pem|key|p12|pfx|jks|kdbx|asc|gpg|age|enc|secret|secrets|token|tokens|cookie|cookies|cred|creds|credentials)$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?$/i,
  /(?:^|[._-])(?:credential|credentials|secret|secrets|cookie|cookies|oauth|auth[-_]?token|session|sessions|vault|private[-_]?key|api[-_]?key|password|passwd|shadow|token|tokens)(?:$|[._-])/i,
  /\.sqlite3?(?:-(?:wal|shm|journal))?$/i,
  /\.db(?:-(?:wal|shm|journal))?$/i,
  /\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|swift|c|cc|cpp|h|hpp|sh|bash|zsh|ps1|bat|cmd|exe|dll|dylib|so)$/i,
];

const FORBIDDEN_JSON_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

const SENSITIVE_KEY_SINGLE_WORDS: ReadonlySet<string> = new Set([
  "secret",
  "secrets",
  "password",
  "passwords",
  "passwd",
  "pwd",
  "passphrase",
  "credential",
  "credentials",
  "cookie",
  "cookies",
  "oauth",
  "bearer",
  "authorization",
  "jwt",
  "apikey",
  "privatekey",
  "auth",
]);

const SENSITIVE_KEY_MODIFIERS: ReadonlySet<string> = new Set([
  "api",
  "private",
  "signing",
  "encryption",
  "master",
  "access",
  "secret",
  "session",
  "client",
  "ssh",
  "webhook",
  "auth",
  "refresh",
  "bot",
  "service",
]);

const HARMLESS_NUMERIC_TOKEN_KEYS: ReadonlySet<string> = new Set([
  "maxtokens",
  "max_tokens",
  "tokencount",
  "token_count",
  "tokenlimit",
  "token_limit",
  "tokenbudget",
  "token_budget",
  "contexttokens",
  "context_tokens",
]);

export type SanitizedBackupLimitCode =
  | "MAX_FILE_COUNT_EXCEEDED"
  | "MAX_UNCOMPRESSED_BYTES_EXCEEDED";

export class SanitizedBackupLimitError extends Error {
  readonly code: SanitizedBackupLimitCode;

  constructor(code: SanitizedBackupLimitCode, message: string) {
    super(message);
    this.name = "SanitizedBackupLimitError";
    this.code = code;
  }
}

export interface ZipInputEntry {
  readonly name: string;
  readonly data: Uint8Array;
}

export interface ParsedZipEntry {
  readonly name: string;
  readonly method: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly data: Buffer;
}

export interface BuildZipLimits {
  readonly maxUncompressedBytes?: number;
  readonly maxFileCount?: number;
}

export interface ExportSanitizedBackupOptions {
  /** Optional cap <= 25 MiB (default: 25 MiB). */
  readonly maxUncompressedBytes?: number;
  /** Optional cap <= 500 (default: 500). */
  readonly maxFileCount?: number;
  /**
   * Explicitly disabled by default. When true, never copies raw `state.sqlite*` bytes;
   * emits only a tiny non-secret `database-metadata.json` with presence & byte size.
   */
  readonly includeDatabaseMetadata?: boolean;
  /** Optional destination path to write the finished ZIP file (rejects symlinks). */
  readonly outputPath?: string;
}

export type BackupExclusionReason =
  | "denylisted"
  | "not-allowlisted"
  | "symlink"
  | "non-regular-file"
  | "database-excluded-by-default";

export interface BackupExclusionRecord {
  readonly relativePath: string;
  readonly reason: BackupExclusionReason;
}

export interface ExportSanitizedBackupResult {
  readonly zipBytes: Buffer;
  readonly sha256: string;
  readonly includedFiles: readonly string[];
  readonly excluded: readonly BackupExclusionRecord[];
  readonly redactionCount: number;
  readonly totalUncompressedBytes: number;
  readonly totalCompressedBytes: number;
}

// Precompute standard IEEE 802.3 CRC-32 lookup table once.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let bit = 0; bit < 8; bit += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/** Computes standard IEEE 802.3 CRC-32 checksum for `data`. */
export function computeCrc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.byteLength; i += 1) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function normalizePosixRelativePath(relativePath: string): string | null {
  if (relativePath.length === 0 || relativePath.includes("\0") || relativePath.includes("\\")) {
    return null;
  }
  if (relativePath.startsWith("/") || relativePath.endsWith("/")) {
    return null;
  }
  const segments = relativePath.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      return null;
    }
  }
  return segments.join("/");
}

/**
 * Returns true if a relative POSIX path inside `<qooqiHome>` hits the hard security denylist.
 * Denylist ALWAYS takes precedence over every allowlist rule.
 */
export function isBackupPathDenied(relativePath: string): boolean {
  const normalized = normalizePosixRelativePath(relativePath);
  if (normalized === null) return true;

  const segments = normalized.split("/");
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (DENIED_DIRECTORY_SEGMENTS.has(segments[i]!.toLowerCase())) {
      return true;
    }
  }

  const baseName = segments.at(-1)!;
  const lowerBase = baseName.toLowerCase();
  if (DENIED_EXACT_FILENAMES.has(lowerBase)) {
    return true;
  }
  return DENIED_FILENAME_PATTERNS.some((pattern) => pattern.test(baseName));
}

/**
 * Returns true iff `relativePath` is both NOT denylisted AND explicitly allowlisted
 * as non-secret Qooqi config/metadata.
 */
export function isBackupPathAllowed(relativePath: string): boolean {
  const normalized = normalizePosixRelativePath(relativePath);
  if (normalized === null || isBackupPathDenied(normalized)) {
    return false;
  }
  if (ALLOWLISTED_ROOT_FILES.has(normalized)) {
    return true;
  }
  if (ALLOWLISTED_DIAGNOSTIC_FILES.has(normalized)) {
    return true;
  }
  if (normalized.startsWith("themes/")) {
    const rest = normalized.slice("themes/".length);
    if (!rest.includes("/") && rest.toLowerCase().endsWith(".json") && !rest.startsWith(".")) {
      return true;
    }
  }
  return false;
}

function splitKeyIntoLowerWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);
}

function isSensitiveJsonKey(key: string, value: unknown): boolean {
  const compact = key.toLowerCase().replace(/[^a-z0-9_]/g, "");
  if (typeof value === "number" && HARMLESS_NUMERIC_TOKEN_KEYS.has(compact)) {
    return false;
  }

  const words = splitKeyIntoLowerWords(key);
  for (const word of words) {
    if (SENSITIVE_KEY_SINGLE_WORDS.has(word)) {
      return true;
    }
    if (word === "token" || word === "tokens") {
      return true;
    }
  }

  // Detect compound key names like apiKey, privateKey, signingKey, sessionId, accessKey.
  for (let i = 0; i + 1 < words.length; i += 1) {
    const left = words[i]!;
    const right = words[i + 1]!;
    if ((right === "key" || right === "keys") && SENSITIVE_KEY_MODIFIERS.has(left)) {
      return true;
    }
    if (left === "session" && (right === "id" || right === "key")) {
      return true;
    }
  }

  return false;
}

interface TextScrubRule {
  readonly pattern: RegExp;
  readonly replace: string | ((match: string, ...groups: string[]) => string);
}

const TEXT_SCRUB_RULES: readonly TextScrubRule[] = [
  // Complete or truncated PEM private key blocks.
  {
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|(?=$))/g,
    replace: "[REDACTED_PRIVATE_KEY]",
  },
  {
    pattern:
      /-----BEGIN PGP PRIVATE KEY BLOCK-----[\s\S]*?(?:-----END PGP PRIVATE KEY BLOCK-----|(?=$))/g,
    replace: "[REDACTED_PRIVATE_KEY]",
  },
  // Bearer / Basic credentials.
  {
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi,
    replace: `Bearer ${REDACTED_VALUE}`,
  },
  {
    pattern: /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi,
    replace: `Basic ${REDACTED_VALUE}`,
  },
  // Known API key / token formats (OpenAI, Anthropic, Stripe, GitHub, Slack, AWS, Google, etc.).
  {
    pattern: /\bsk-(?:ant-|proj-|live-|test-|svcacct-)?[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g,
    replace: REDACTED_VALUE,
  },
  {
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{8,}(?![A-Za-z0-9_])/g,
    replace: REDACTED_VALUE,
  },
  {
    pattern: /\bgithub_pat_[A-Za-z0-9_]{12,}(?![A-Za-z0-9_])/g,
    replace: REDACTED_VALUE,
  },
  {
    pattern: /\bxox[abprso]-[A-Za-z0-9-]{8,}(?![A-Za-z0-9-])/g,
    replace: REDACTED_VALUE,
  },
  {
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: REDACTED_VALUE,
  },
  {
    pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g,
    replace: REDACTED_VALUE,
  },
  {
    pattern:
      /\b(?:npm_[A-Za-z0-9]{16,}|pypi-[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{16,}|pk_(?:live|test)_[A-Za-z0-9]{12,}|rk_(?:live|test)_[A-Za-z0-9]{12,}|sk_or_v1_[A-Za-z0-9]{16,})\b/g,
    replace: REDACTED_VALUE,
  },
  // JSON Web Tokens (three base64url segments starting with eyJ).
  {
    pattern: /\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g,
    replace: REDACTED_VALUE,
  },
  // URL embedded credentials (https://user:pass@host).
  {
    pattern: /\b([a-z][a-z0-9+.-]{0,15}:\/\/)([^/\s@:]+:[^/\s@]+)@/gi,
    replace: (_match, scheme) => `${scheme}${REDACTED_VALUE}@`,
  },
  // Sensitive key=value / "key": "value" fallback for free text or malformed JSON.
  {
    pattern:
      /(["']?)([A-Za-z][A-Za-z0-9_-]{1,63})(["']?)(\s*[:=]\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&}\]]+)/g,
    replace: (match, openQ, key, closeQ, sep, val) => {
      if (!isSensitiveJsonKey(key, val)) return match;
      if (
        val === `"${REDACTED_VALUE}"` ||
        val === `'${REDACTED_VALUE}'` ||
        val === REDACTED_VALUE
      ) {
        return match;
      }
      const replacementVal = val.startsWith('"')
        ? `"${REDACTED_VALUE}"`
        : val.startsWith("'")
          ? `'${REDACTED_VALUE}'`
          : REDACTED_VALUE;
      return `${openQ}${key}${closeQ}${sep}${replacementVal}`;
    },
  },
];

/**
 * Scrubs secret-shaped tokens, PEM private keys, Bearer/Basic credentials, embedded URL
 * credentials, and sensitive key/value pairs from free text.
 */
export function scrubSecretsFromText(text: string): {
  readonly text: string;
  readonly redactions: number;
} {
  let out = text;
  let redactions = 0;

  for (const rule of TEXT_SCRUB_RULES) {
    rule.pattern.lastIndex = 0;
    out = out.replace(rule.pattern, (match, ...args: unknown[]) => {
      const replacement =
        typeof rule.replace === "string"
          ? rule.replace
          : rule.replace(match, ...(args.slice(0, -2) as string[]));
      if (replacement !== match) {
        redactions += 1;
      }
      return replacement;
    });
  }

  return { text: out, redactions };
}

function parseJsonSafe(
  rawText: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  const stripped = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
  try {
    const parsed: unknown = JSON.parse(stripped);
    return { ok: true, value: parsed };
  } catch {
    return { ok: false };
  }
}

/**
 * Recursively scrubs sensitive JSON keys and secret-shaped strings from a parsed JSON value
 * while stripping prototype-pollution keys (`__proto__`, `constructor`, `prototype`).
 */
export function scrubSecretsFromJsonValue(
  value: unknown,
  maxDepth = 32,
): { readonly value: unknown; readonly redactions: number } {
  let redactions = 0;

  const visit = (node: unknown, depth: number): unknown => {
    if (depth > maxDepth) {
      return REDACTED_VALUE;
    }
    if (typeof node === "string") {
      const scrubbed = scrubSecretsFromText(node);
      redactions += scrubbed.redactions;
      return scrubbed.text;
    }
    if (node === null || typeof node !== "object") {
      return node;
    }
    if (Array.isArray(node)) {
      return node.map((item) => visit(item, depth + 1));
    }

    const out = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(node as Record<string, unknown>)) {
      if (FORBIDDEN_JSON_KEYS.has(key)) {
        redactions += 1;
        continue;
      }
      const child = (node as Record<string, unknown>)[key];
      if (isSensitiveJsonKey(key, child)) {
        out[key] = REDACTED_VALUE;
        redactions += 1;
      } else {
        out[key] = visit(child, depth + 1);
      }
    }
    return out;
  };

  return { value: visit(value, 0), redactions };
}

function sanitizeJsonBuffer(rawBytes: Uint8Array): {
  readonly bytes: Buffer;
  readonly redactions: number;
} {
  const rawText = Buffer.from(rawBytes).toString("utf8");
  const parsed = parseJsonSafe(rawText);
  if (parsed.ok) {
    const scrubbed = scrubSecretsFromJsonValue(parsed.value);
    return {
      bytes: Buffer.from(`${JSON.stringify(scrubbed.value, null, 2)}\n`, "utf8"),
      redactions: scrubbed.redactions,
    };
  }
  const scrubbedText = scrubSecretsFromText(
    rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText,
  );
  return {
    bytes: Buffer.from(scrubbedText.text, "utf8"),
    redactions: scrubbedText.redactions,
  };
}

function resolveLimits(limits?: BuildZipLimits): {
  readonly maxUncompressedBytes: number;
  readonly maxFileCount: number;
} {
  const maxUncompressedBytes = limits?.maxUncompressedBytes ?? MAX_BACKUP_UNCOMPRESSED_BYTES;
  const maxFileCount = limits?.maxFileCount ?? MAX_BACKUP_FILE_COUNT;

  if (
    !Number.isInteger(maxUncompressedBytes) ||
    maxUncompressedBytes <= 0 ||
    maxUncompressedBytes > MAX_BACKUP_UNCOMPRESSED_BYTES
  ) {
    throw new RangeError(
      `maxUncompressedBytes must be an integer in [1, ${MAX_BACKUP_UNCOMPRESSED_BYTES}].`,
    );
  }
  if (
    !Number.isInteger(maxFileCount) ||
    maxFileCount <= 0 ||
    maxFileCount > MAX_BACKUP_FILE_COUNT
  ) {
    throw new RangeError(`maxFileCount must be an integer in [1, ${MAX_BACKUP_FILE_COUNT}].`);
  }

  return { maxUncompressedBytes, maxFileCount };
}

/**
 * Pure-TS + `node:zlib` deterministic ZIP archive builder (IEEE CRC-32 + raw Deflate,
 * strictly sorted entries, fixed DOS timestamp, zero external binaries).
 */
export async function buildDeterministicZip(
  entries: readonly ZipInputEntry[],
  limits?: BuildZipLimits,
): Promise<{
  readonly zipBytes: Buffer;
  readonly totalUncompressedBytes: number;
  readonly totalCompressedBytes: number;
}> {
  const { maxUncompressedBytes, maxFileCount } = resolveLimits(limits);

  if (entries.length > maxFileCount) {
    throw new SanitizedBackupLimitError(
      "MAX_FILE_COUNT_EXCEEDED",
      `Backup file count (${entries.length}) exceeds maximum (${maxFileCount}).`,
    );
  }

  const normalizedEntries: Array<{ readonly name: string; readonly data: Uint8Array }> = [];
  const seenNames = new Set<string>();
  let totalUncompressedBytes = 0;

  for (const entry of entries) {
    const normalizedName = normalizePosixRelativePath(entry.name);
    if (normalizedName === null) {
      throw new RangeError(`Invalid ZIP entry path: "${entry.name}".`);
    }
    if (seenNames.has(normalizedName)) {
      throw new RangeError(`Duplicate ZIP entry path: "${normalizedName}".`);
    }
    seenNames.add(normalizedName);

    totalUncompressedBytes += entry.data.byteLength;
    if (totalUncompressedBytes > maxUncompressedBytes) {
      throw new SanitizedBackupLimitError(
        "MAX_UNCOMPRESSED_BYTES_EXCEEDED",
        `Backup uncompressed size (${totalUncompressedBytes} bytes) exceeds maximum (${maxUncompressedBytes} bytes).`,
      );
    }

    normalizedEntries.push({ name: normalizedName, data: entry.data });
  }

  // Deterministic code-unit lexicographic sort.
  normalizedEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  let totalCompressedBytes = 0;

  for (const entry of normalizedEntries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const uncompressedBytes = Buffer.from(
      entry.data.buffer,
      entry.data.byteOffset,
      entry.data.byteLength,
    );
    const crc = computeCrc32(uncompressedBytes);
    const compressedBytes = await deflateRawAsync(uncompressedBytes, {
      level: zlib.constants.Z_DEFAULT_COMPRESSION,
    });
    const method = ZIP_METHOD_DEFLATE;

    totalCompressedBytes += compressedBytes.byteLength;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(ZIP_LOCAL_FILE_HEADER_SIG, 0);
    localHeader.writeUInt16LE(ZIP_VERSION_NEEDED, 4);
    localHeader.writeUInt16LE(ZIP_UTF8_FLAG, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(ZIP_FIXED_DOS_TIME, 10);
    localHeader.writeUInt16LE(ZIP_FIXED_DOS_DATE, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressedBytes.byteLength, 18);
    localHeader.writeUInt32LE(uncompressedBytes.byteLength, 22);
    localHeader.writeUInt16LE(nameBytes.byteLength, 26);
    localHeader.writeUInt16LE(0, 28);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(ZIP_CENTRAL_DIR_HEADER_SIG, 0);
    centralHeader.writeUInt16LE(ZIP_VERSION_MADE_BY, 4);
    centralHeader.writeUInt16LE(ZIP_VERSION_NEEDED, 6);
    centralHeader.writeUInt16LE(ZIP_UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(ZIP_FIXED_DOS_TIME, 12);
    centralHeader.writeUInt16LE(ZIP_FIXED_DOS_DATE, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressedBytes.byteLength, 20);
    centralHeader.writeUInt32LE(uncompressedBytes.byteLength, 24);
    centralHeader.writeUInt16LE(nameBytes.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(ZIP_EXTERNAL_ATTR_REGULAR_FILE, 38);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBytes, compressedBytes);
    centralParts.push(centralHeader, nameBytes);

    offset += localHeader.byteLength + nameBytes.byteLength + compressedBytes.byteLength;
  }

  const centralDirOffset = offset;
  let centralDirSize = 0;
  for (const part of centralParts) {
    centralDirSize += part.byteLength;
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(ZIP_EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(normalizedEntries.length, 8);
  eocd.writeUInt16LE(normalizedEntries.length, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(centralDirOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return {
    zipBytes: Buffer.concat([...localParts, ...centralParts, eocd]),
    totalUncompressedBytes,
    totalCompressedBytes,
  };
}

/**
 * Parses and verifies a ZIP archive buffer using `node:zlib` raw inflate and CRC-32 validation.
 * Enforces file-count and uncompressed-byte caps before and during inflation to prevent ZIP bombs.
 */
export async function parseZipArchive(
  zipBytes: Uint8Array,
  limits?: BuildZipLimits,
): Promise<ParsedZipEntry[]> {
  const { maxUncompressedBytes, maxFileCount } = resolveLimits(limits);
  const buf = Buffer.from(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  if (buf.byteLength < 22) {
    throw new Error("ZIP archive is truncated (smaller than End of Central Directory record).");
  }

  // Locate EOCD signature scanning backwards from end of buffer.
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.byteLength - 65_557);
  for (let i = buf.byteLength - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === ZIP_EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("ZIP End of Central Directory signature not found.");
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  if (totalEntries > maxFileCount) {
    throw new SanitizedBackupLimitError(
      "MAX_FILE_COUNT_EXCEEDED",
      `ZIP archive entry count (${totalEntries}) exceeds maximum (${maxFileCount}).`,
    );
  }
  const centralDirSize = buf.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);
  const centralDirEnd = centralDirOffset + centralDirSize;
  if (centralDirEnd > eocdOffset) {
    throw new Error("ZIP Central Directory bounds exceed archive size.");
  }

  const parsed: ParsedZipEntry[] = [];
  let cursor = centralDirOffset;
  let totalUncompressed = 0;
  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cursor + 46 > centralDirEnd || buf.readUInt32LE(cursor) !== ZIP_CENTRAL_DIR_HEADER_SIG) {
      throw new Error(`Invalid ZIP Central Directory header at entry ${idx}.`);
    }
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLength = buf.readUInt16LE(cursor + 28);
    const extraLength = buf.readUInt16LE(cursor + 30);
    const commentLength = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const nextCursor = cursor + 46 + nameLength + extraLength + commentLength;
    if (nextCursor > centralDirEnd) {
      throw new Error(`ZIP Central Directory entry ${idx} exceeds central directory bounds.`);
    }
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");
    cursor = nextCursor;

    const remainingBytes = maxUncompressedBytes - totalUncompressed;
    if (uncompressedSize > remainingBytes) {
      throw new SanitizedBackupLimitError(
        "MAX_UNCOMPRESSED_BYTES_EXCEEDED",
        `ZIP entry "${name}" (${uncompressedSize} bytes) exceeds remaining uncompressed budget (${remainingBytes} bytes).`,
      );
    }

    if (
      localHeaderOffset + 30 > buf.byteLength ||
      buf.readUInt32LE(localHeaderOffset) !== ZIP_LOCAL_FILE_HEADER_SIG
    ) {
      throw new Error(`Invalid ZIP Local File Header for "${name}".`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataStart > buf.byteLength || dataEnd > buf.byteLength) {
      throw new Error(`Compressed data out of bounds for "${name}".`);
    }

    const compressedSlice = buf.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === ZIP_METHOD_STORE) {
      if (compressedSlice.byteLength > remainingBytes) {
        throw new SanitizedBackupLimitError(
          "MAX_UNCOMPRESSED_BYTES_EXCEEDED",
          `ZIP entry "${name}" (${compressedSlice.byteLength} bytes) exceeds remaining uncompressed budget (${remainingBytes} bytes).`,
        );
      }
      data = Buffer.from(compressedSlice);
    } else if (method === ZIP_METHOD_DEFLATE) {
      // Bound zlib output strictly to declared size (min 1 so empty entries still reject bombs).
      const maxOutputLength = Math.max(1, Math.min(uncompressedSize, remainingBytes));
      try {
        data = await inflateRawBounded(compressedSlice, maxOutputLength);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ERR_BUFFER_TOO_LARGE" || code === "ERR_OUT_OF_RANGE") {
          throw new SanitizedBackupLimitError(
            "MAX_UNCOMPRESSED_BYTES_EXCEEDED",
            `ZIP entry "${name}" inflated output exceeded ${maxOutputLength} bytes.`,
          );
        }
        throw error;
      }
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for "${name}".`);
    }

    if (data.byteLength !== uncompressedSize) {
      throw new Error(
        `Uncompressed size mismatch for "${name}": expected ${uncompressedSize}, got ${data.byteLength}.`,
      );
    }
    totalUncompressed += data.byteLength;
    const actualCrc = computeCrc32(data);
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `CRC-32 mismatch for "${name}": expected ${expectedCrc.toString(16)}, got ${actualCrc.toString(16)}.`,
      );
    }

    parsed.push({
      name,
      method,
      crc32: actualCrc,
      compressedSize,
      uncompressedSize,
      data,
    });
  }

  return parsed;
}

async function readRegularFileNoFollowBounded(
  filePath: string,
  maxBytes: number,
): Promise<
  | { readonly kind: "ok"; readonly bytes: Buffer }
  | { readonly kind: "skip"; readonly reason: BackupExclusionReason }
  | { readonly kind: "oversized"; readonly size: number }
> {
  let lstatRes: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    lstatRes = await fs.lstat(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { kind: "skip", reason: "not-allowlisted" };
    }
    throw error;
  }

  if (lstatRes.isSymbolicLink()) {
    return { kind: "skip", reason: "symlink" };
  }
  if (!lstatRes.isFile()) {
    return { kind: "skip", reason: "non-regular-file" };
  }
  if (lstatRes.size > maxBytes) {
    return { kind: "oversized", size: lstatRes.size };
  }

  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, openFlags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "EPERM") {
      return { kind: "skip", reason: "symlink" };
    }
    if (code === "ENOENT") {
      return { kind: "skip", reason: "not-allowlisted" };
    }
    throw error;
  }

  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      return { kind: "skip", reason: "non-regular-file" };
    }
    if (fdStat.dev !== lstatRes.dev || fdStat.ino !== lstatRes.ino) {
      return { kind: "skip", reason: "symlink" };
    }
    if (fdStat.size > maxBytes) {
      return { kind: "oversized", size: fdStat.size };
    }

    const chunks: Buffer[] = [];
    let totalRead = 0;
    const chunkSize = Math.min(64 * 1024, Math.max(1024, maxBytes + 1));
    const buf = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.byteLength, null);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
      if (totalRead > maxBytes) {
        return { kind: "oversized", size: totalRead };
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return { kind: "ok", bytes: Buffer.concat(chunks, totalRead) };
  } finally {
    await handle.close();
  }
}

async function isSafeSubdirectory(canonicalRoot: string, dirPath: string): Promise<boolean> {
  try {
    const st = await fs.lstat(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    const resolved = await fs.realpath(dirPath);
    const rel = path.relative(canonicalRoot, resolved);
    return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

/**
 * Exports strictly allowlisted non-secret Qooqi config and metadata under `qooqiHome`
 * into a deterministic, scrubbed, compressed ZIP archive.
 */
export async function exportSanitizedBackup(
  qooqiHome: string,
  options?: ExportSanitizedBackupOptions,
): Promise<ExportSanitizedBackupResult> {
  const { maxUncompressedBytes, maxFileCount } = resolveLimits(options);
  const includeDatabaseMetadata = options?.includeDatabaseMetadata === true;

  const rootLstat = await fs.lstat(qooqiHome);
  if (rootLstat.isSymbolicLink()) {
    throw new Error("Refusing to export backup from a symbolic link root directory.");
  }
  if (!rootLstat.isDirectory()) {
    throw new Error("Backup root path must be an existing directory.");
  }
  const canonicalRoot = await fs.realpath(qooqiHome);

  const excluded: BackupExclusionRecord[] = [];
  const candidateRelPaths: string[] = [];

  // Inspect top-level directory without descending into denied or workspace folders.
  const rootEntries = (await fs.readdir(canonicalRoot, { withFileTypes: true })).toSorted((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );

  for (const entry of rootEntries) {
    const relPath = entry.name;
    const fullPath = path.join(canonicalRoot, relPath);

    if (entry.isSymbolicLink()) {
      excluded.push({ relativePath: relPath, reason: "symlink" });
      continue;
    }

    if (entry.isDirectory()) {
      if (relPath === "themes") {
        if (!(await isSafeSubdirectory(canonicalRoot, fullPath))) {
          excluded.push({ relativePath: relPath, reason: "symlink" });
          continue;
        }
        const themeEntries = (await fs.readdir(fullPath, { withFileTypes: true })).toSorted(
          (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
        );
        for (const themeEntry of themeEntries) {
          const themeRel = `themes/${themeEntry.name}`;
          if (themeEntry.isSymbolicLink()) {
            excluded.push({ relativePath: themeRel, reason: "symlink" });
          } else if (!themeEntry.isFile()) {
            excluded.push({ relativePath: themeRel, reason: "non-regular-file" });
          } else if (isBackupPathDenied(themeRel)) {
            excluded.push({ relativePath: themeRel, reason: "denylisted" });
          } else if (isBackupPathAllowed(themeRel)) {
            candidateRelPaths.push(themeRel);
          } else {
            excluded.push({ relativePath: themeRel, reason: "not-allowlisted" });
          }
        }
        continue;
      }

      if (relPath === "diagnostics") {
        if (!(await isSafeSubdirectory(canonicalRoot, fullPath))) {
          excluded.push({ relativePath: relPath, reason: "symlink" });
          continue;
        }
        const diagEntries = (await fs.readdir(fullPath, { withFileTypes: true })).toSorted((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        );
        for (const diagEntry of diagEntries) {
          const diagRel = `diagnostics/${diagEntry.name}`;
          if (diagEntry.isSymbolicLink()) {
            excluded.push({ relativePath: diagRel, reason: "symlink" });
          } else if (!diagEntry.isFile()) {
            excluded.push({ relativePath: diagRel, reason: "non-regular-file" });
          } else if (isBackupPathDenied(diagRel)) {
            excluded.push({ relativePath: diagRel, reason: "denylisted" });
          } else if (isBackupPathAllowed(diagRel)) {
            candidateRelPaths.push(diagRel);
          } else {
            excluded.push({ relativePath: diagRel, reason: "not-allowlisted" });
          }
        }
        continue;
      }

      excluded.push({
        relativePath: relPath,
        reason: DENIED_DIRECTORY_SEGMENTS.has(relPath.toLowerCase())
          ? "denylisted"
          : "not-allowlisted",
      });
      continue;
    }

    if (!entry.isFile()) {
      excluded.push({ relativePath: relPath, reason: "non-regular-file" });
      continue;
    }

    if (/^state\.sqlite(?:-(?:wal|shm|journal))?$/i.test(relPath)) {
      excluded.push({ relativePath: relPath, reason: "database-excluded-by-default" });
      continue;
    }

    if (isBackupPathDenied(relPath)) {
      excluded.push({ relativePath: relPath, reason: "denylisted" });
      continue;
    }

    if (!isBackupPathAllowed(relPath)) {
      excluded.push({ relativePath: relPath, reason: "not-allowlisted" });
      continue;
    }

    candidateRelPaths.push(relPath);
  }

  // Reserve 1 slot for backup-summary.json (+1 if includeDatabaseMetadata).
  const syntheticFileCount = 1 + (includeDatabaseMetadata ? 1 : 0);
  if (candidateRelPaths.length + syntheticFileCount > maxFileCount) {
    throw new SanitizedBackupLimitError(
      "MAX_FILE_COUNT_EXCEEDED",
      `Allowlisted backup entries (${candidateRelPaths.length + syntheticFileCount}) exceed max file count (${maxFileCount}).`,
    );
  }

  const zipEntries: ZipInputEntry[] = [];
  const includedFiles: string[] = [];
  let runningUncompressedBytes = 0;
  let totalRedactions = 0;

  for (const relPath of candidateRelPaths) {
    // Defense-in-depth re-check before opening.
    if (!isBackupPathAllowed(relPath)) {
      excluded.push({ relativePath: relPath, reason: "denylisted" });
      continue;
    }

    const remainingBytes = maxUncompressedBytes - runningUncompressedBytes;
    if (remainingBytes <= 0) {
      throw new SanitizedBackupLimitError(
        "MAX_UNCOMPRESSED_BYTES_EXCEEDED",
        `Backup uncompressed size exceeded ${maxUncompressedBytes} bytes while exporting "${relPath}".`,
      );
    }

    const fullPath = path.join(canonicalRoot, relPath);
    const readResult = await readRegularFileNoFollowBounded(fullPath, remainingBytes);
    if (readResult.kind === "skip") {
      excluded.push({ relativePath: relPath, reason: readResult.reason });
      continue;
    }
    if (readResult.kind === "oversized") {
      throw new SanitizedBackupLimitError(
        "MAX_UNCOMPRESSED_BYTES_EXCEEDED",
        `File "${relPath}" (${readResult.size} bytes) exceeds remaining backup budget (${remainingBytes} bytes).`,
      );
    }

    const sanitized = sanitizeJsonBuffer(readResult.bytes);
    totalRedactions += sanitized.redactions;

    if (runningUncompressedBytes + sanitized.bytes.byteLength > maxUncompressedBytes) {
      throw new SanitizedBackupLimitError(
        "MAX_UNCOMPRESSED_BYTES_EXCEEDED",
        `Sanitized backup size exceeds maximum (${maxUncompressedBytes} bytes).`,
      );
    }

    runningUncompressedBytes += sanitized.bytes.byteLength;
    zipEntries.push({ name: relPath, data: sanitized.bytes });
    includedFiles.push(relPath);
  }

  if (includeDatabaseMetadata) {
    // Metadata-only opt-in: NEVER reads or copies raw SQLite database pages.
    let dbPresent = false;
    let dbSizeBytes: number | null = null;
    let walPresent = false;
    try {
      const dbStat = await fs.lstat(path.join(canonicalRoot, "state.sqlite"));
      if (!dbStat.isSymbolicLink() && dbStat.isFile()) {
        dbPresent = true;
        dbSizeBytes = dbStat.size;
      }
    } catch {
      // Missing state.sqlite is valid.
    }
    try {
      const walStat = await fs.lstat(path.join(canonicalRoot, "state.sqlite-wal"));
      if (!walStat.isSymbolicLink() && walStat.isFile()) {
        walPresent = true;
      }
    } catch {
      // Missing WAL is valid.
    }

    const dbMetaBytes = Buffer.from(
      `${JSON.stringify(
        {
          schemaVersion: BACKUP_MANIFEST_SCHEMA_VERSION,
          present: dbPresent,
          sizeBytes: dbSizeBytes,
          walPresent,
          contentsIncluded: false,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    zipEntries.push({ name: "database-metadata.json", data: dbMetaBytes });
    includedFiles.push("database-metadata.json");
  }

  // Non-secret diagnostics summary of the export (never lists excluded filenames or host paths).
  const sortedIncluded = [...includedFiles, "backup-summary.json"].toSorted((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const summaryPayload = {
    schemaVersion: BACKUP_MANIFEST_SCHEMA_VERSION,
    includedCount: sortedIncluded.length,
    excludedCount: excluded.length,
    redactionCount: totalRedactions,
    databaseMetadataIncluded: includeDatabaseMetadata,
    includedFiles: sortedIncluded,
  };
  const summaryBytes = Buffer.from(`${JSON.stringify(summaryPayload, null, 2)}\n`, "utf8");
  zipEntries.push({ name: "backup-summary.json", data: summaryBytes });

  const built = await buildDeterministicZip(zipEntries, {
    maxUncompressedBytes,
    maxFileCount,
  });

  if (options?.outputPath !== undefined) {
    const outPath = options.outputPath;
    try {
      const existingStat = await fs.lstat(outPath);
      if (existingStat.isSymbolicLink()) {
        throw new Error("Refusing to write backup ZIP to a symbolic link destination.");
      }
      if (!existingStat.isFile()) {
        throw new Error("Refusing to write backup ZIP to a non-regular file destination.");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    const writeFlags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_TRUNC |
      (fsConstants.O_NOFOLLOW ?? 0);
    let outHandle: fs.FileHandle;
    try {
      outHandle = await fs.open(outPath, writeFlags, 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ELOOP") {
        throw new Error("Refusing to write backup ZIP to a symbolic link destination.", {
          cause: error,
        });
      }
      throw error;
    }
    try {
      const handleStat = await outHandle.stat();
      if (!handleStat.isFile()) {
        throw new Error("Refusing to write backup ZIP to a non-regular file destination.");
      }
      await outHandle.writeFile(built.zipBytes);
    } finally {
      await outHandle.close();
    }
  }

  const sha256 = createHash("sha256").update(built.zipBytes).digest("hex");

  return {
    zipBytes: built.zipBytes,
    sha256,
    includedFiles: sortedIncluded,
    excluded,
    redactionCount: totalRedactions,
    totalUncompressedBytes: built.totalUncompressedBytes,
    totalCompressedBytes: built.totalCompressedBytes,
  };
}
