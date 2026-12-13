// FILE: skillsInstallerSchema.ts
// Purpose: Types, constants, and Effect tagged errors for safe skill archive validation and lockfile management.
// Layer: Server skills installer

import { Data } from "effect";

export const SKILL_ARCHIVE_MAX_UNCOMPRESSED_BYTES = 10 * 1024 * 1024; // 10 MiB
export const SKILL_ARCHIVE_MAX_ENTRIES = 200;
export const SKILL_ARCHIVE_MAX_COMPRESSION_RATIO = 100;
export const SKILL_ARCHIVE_RATIO_CHECK_MIN_BYTES = 4 * 1024; // 4 KiB
export const SKILL_ARCHIVE_MAX_PATH_DEPTH = 10;
export const SKILL_ARCHIVE_MAX_PATH_LENGTH = 512;

export const SKILLS_LOCKFILE_VERSION = 1 as const;
export const SKILLS_LOCKFILE_FILENAME = "skills-lock.json";
export const SKILLS_INSTALL_DIR_NAME = "skills";

export type SkillsInstallerErrorCode =
  | "INVALID_ARCHIVE"
  | "ARCHIVE_TOO_LARGE"
  | "TOO_MANY_ENTRIES"
  | "COMPRESSION_RATIO_EXCEEDED"
  | "PATH_DEPTH_EXCEEDED"
  | "SYMLINK_REJECTED"
  | "UNSAFE_PATH"
  | "SECRET_FILE_REJECTED"
  | "NATIVE_BINARY_REJECTED"
  | "INVALID_SKILL_MANIFEST"
  | "INVALID_SKILL_ID"
  | "ALREADY_INSTALLED"
  | "SKILL_NOT_FOUND"
  | "LOCKFILE_CORRUPT"
  | "TAMPER_DETECTED"
  | "IO_ERROR";

export class SkillsInstallerError extends Data.TaggedError("SkillsInstallerError")<{
  readonly code: SkillsInstallerErrorCode;
  readonly message: string;
  readonly entryPath?: string | undefined;
  readonly cause?: unknown;
}> {}

export interface SkillArchiveValidationOptions {
  readonly maxTotalBytes?: number | undefined;
  readonly maxEntries?: number | undefined;
  readonly maxCompressionRatio?: number | undefined;
  readonly ratioCheckMinBytes?: number | undefined;
  readonly maxPathDepth?: number | undefined;
}

export interface SkillManifestMetadata {
  readonly name: string;
  readonly description: string;
  readonly frontmatter: Readonly<Record<string, unknown>>;
}

export interface ValidatedSkillFile {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly size: number;
  readonly sha256: string;
}

export interface ValidatedSkillTree {
  readonly manifest: SkillManifestMetadata;
  readonly files: readonly ValidatedSkillFile[];
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly sha256: string;
}

export interface SkillsLockEntry {
  readonly skillId: string;
  readonly source: string;
  readonly sha256: string;
  readonly enabled: boolean;
  readonly installedAt: string;
  readonly fileCount: number;
  readonly totalBytes: number;
}

export interface SkillsLockfileData {
  readonly version: typeof SKILLS_LOCKFILE_VERSION;
  readonly skills: Readonly<Record<string, SkillsLockEntry>>;
}

export interface InstallSkillFromArchiveInput {
  readonly archiveBytes: Uint8Array;
  readonly source: string;
  readonly skillId?: string | undefined;
  readonly enabled?: boolean | undefined;
  readonly overwrite?: boolean | undefined;
  readonly validationOptions?: SkillArchiveValidationOptions | undefined;
}

export interface InstalledSkillResult {
  readonly entry: SkillsLockEntry;
  readonly installDir: string;
  readonly manifest: SkillManifestMetadata;
}

export type SkillVerificationResult =
  | {
      readonly valid: true;
      readonly skillId: string;
      readonly entry: SkillsLockEntry;
      readonly computedSha256: string;
      readonly fileCount: number;
      readonly totalBytes: number;
    }
  | {
      readonly valid: false;
      readonly skillId: string;
      readonly reason:
        | "NOT_IN_LOCKFILE"
        | "DIRECTORY_MISSING"
        | "VALIDATION_FAILED"
        | "HASH_MISMATCH"
        | "METADATA_MISMATCH";
      readonly code: SkillsInstallerErrorCode;
      readonly message: string;
      readonly expectedSha256?: string | undefined;
      readonly actualSha256?: string | undefined;
    };

export interface UninstallSkillResult {
  readonly skillId: string;
  readonly removed: boolean;
}
