// FILE: skillsLockfile.ts
// Purpose: Manages `<qooqiHome>/skills-lock.json` atomically with `0600` permissions via `atomicWrite.ts`.
// Layer: Server skills installer

import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Effect } from "effect";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import { PRIVATE_FILE_MODE, supportsPosixPermissions } from "../privatePathPermissions.ts";
import { validateSkillId } from "./skillArchiveValidator.ts";
import {
  SKILLS_LOCKFILE_FILENAME,
  SKILLS_LOCKFILE_VERSION,
  SkillsInstallerError,
  type SkillsLockEntry,
  type SkillsLockfileData,
} from "./skillsInstallerSchema.ts";

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
export const SKILLS_LOCKFILE_MAX_BYTES = 2 * 1024 * 1024;

export function resolveSkillsLockfilePath(qooqiHome: string): string {
  return path.join(path.resolve(qooqiHome), SKILLS_LOCKFILE_FILENAME);
}

export function createEmptySkillsLockfile(): SkillsLockfileData {
  return {
    version: SKILLS_LOCKFILE_VERSION,
    skills: {},
  };
}

function parseLockEntry(expectedSkillId: string, value: unknown): SkillsLockEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SkillsInstallerError({
      code: "LOCKFILE_CORRUPT",
      message: `Invalid lockfile entry for skill ${expectedSkillId}.`,
    });
  }
  const record = value as Record<string, unknown>;
  const skillId = typeof record.skillId === "string" ? validateSkillId(record.skillId) : undefined;
  if (!skillId || skillId !== expectedSkillId) {
    throw new SkillsInstallerError({
      code: "LOCKFILE_CORRUPT",
      message: `Mismatched skillId in lockfile for ${expectedSkillId}.`,
    });
  }
  if (typeof record.source !== "string" || record.source.trim().length === 0) {
    throw new SkillsInstallerError({
      code: "LOCKFILE_CORRUPT",
      message: `Invalid source in lockfile for ${expectedSkillId}.`,
    });
  }
  if (typeof record.sha256 !== "string" || !SHA256_HEX_PATTERN.test(record.sha256)) {
    throw new SkillsInstallerError({
      code: "LOCKFILE_CORRUPT",
      message: `Invalid sha256 in lockfile for ${expectedSkillId}.`,
    });
  }
  if (typeof record.enabled !== "boolean") {
    throw new SkillsInstallerError({
      code: "LOCKFILE_CORRUPT",
      message: `Invalid enabled flag in lockfile for ${expectedSkillId}.`,
    });
  }
  if (typeof record.installedAt !== "string" || record.installedAt.trim().length === 0) {
    throw new SkillsInstallerError({
      code: "LOCKFILE_CORRUPT",
      message: `Invalid installedAt timestamp in lockfile for ${expectedSkillId}.`,
    });
  }
  if (
    typeof record.fileCount !== "number" ||
    !Number.isInteger(record.fileCount) ||
    record.fileCount < 1
  ) {
    throw new SkillsInstallerError({
      code: "LOCKFILE_CORRUPT",
      message: `Invalid fileCount in lockfile for ${expectedSkillId}.`,
    });
  }
  if (
    typeof record.totalBytes !== "number" ||
    !Number.isInteger(record.totalBytes) ||
    record.totalBytes < 0
  ) {
    throw new SkillsInstallerError({
      code: "LOCKFILE_CORRUPT",
      message: `Invalid totalBytes in lockfile for ${expectedSkillId}.`,
    });
  }
  return {
    skillId,
    source: record.source,
    sha256: record.sha256,
    enabled: record.enabled,
    installedAt: record.installedAt,
    fileCount: record.fileCount,
    totalBytes: record.totalBytes,
  };
}

export function parseSkillsLockfileJson(raw: string): SkillsLockfileData {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new SkillsInstallerError({
      code: "LOCKFILE_CORRUPT",
      message: "skills-lock.json is not valid JSON.",
      cause,
    });
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new SkillsInstallerError({
      code: "LOCKFILE_CORRUPT",
      message: "skills-lock.json root must be a JSON object.",
    });
  }

  const record = parsed as Record<string, unknown>;
  if (record.version !== SKILLS_LOCKFILE_VERSION) {
    throw new SkillsInstallerError({
      code: "LOCKFILE_CORRUPT",
      message: `Unsupported skills-lock.json version: ${String(record.version)}`,
    });
  }
  if (typeof record.skills !== "object" || record.skills === null || Array.isArray(record.skills)) {
    throw new SkillsInstallerError({
      code: "LOCKFILE_CORRUPT",
      message: "skills-lock.json `skills` must be an object map.",
    });
  }

  const rawSkills = record.skills as Record<string, unknown>;
  const sortedKeys = Object.keys(rawSkills).toSorted((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  const skills: Record<string, SkillsLockEntry> = {};
  for (const key of sortedKeys) {
    const validatedKey = validateSkillId(key);
    skills[validatedKey] = parseLockEntry(validatedKey, rawSkills[key]);
  }
  return {
    version: SKILLS_LOCKFILE_VERSION,
    skills,
  };
}

export function serializeSkillsLockfile(lockfile: SkillsLockfileData): string {
  const sortedKeys = Object.keys(lockfile.skills).toSorted((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  const orderedSkills: Record<string, SkillsLockEntry> = {};
  for (const key of sortedKeys) {
    const entry = lockfile.skills[key];
    if (entry) {
      orderedSkills[key] = entry;
    }
  }
  return `${JSON.stringify({ version: SKILLS_LOCKFILE_VERSION, skills: orderedSkills }, null, 2)}\n`;
}

export async function readSkillsLockfile(lockfilePath: string): Promise<SkillsLockfileData> {
  const noFollowFlag = supportsPosixPermissions() ? fsConstants.O_NOFOLLOW : 0;
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(lockfilePath, fsConstants.O_RDONLY | noFollowFlag);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return createEmptySkillsLockfile();
    }
    if (code === "ELOOP") {
      throw new SkillsInstallerError({
        code: "SYMLINK_REJECTED",
        message: `Refusing to read symlinked skills-lock.json: ${lockfilePath}`,
        cause,
      });
    }
    throw new SkillsInstallerError({
      code: "IO_ERROR",
      message: `Failed to open skills-lock.json: ${lockfilePath}`,
      cause,
    });
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new SkillsInstallerError({
        code: "LOCKFILE_CORRUPT",
        message: `skills-lock.json is not a regular file: ${lockfilePath}`,
      });
    }
    if (stat.size > SKILLS_LOCKFILE_MAX_BYTES) {
      throw new SkillsInstallerError({
        code: "LOCKFILE_CORRUPT",
        message: `skills-lock.json exceeds the ${SKILLS_LOCKFILE_MAX_BYTES}-byte limit: ${lockfilePath}`,
      });
    }
    const raw = await handle.readFile({ encoding: "utf8" });
    return parseSkillsLockfileJson(raw);
  } finally {
    await handle.close();
  }
}

export const writeSkillsLockfile = (
  lockfilePath: string,
  lockfile: SkillsLockfileData,
): Effect.Effect<void, SkillsInstallerError> =>
  writeFileStringAtomically({
    filePath: lockfilePath,
    contents: serializeSkillsLockfile(lockfile),
    mode: PRIVATE_FILE_MODE,
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof SkillsInstallerError
        ? cause
        : new SkillsInstallerError({
            code: "IO_ERROR",
            message: `Failed to write skills-lock.json atomically: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause,
          }),
    ),
  );
