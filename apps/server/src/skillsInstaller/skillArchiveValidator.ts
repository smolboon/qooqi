// FILE: skillArchiveValidator.ts
// Purpose: Pure-TS + node:zlib ZIP archive and directory validator for Qooqi skills.
//          Enforces zip-bomb byte/ratio/entry caps, rejects symlinks, traversal, secrets,
//          native executable binaries, invalid SKILL.md frontmatter, and computes deterministic tree SHA-256.
// Layer: Server skills installer

import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { parse as parseYaml } from "yaml";

import { supportsPosixPermissions } from "../privatePathPermissions.ts";

import {
  SKILL_ARCHIVE_MAX_COMPRESSION_RATIO,
  SKILL_ARCHIVE_MAX_ENTRIES,
  SKILL_ARCHIVE_MAX_PATH_DEPTH,
  SKILL_ARCHIVE_MAX_PATH_LENGTH,
  SKILL_ARCHIVE_MAX_UNCOMPRESSED_BYTES,
  SKILL_ARCHIVE_RATIO_CHECK_MIN_BYTES,
  SkillsInstallerError,
  type SkillArchiveValidationOptions,
  type SkillManifestMetadata,
  type ValidatedSkillFile,
  type ValidatedSkillTree,
} from "./skillsInstallerSchema.ts";

const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_CENTRAL_DIR_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_HEADER_SIGNATURE = 0x04034b50;
const ZIP_EOCD_MIN_BYTES = 22;
const ZIP_MAX_COMMENT_BYTES = 65_535;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;
const ZIP_FLAG_ENCRYPTED = 0x0001;
const POSIX_FILE_TYPE_MASK = 0o170000;
const POSIX_SYMLINK_TYPE = 0o120000;
const POSIX_REGULAR_FILE_TYPE = 0o100000;
const POSIX_DIRECTORY_TYPE = 0o040000;

const UTF8_STRICT_DECODER = new TextDecoder("utf-8", { fatal: true });
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/;

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}
const WINDOWS_RESERVED_NAME_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SKILL_FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const VERSIONED_SO_PATTERN = /\.so(?:\.\d+)+$/i;

const FORBIDDEN_SECRET_BASENAMES = new Set([
  ".env",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".htpasswd",
  ".dockercfg",
  ".git-credentials",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "credentials.json",
]);

const FORBIDDEN_SECRET_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".ppk",
]);

const FORBIDDEN_SECRET_SEGMENTS = new Set([".ssh", ".aws"]);

const FORBIDDEN_BINARY_EXTENSIONS = new Set([
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".com",
  ".msi",
  ".scr",
  ".sys",
  ".node",
  ".o",
  ".a",
  ".lib",
  ".bin",
]);

// ELF, Mach-O 32/64 (BE & LE), and Universal/Fat Mach-O 32/64 (BE & LE).
const NATIVE_BINARY_MAGIC_32 = new Set([
  0x7f454c46, // \x7fELF
  0xfeedface, // Mach-O 32 BE
  0xcefaedfe, // Mach-O 32 LE
  0xfeedfacf, // Mach-O 64 BE
  0xcffaedfe, // Mach-O 64 LE
  0xcafebabe, // Mach-O Fat 32 BE
  0xbebafeca, // Mach-O Fat 32 LE
  0xcafebabf, // Mach-O Fat 64 BE
  0xbfbafeca, // Mach-O Fat 64 LE
]);

interface ResolvedValidationLimits {
  readonly maxTotalBytes: number;
  readonly maxEntries: number;
  readonly maxCompressionRatio: number;
  readonly ratioCheckMinBytes: number;
  readonly maxPathDepth: number;
}

function resolveLimits(options?: SkillArchiveValidationOptions): ResolvedValidationLimits {
  return {
    maxTotalBytes: options?.maxTotalBytes ?? SKILL_ARCHIVE_MAX_UNCOMPRESSED_BYTES,
    maxEntries: options?.maxEntries ?? SKILL_ARCHIVE_MAX_ENTRIES,
    maxCompressionRatio: options?.maxCompressionRatio ?? SKILL_ARCHIVE_MAX_COMPRESSION_RATIO,
    ratioCheckMinBytes: options?.ratioCheckMinBytes ?? SKILL_ARCHIVE_RATIO_CHECK_MIN_BYTES,
    maxPathDepth: options?.maxPathDepth ?? SKILL_ARCHIVE_MAX_PATH_DEPTH,
  };
}

function compareLexicographic(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Computes a deterministic SHA-256 digest over sorted `(normalizedPath, fileSha256)` pairs.
 * Used identically for ZIP archive validation and on-disk tamper verification.
 */
export function computeSkillTreeSha256(
  files: ReadonlyArray<{ readonly path: string; readonly sha256: string }>,
): string {
  const sorted = files.toSorted((left, right) => compareLexicographic(left.path, right.path));
  const hash = createHash("sha256");
  for (const file of sorted) {
    hash.update(file.path, "utf8");
    hash.update("\0");
    hash.update(file.sha256, "ascii");
    hash.update("\n");
  }
  return hash.digest("hex");
}

export function validateSkillId(skillId: string): string {
  const trimmed = skillId.trim();
  if (!SKILL_NAME_PATTERN.test(trimmed) || trimmed === "." || trimmed === "..") {
    throw new SkillsInstallerError({
      code: "INVALID_SKILL_ID",
      message: `Invalid skill identifier: ${JSON.stringify(skillId)}`,
    });
  }
  return trimmed;
}

/** Validates and normalizes an archive or directory-relative path before any extraction or stripping. */
export function validateAndNormalizeRelativePath(
  rawPath: string,
  limits: ResolvedValidationLimits,
  options: { readonly allowDirectoryTrailingSlash?: boolean } = {},
): { readonly normalizedPath: string; readonly isDirectory: boolean; readonly segments: string[] } {
  if (rawPath.length === 0 || rawPath.length > SKILL_ARCHIVE_MAX_PATH_LENGTH) {
    throw new SkillsInstallerError({
      code: "UNSAFE_PATH",
      message: "Skill entry path is empty or exceeds maximum length.",
      entryPath: rawPath.slice(0, 128),
    });
  }
  if (hasControlCharacter(rawPath)) {
    throw new SkillsInstallerError({
      code: "UNSAFE_PATH",
      message: "Skill entry path contains null byte or control character.",
      entryPath: rawPath,
    });
  }
  if (rawPath.startsWith("/") || rawPath.startsWith("\\")) {
    throw new SkillsInstallerError({
      code: "UNSAFE_PATH",
      message: `Absolute or UNC path rejected: ${rawPath}`,
      entryPath: rawPath,
    });
  }
  if (WINDOWS_DRIVE_PREFIX_PATTERN.test(rawPath) || rawPath.includes(":")) {
    throw new SkillsInstallerError({
      code: "UNSAFE_PATH",
      message: `Windows drive or colon path rejected: ${rawPath}`,
      entryPath: rawPath,
    });
  }

  const isDirectory =
    Boolean(options.allowDirectoryTrailingSlash) &&
    (rawPath.endsWith("/") || rawPath.endsWith("\\"));
  const withoutTrailingSlash = isDirectory ? rawPath.replace(/[/\\]+$/, "") : rawPath;
  if (withoutTrailingSlash.length === 0) {
    throw new SkillsInstallerError({
      code: "UNSAFE_PATH",
      message: "Skill entry path resolves to empty root.",
      entryPath: rawPath,
    });
  }

  const segments = withoutTrailingSlash.split(/[/\\]/);
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new SkillsInstallerError({
        code: "UNSAFE_PATH",
        message: `Path traversal or empty segment rejected: ${rawPath}`,
        entryPath: rawPath,
      });
    }
    if (WINDOWS_RESERVED_NAME_PATTERN.test(segment)) {
      throw new SkillsInstallerError({
        code: "UNSAFE_PATH",
        message: `Windows reserved filename rejected: ${rawPath}`,
        entryPath: rawPath,
      });
    }
  }

  if (segments.length > limits.maxPathDepth) {
    throw new SkillsInstallerError({
      code: "PATH_DEPTH_EXCEEDED",
      message: `Skill entry path exceeds maximum depth (${limits.maxPathDepth}): ${rawPath}`,
      entryPath: rawPath,
    });
  }

  return {
    normalizedPath: segments.join("/"),
    isDirectory,
    segments,
  };
}

export function isSecretOrCredentialPath(normalizedPath: string): boolean {
  const segments = normalizedPath.split("/");
  const baseName = (segments[segments.length - 1] ?? "").toLowerCase();
  if (
    FORBIDDEN_SECRET_BASENAMES.has(baseName) ||
    baseName.startsWith(".env.") ||
    baseName.startsWith("id_rsa.") ||
    baseName.startsWith("id_ed25519.")
  ) {
    return true;
  }
  const dotIndex = baseName.lastIndexOf(".");
  if (dotIndex > 0) {
    const ext = baseName.slice(dotIndex);
    if (FORBIDDEN_SECRET_EXTENSIONS.has(ext)) {
      return true;
    }
  }
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (FORBIDDEN_SECRET_SEGMENTS.has((segments[i] ?? "").toLowerCase())) {
      return true;
    }
  }
  return false;
}

export function hasForbiddenBinaryExtension(normalizedPath: string): boolean {
  const baseName = normalizedPath.slice(normalizedPath.lastIndexOf("/") + 1).toLowerCase();
  if (VERSIONED_SO_PATTERN.test(baseName)) {
    return true;
  }
  const dotIndex = baseName.lastIndexOf(".");
  if (dotIndex <= 0) return false;
  return FORBIDDEN_BINARY_EXTENSIONS.has(baseName.slice(dotIndex));
}

export function hasNativeExecutableMagic(bytes: Uint8Array): boolean {
  if (bytes.length >= 4) {
    const magic32 = ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
    if (NATIVE_BINARY_MAGIC_32.has(magic32)) {
      return true;
    }
  }
  // Windows PE / MZ header: "MZ" (0x4D 0x5A)
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
    // Classic DOS stub header (`MZ\x90\x00`)
    if (bytes.length >= 4 && bytes[2] === 0x90 && bytes[3] === 0x00) {
      return true;
    }
    // Full PE signature (`PE\0\0`) at e_lfanew offset (0x3C)
    if (bytes.length >= 64) {
      const peOffset =
        (bytes[0x3c]! | (bytes[0x3d]! << 8) | (bytes[0x3e]! << 16) | (bytes[0x3f]! << 24)) >>> 0;
      if (
        peOffset + 4 <= bytes.length &&
        bytes[peOffset] === 0x50 &&
        bytes[peOffset + 1] === 0x45 &&
        bytes[peOffset + 2] === 0x00 &&
        bytes[peOffset + 3] === 0x00
      ) {
        return true;
      }
    }
    // Short synthetic binary MZ payload containing NUL bytes in its header.
    const probeLen = Math.min(bytes.length, 64);
    for (let i = 2; i < probeLen; i += 1) {
      if (bytes[i] === 0x00) {
        return true;
      }
    }
  }
  return false;
}

export function validateSkillManifestBytes(bytes: Uint8Array): SkillManifestMetadata {
  let content: string;
  try {
    content = UTF8_STRICT_DECODER.decode(bytes);
  } catch (cause) {
    throw new SkillsInstallerError({
      code: "INVALID_SKILL_MANIFEST",
      message: "SKILL.md is not valid UTF-8.",
      entryPath: "SKILL.md",
      cause,
    });
  }

  const match = SKILL_FRONTMATTER_PATTERN.exec(content);
  if (!match || !match[1]) {
    throw new SkillsInstallerError({
      code: "INVALID_SKILL_MANIFEST",
      message: "SKILL.md is missing valid YAML frontmatter delimited by ---.",
      entryPath: "SKILL.md",
    });
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(match[1], { uniqueKeys: true, logLevel: "error" });
  } catch (cause) {
    throw new SkillsInstallerError({
      code: "INVALID_SKILL_MANIFEST",
      message: "SKILL.md frontmatter is not valid YAML.",
      entryPath: "SKILL.md",
      cause,
    });
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new SkillsInstallerError({
      code: "INVALID_SKILL_MANIFEST",
      message: "SKILL.md frontmatter must be a YAML mapping.",
      entryPath: "SKILL.md",
    });
  }

  const record = parsed as Record<string, unknown>;
  const rawName = record.name;
  if (typeof rawName !== "string" || !SKILL_NAME_PATTERN.test(rawName.trim())) {
    throw new SkillsInstallerError({
      code: "INVALID_SKILL_MANIFEST",
      message: "SKILL.md frontmatter must specify a valid non-empty `name`.",
      entryPath: "SKILL.md",
    });
  }
  const name = rawName.trim();

  const rawDescription = record.description;
  if (
    typeof rawDescription !== "string" ||
    rawDescription.trim().length === 0 ||
    rawDescription.trim().length > 2048 ||
    rawDescription.includes("\0")
  ) {
    throw new SkillsInstallerError({
      code: "INVALID_SKILL_MANIFEST",
      message: "SKILL.md frontmatter must specify a valid non-empty `description`.",
      entryPath: "SKILL.md",
    });
  }

  return {
    name,
    description: rawDescription.trim(),
    frontmatter: record,
  };
}

function findZipEndOfCentralDirectory(buffer: Buffer): number {
  if (buffer.length < ZIP_EOCD_MIN_BYTES) {
    throw new SkillsInstallerError({
      code: "INVALID_ARCHIVE",
      message: "Archive is too small to be a valid ZIP file.",
    });
  }
  const minOffset = Math.max(0, buffer.length - ZIP_EOCD_MIN_BYTES - ZIP_MAX_COMMENT_BYTES);
  for (let pos = buffer.length - ZIP_EOCD_MIN_BYTES; pos >= minOffset; pos -= 1) {
    if (buffer.readUInt32LE(pos) !== ZIP_EOCD_SIGNATURE) continue;
    const commentLength = buffer.readUInt16LE(pos + 20);
    if (pos + ZIP_EOCD_MIN_BYTES + commentLength === buffer.length) {
      return pos;
    }
  }
  throw new SkillsInstallerError({
    code: "INVALID_ARCHIVE",
    message: "ZIP end-of-central-directory record not found.",
  });
}

async function inflateRawBounded(input: {
  readonly compressed: Uint8Array;
  readonly entryPath: string;
  readonly remainingArchiveBytes: number;
  readonly limits: ResolvedValidationLimits;
}): Promise<Buffer> {
  const compressedSize = input.compressed.length;
  const hardCeiling = Math.max(0, input.remainingArchiveBytes);

  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let inflatedBytes = 0;
    let settled = false;

    const fail = (error: SkillsInstallerError) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      inflater.destroy();
      reject(error);
    };

    const inflater = zlib.createInflateRaw({
      chunkSize: 16 * 1024,
      maxOutputLength: hardCeiling + 1,
    });

    inflater.on("data", (chunk: Buffer) => {
      if (settled) return;
      inflatedBytes += chunk.length;
      if (inflatedBytes > hardCeiling) {
        fail(
          new SkillsInstallerError({
            code: "ARCHIVE_TOO_LARGE",
            message: `Actual inflated size exceeds ${input.limits.maxTotalBytes} byte archive limit.`,
            entryPath: input.entryPath,
          }),
        );
        return;
      }
      if (
        inflatedBytes >= input.limits.ratioCheckMinBytes &&
        (compressedSize === 0 || inflatedBytes / compressedSize > input.limits.maxCompressionRatio)
      ) {
        fail(
          new SkillsInstallerError({
            code: "COMPRESSION_RATIO_EXCEEDED",
            message: `Actual compression ratio exceeds ${input.limits.maxCompressionRatio}:1 limit.`,
            entryPath: input.entryPath,
          }),
        );
        return;
      }
      chunks.push(chunk);
    });

    inflater.on("error", (cause: NodeJS.ErrnoException) => {
      if (settled) return;
      if (cause.code === "ERR_BUFFER_TOO_LARGE") {
        fail(
          new SkillsInstallerError({
            code: "ARCHIVE_TOO_LARGE",
            message: `Actual inflated size exceeds ${input.limits.maxTotalBytes} byte archive limit.`,
            entryPath: input.entryPath,
            cause,
          }),
        );
        return;
      }
      fail(
        new SkillsInstallerError({
          code: "INVALID_ARCHIVE",
          message: `Failed to inflate ZIP entry ${input.entryPath}.`,
          entryPath: input.entryPath,
          cause,
        }),
      );
    });

    inflater.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, inflatedBytes));
    });

    inflater.on("close", () => {
      if (settled) return;
      fail(
        new SkillsInstallerError({
          code: "INVALID_ARCHIVE",
          message: `ZIP entry stream closed unexpectedly for ${input.entryPath}.`,
          entryPath: input.entryPath,
        }),
      );
    });

    inflater.end(input.compressed);
  });
}

function finalizeValidatedEntries(
  rawFiles: ReadonlyArray<{ readonly normalizedPath: string; readonly bytes: Uint8Array }>,
  allRawPaths: ReadonlyArray<string>,
  allowSingleWrapperStrip: boolean,
): ValidatedSkillTree {
  let stripPrefix = "";
  if (allowSingleWrapperStrip) {
    const hasRootManifest = rawFiles.some((file) => file.normalizedPath === "SKILL.md");
    if (!hasRootManifest && rawFiles.length > 0) {
      const firstRoot = allRawPaths[0]?.split("/")[0] ?? "";
      const allShareRoot =
        firstRoot.length > 0 &&
        allRawPaths.every(
          (candidate) => candidate === firstRoot || candidate.startsWith(`${firstRoot}/`),
        );
      const hasWrappedManifest =
        allShareRoot && rawFiles.some((file) => file.normalizedPath === `${firstRoot}/SKILL.md`);
      if (hasWrappedManifest) {
        stripPrefix = `${firstRoot}/`;
      }
    }
  }

  const seenExact = new Set<string>();
  const seenFolded = new Set<string>();
  const dirPrefixesFolded = new Set<string>();
  const validatedFiles: ValidatedSkillFile[] = [];
  let manifestFile: ValidatedSkillFile | undefined;
  let totalBytes = 0;

  for (const rawFile of rawFiles) {
    const normalizedPath =
      stripPrefix.length > 0 && rawFile.normalizedPath.startsWith(stripPrefix)
        ? rawFile.normalizedPath.slice(stripPrefix.length)
        : rawFile.normalizedPath;
    if (normalizedPath.length === 0) {
      throw new SkillsInstallerError({
        code: "UNSAFE_PATH",
        message: "Skill file resolved to an empty path.",
      });
    }
    const folded = normalizedPath.toLowerCase();
    if (seenExact.has(normalizedPath) || seenFolded.has(folded) || dirPrefixesFolded.has(folded)) {
      throw new SkillsInstallerError({
        code: "UNSAFE_PATH",
        message: `Duplicate or case-colliding skill entry rejected: ${normalizedPath}`,
        entryPath: normalizedPath,
      });
    }
    let slashIndex = folded.indexOf("/");
    while (slashIndex !== -1) {
      const parentPrefix = folded.slice(0, slashIndex);
      if (seenFolded.has(parentPrefix)) {
        throw new SkillsInstallerError({
          code: "UNSAFE_PATH",
          message: `File and directory path collision rejected: ${normalizedPath}`,
          entryPath: normalizedPath,
        });
      }
      dirPrefixesFolded.add(parentPrefix);
      slashIndex = folded.indexOf("/", slashIndex + 1);
    }
    seenExact.add(normalizedPath);
    seenFolded.add(folded);

    if (isSecretOrCredentialPath(normalizedPath)) {
      throw new SkillsInstallerError({
        code: "SECRET_FILE_REJECTED",
        message: `Secret or credential file rejected: ${normalizedPath}`,
        entryPath: normalizedPath,
      });
    }
    if (hasForbiddenBinaryExtension(normalizedPath) || hasNativeExecutableMagic(rawFile.bytes)) {
      throw new SkillsInstallerError({
        code: "NATIVE_BINARY_REJECTED",
        message: `Native executable binary rejected: ${normalizedPath}`,
        entryPath: normalizedPath,
      });
    }

    const fileEntry: ValidatedSkillFile = {
      path: normalizedPath,
      bytes: rawFile.bytes,
      size: rawFile.bytes.length,
      sha256: sha256Hex(rawFile.bytes),
    };
    validatedFiles.push(fileEntry);
    totalBytes += fileEntry.size;
    if (normalizedPath === "SKILL.md") {
      manifestFile = fileEntry;
    }
  }

  if (!manifestFile) {
    throw new SkillsInstallerError({
      code: "INVALID_SKILL_MANIFEST",
      message: "Skill archive is missing required SKILL.md manifest.",
      entryPath: "SKILL.md",
    });
  }

  const manifest = validateSkillManifestBytes(manifestFile.bytes);
  validatedFiles.sort((left, right) => compareLexicographic(left.path, right.path));
  const treeSha256 = computeSkillTreeSha256(validatedFiles);

  return {
    manifest,
    files: validatedFiles,
    fileCount: validatedFiles.length,
    totalBytes,
    sha256: treeSha256,
  };
}

/**
 * Validates an incoming skill ZIP archive in pure TypeScript + node:zlib without
 * spawning external binaries or extracting untrusted entries to disk.
 */
export async function validateSkillZipArchive(
  archiveBytes: Uint8Array,
  options?: SkillArchiveValidationOptions,
): Promise<ValidatedSkillTree> {
  const limits = resolveLimits(options);
  const maxArchiveInputBytes =
    Math.max(SKILL_ARCHIVE_MAX_UNCOMPRESSED_BYTES, limits.maxTotalBytes) * 2 + 1024 * 1024;
  if (archiveBytes.byteLength > maxArchiveInputBytes) {
    throw new SkillsInstallerError({
      code: "ARCHIVE_TOO_LARGE",
      message: `ZIP archive input size (${archiveBytes.byteLength} bytes) exceeds maximum allowed envelope.`,
    });
  }
  const buffer = Buffer.isBuffer(archiveBytes)
    ? archiveBytes
    : Buffer.from(archiveBytes.buffer, archiveBytes.byteOffset, archiveBytes.byteLength);

  const eocdPos = findZipEndOfCentralDirectory(buffer);
  const diskNumber = buffer.readUInt16LE(eocdPos + 4);
  const cdStartDisk = buffer.readUInt16LE(eocdPos + 6);
  const diskEntries = buffer.readUInt16LE(eocdPos + 8);
  const totalEntries = buffer.readUInt16LE(eocdPos + 10);
  const cdSize = buffer.readUInt32LE(eocdPos + 12);
  const cdOffset = buffer.readUInt32LE(eocdPos + 16);

  if (diskNumber !== 0 || cdStartDisk !== 0 || diskEntries !== totalEntries) {
    throw new SkillsInstallerError({
      code: "INVALID_ARCHIVE",
      message: "Multi-disk ZIP archives are not supported.",
    });
  }
  if (totalEntries === 0xffff) {
    throw new SkillsInstallerError({
      code: "TOO_MANY_ENTRIES",
      message: `ZIP archive entry count exceeds maximum of ${limits.maxEntries}.`,
    });
  }
  if (cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new SkillsInstallerError({
      code: "ARCHIVE_TOO_LARGE",
      message: "ZIP64 archives exceeding size limits are rejected.",
    });
  }
  if (totalEntries === 0) {
    throw new SkillsInstallerError({
      code: "INVALID_ARCHIVE",
      message: "ZIP archive contains no entries.",
    });
  }
  if (totalEntries > limits.maxEntries) {
    throw new SkillsInstallerError({
      code: "TOO_MANY_ENTRIES",
      message: `ZIP archive contains ${totalEntries} entries (max ${limits.maxEntries}).`,
    });
  }
  const cdEnd = cdOffset + cdSize;
  if (cdOffset > eocdPos || cdEnd > eocdPos) {
    throw new SkillsInstallerError({
      code: "INVALID_ARCHIVE",
      message: "ZIP central directory bounds are invalid.",
    });
  }

  let cursor = cdOffset;
  let declaredTotalBytes = 0;
  let actualTotalBytes = 0;
  const rawFiles: Array<{ readonly normalizedPath: string; readonly bytes: Uint8Array }> = [];
  const allRawPaths: string[] = [];

  for (let entryIndex = 0; entryIndex < totalEntries; entryIndex += 1) {
    if (cursor + 46 > cdEnd || buffer.readUInt32LE(cursor) !== ZIP_CENTRAL_DIR_SIGNATURE) {
      throw new SkillsInstallerError({
        code: "INVALID_ARCHIVE",
        message: "Malformed ZIP central directory header.",
      });
    }

    const flags = buffer.readUInt16LE(cursor + 8);
    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const expectedCrc32 = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const fileNameLength = buffer.readUInt16LE(cursor + 28);
    const extraFieldLength = buffer.readUInt16LE(cursor + 30);
    const fileCommentLength = buffer.readUInt16LE(cursor + 32);
    const externalAttrs = buffer.readUInt32LE(cursor + 38);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    const nextCursor = cursor + 46 + fileNameLength + extraFieldLength + fileCommentLength;
    if (nextCursor > cdEnd) {
      throw new SkillsInstallerError({
        code: "INVALID_ARCHIVE",
        message: "ZIP central directory entry exceeds central directory bounds.",
      });
    }

    const nameBytes = buffer.subarray(cursor + 46, cursor + 46 + fileNameLength);
    cursor = nextCursor;

    let rawName: string;
    try {
      rawName = UTF8_STRICT_DECODER.decode(nameBytes);
    } catch (cause) {
      throw new SkillsInstallerError({
        code: "UNSAFE_PATH",
        message: "ZIP entry name is not valid UTF-8.",
        cause,
      });
    }

    if ((flags & ZIP_FLAG_ENCRYPTED) !== 0) {
      throw new SkillsInstallerError({
        code: "INVALID_ARCHIVE",
        message: `Encrypted ZIP entry rejected: ${rawName}`,
        entryPath: rawName,
      });
    }
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new SkillsInstallerError({
        code: "ARCHIVE_TOO_LARGE",
        message: `ZIP64 entry rejected: ${rawName}`,
        entryPath: rawName,
      });
    }
    if (compressionMethod !== ZIP_METHOD_STORE && compressionMethod !== ZIP_METHOD_DEFLATE) {
      throw new SkillsInstallerError({
        code: "INVALID_ARCHIVE",
        message: `Unsupported ZIP compression method (${compressionMethod}): ${rawName}`,
        entryPath: rawName,
      });
    }

    const posixFileType = (externalAttrs >>> 16) & POSIX_FILE_TYPE_MASK;
    if (posixFileType === POSIX_SYMLINK_TYPE) {
      throw new SkillsInstallerError({
        code: "SYMLINK_REJECTED",
        message: `Symlink entry rejected in ZIP archive: ${rawName}`,
        entryPath: rawName,
      });
    }
    if (
      posixFileType !== 0 &&
      posixFileType !== POSIX_REGULAR_FILE_TYPE &&
      posixFileType !== POSIX_DIRECTORY_TYPE
    ) {
      throw new SkillsInstallerError({
        code: "UNSAFE_PATH",
        message: `Non-regular POSIX file entry rejected in ZIP archive: ${rawName}`,
        entryPath: rawName,
      });
    }

    const parsedPath = validateAndNormalizeRelativePath(rawName, limits, {
      allowDirectoryTrailingSlash: true,
    });
    allRawPaths.push(parsedPath.normalizedPath);

    const isDirectory = parsedPath.isDirectory || posixFileType === POSIX_DIRECTORY_TYPE;
    if (isDirectory) {
      if (
        uncompressedSize > 0 ||
        (compressionMethod === ZIP_METHOD_STORE && compressedSize > 0) ||
        (compressionMethod === ZIP_METHOD_DEFLATE && compressedSize > 2)
      ) {
        throw new SkillsInstallerError({
          code: "INVALID_ARCHIVE",
          message: `Directory entry unexpectedly carries payload bytes: ${rawName}`,
          entryPath: rawName,
        });
      }
      continue;
    }

    // Check declared sizes and declared compression ratio BEFORE inflating.
    declaredTotalBytes += uncompressedSize;
    if (uncompressedSize > limits.maxTotalBytes || declaredTotalBytes > limits.maxTotalBytes) {
      throw new SkillsInstallerError({
        code: "ARCHIVE_TOO_LARGE",
        message: `Declared archive size exceeds ${limits.maxTotalBytes} byte limit.`,
        entryPath: parsedPath.normalizedPath,
      });
    }
    if (compressionMethod === ZIP_METHOD_STORE && compressedSize !== uncompressedSize) {
      throw new SkillsInstallerError({
        code: "INVALID_ARCHIVE",
        message: `Stored ZIP entry size mismatch: ${parsedPath.normalizedPath}`,
        entryPath: parsedPath.normalizedPath,
      });
    }
    if (compressedSize > limits.maxTotalBytes + 64 * 1024) {
      throw new SkillsInstallerError({
        code: "ARCHIVE_TOO_LARGE",
        message: `Compressed entry payload exceeds ${limits.maxTotalBytes} byte archive limit.`,
        entryPath: parsedPath.normalizedPath,
      });
    }
    if (
      compressionMethod === ZIP_METHOD_DEFLATE &&
      uncompressedSize >= limits.ratioCheckMinBytes &&
      (compressedSize === 0 || uncompressedSize / compressedSize > limits.maxCompressionRatio)
    ) {
      throw new SkillsInstallerError({
        code: "COMPRESSION_RATIO_EXCEEDED",
        message: `Declared compression ratio exceeds ${limits.maxCompressionRatio}:1 limit.`,
        entryPath: parsedPath.normalizedPath,
      });
    }

    // Cross-check Local File Header against Central Directory (blocks parser differentials).
    if (
      localHeaderOffset + 30 > cdOffset ||
      buffer.readUInt32LE(localHeaderOffset) !== ZIP_LOCAL_HEADER_SIGNATURE
    ) {
      throw new SkillsInstallerError({
        code: "INVALID_ARCHIVE",
        message: `Malformed local ZIP header for ${parsedPath.normalizedPath}.`,
        entryPath: parsedPath.normalizedPath,
      });
    }
    const localFlags = buffer.readUInt16LE(localHeaderOffset + 6);
    const localMethod = buffer.readUInt16LE(localHeaderOffset + 8);
    const localNameLength = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localHeaderOffset + 28);
    if ((localFlags & ZIP_FLAG_ENCRYPTED) !== 0 || localMethod !== compressionMethod) {
      throw new SkillsInstallerError({
        code: "INVALID_ARCHIVE",
        message: `Local/central header mismatch for ${parsedPath.normalizedPath}.`,
        entryPath: parsedPath.normalizedPath,
      });
    }
    const localNameStart = localHeaderOffset + 30;
    const dataStart = localNameStart + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataStart > cdOffset || dataEnd > cdOffset) {
      throw new SkillsInstallerError({
        code: "INVALID_ARCHIVE",
        message: `ZIP entry payload exceeds archive bounds: ${parsedPath.normalizedPath}`,
        entryPath: parsedPath.normalizedPath,
      });
    }
    const localNameBytes = buffer.subarray(localNameStart, localNameStart + localNameLength);
    if (Buffer.compare(localNameBytes, nameBytes) !== 0) {
      throw new SkillsInstallerError({
        code: "INVALID_ARCHIVE",
        message: `Local/central filename mismatch for ${parsedPath.normalizedPath}.`,
        entryPath: parsedPath.normalizedPath,
      });
    }

    const compressedSlice = buffer.subarray(dataStart, dataEnd);
    const remainingBudget = limits.maxTotalBytes - actualTotalBytes;
    let inflated: Buffer;
    if (compressionMethod === ZIP_METHOD_STORE) {
      if (compressedSlice.length > remainingBudget) {
        throw new SkillsInstallerError({
          code: "ARCHIVE_TOO_LARGE",
          message: `Archive exceeds ${limits.maxTotalBytes} byte limit.`,
          entryPath: parsedPath.normalizedPath,
        });
      }
      inflated = Buffer.from(compressedSlice);
    } else {
      inflated = await inflateRawBounded({
        compressed: compressedSlice,
        entryPath: parsedPath.normalizedPath,
        remainingArchiveBytes: remainingBudget,
        limits,
      });
    }

    actualTotalBytes += inflated.length;
    if (actualTotalBytes > limits.maxTotalBytes) {
      throw new SkillsInstallerError({
        code: "ARCHIVE_TOO_LARGE",
        message: `Actual inflated size exceeds ${limits.maxTotalBytes} byte limit.`,
        entryPath: parsedPath.normalizedPath,
      });
    }
    if (inflated.length !== uncompressedSize) {
      throw new SkillsInstallerError({
        code: "INVALID_ARCHIVE",
        message: `Inflated byte count (${inflated.length}) does not match ZIP header (${uncompressedSize}) for ${parsedPath.normalizedPath}.`,
        entryPath: parsedPath.normalizedPath,
      });
    }
    const actualCrc32 = zlib.crc32(inflated) >>> 0;
    if (actualCrc32 !== expectedCrc32 >>> 0) {
      throw new SkillsInstallerError({
        code: "INVALID_ARCHIVE",
        message: `CRC-32 mismatch for ${parsedPath.normalizedPath}.`,
        entryPath: parsedPath.normalizedPath,
      });
    }

    rawFiles.push({
      normalizedPath: parsedPath.normalizedPath,
      bytes: new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength),
    });
  }

  return finalizeValidatedEntries(rawFiles, allRawPaths, true);
}

async function readRegularFileWithinBudget(
  filePath: string,
  entryPath: string,
  remainingBudget: number,
  maxTotalBytes: number,
): Promise<Buffer> {
  const noFollowFlag = supportsPosixPermissions() ? fsConstants.O_NOFOLLOW : 0;
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, fsConstants.O_RDONLY | noFollowFlag);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ELOOP") {
      throw new SkillsInstallerError({
        code: "SYMLINK_REJECTED",
        message: `Symlink rejected in skill directory: ${entryPath}`,
        entryPath,
        cause,
      });
    }
    throw cause;
  }

  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      throw new SkillsInstallerError({
        code: "UNSAFE_PATH",
        message: `Non-regular file rejected in skill directory: ${entryPath}`,
        entryPath,
      });
    }
    if (fdStat.size > remainingBudget) {
      throw new SkillsInstallerError({
        code: "ARCHIVE_TOO_LARGE",
        message: `Skill directory exceeds ${maxTotalBytes} byte limit.`,
        entryPath,
      });
    }

    const chunks: Buffer[] = [];
    const scratchSize = Math.min(64 * 1024, Math.max(1, remainingBudget + 1));
    let totalRead = 0;
    while (true) {
      const chunk = Buffer.allocUnsafe(scratchSize);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
      if (totalRead > remainingBudget) {
        throw new SkillsInstallerError({
          code: "ARCHIVE_TOO_LARGE",
          message: `Skill directory exceeds ${maxTotalBytes} byte limit.`,
          entryPath,
        });
      }
      chunks.push(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalRead);
  } finally {
    await handle.close();
  }
}

/**
 * Validates an installed or staged skill directory on disk using async fs (`lstat` + `O_NOFOLLOW`),
 * enforcing identical limits, symlink/secret/binary rejections, manifest validation,
 * and deterministic tree SHA-256 computation.
 */
export async function validateSkillDirectory(
  directoryPath: string,
  options?: SkillArchiveValidationOptions,
): Promise<ValidatedSkillTree> {
  const limits = resolveLimits(options);
  const resolvedRoot = path.resolve(directoryPath);
  const rootStat = await fs.lstat(resolvedRoot).catch((cause) => {
    throw new SkillsInstallerError({
      code: "IO_ERROR",
      message: `Unable to inspect skill directory: ${resolvedRoot}`,
      cause,
    });
  });
  if (rootStat.isSymbolicLink()) {
    throw new SkillsInstallerError({
      code: "SYMLINK_REJECTED",
      message: `Skill directory root cannot be a symlink: ${resolvedRoot}`,
    });
  }
  if (!rootStat.isDirectory()) {
    throw new SkillsInstallerError({
      code: "UNSAFE_PATH",
      message: `Skill path is not a directory: ${resolvedRoot}`,
    });
  }

  let entryCount = 0;
  let totalBytes = 0;
  const rawFiles: Array<{ readonly normalizedPath: string; readonly bytes: Uint8Array }> = [];
  const allRawPaths: string[] = [];

  const walk = async (currentDir: string, relativePrefix: string): Promise<void> => {
    const names = (await fs.readdir(currentDir)).toSorted(compareLexicographic);
    for (const name of names) {
      entryCount += 1;
      if (entryCount > limits.maxEntries) {
        throw new SkillsInstallerError({
          code: "TOO_MANY_ENTRIES",
          message: `Skill directory exceeds maximum of ${limits.maxEntries} entries.`,
        });
      }
      const relativePath = relativePrefix.length > 0 ? `${relativePrefix}/${name}` : name;
      const parsedPath = validateAndNormalizeRelativePath(relativePath, limits);
      const absoluteEntryPath = path.join(currentDir, name);
      const stat = await fs.lstat(absoluteEntryPath);

      if (stat.isSymbolicLink()) {
        throw new SkillsInstallerError({
          code: "SYMLINK_REJECTED",
          message: `Symlink rejected in skill directory: ${parsedPath.normalizedPath}`,
          entryPath: parsedPath.normalizedPath,
        });
      }

      allRawPaths.push(parsedPath.normalizedPath);

      if (stat.isDirectory()) {
        await walk(absoluteEntryPath, parsedPath.normalizedPath);
        continue;
      }
      if (!stat.isFile()) {
        throw new SkillsInstallerError({
          code: "UNSAFE_PATH",
          message: `Non-regular file rejected in skill directory: ${parsedPath.normalizedPath}`,
          entryPath: parsedPath.normalizedPath,
        });
      }

      const remainingBudget = limits.maxTotalBytes - totalBytes;
      if (stat.size > remainingBudget) {
        throw new SkillsInstallerError({
          code: "ARCHIVE_TOO_LARGE",
          message: `Skill directory exceeds ${limits.maxTotalBytes} byte limit.`,
          entryPath: parsedPath.normalizedPath,
        });
      }

      const fileBuffer = await readRegularFileWithinBudget(
        absoluteEntryPath,
        parsedPath.normalizedPath,
        remainingBudget,
        limits.maxTotalBytes,
      );
      totalBytes += fileBuffer.length;

      rawFiles.push({
        normalizedPath: parsedPath.normalizedPath,
        bytes: new Uint8Array(fileBuffer.buffer, fileBuffer.byteOffset, fileBuffer.byteLength),
      });
    }
  };

  await walk(resolvedRoot, "");
  return finalizeValidatedEntries(rawFiles, allRawPaths, false);
}
