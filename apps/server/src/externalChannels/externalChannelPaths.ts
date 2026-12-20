// FILE: externalChannelPaths.ts
// Purpose: Async, symlink-safe path containment and 0700/0600 atomic JSON storage under
//          `<qooqiHome>/userdata/external-channels/` (zero sync fs, zero main DB mutations).
// Layer: Server external channels storage

import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { EXTERNAL_CHANNELS_DIR_NAME } from "@qooqi/contracts";
import { Effect } from "effect";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  supportsPosixPermissions,
} from "../privatePathPermissions.ts";
import { ExternalChannelError } from "./errors.ts";

export const EXTERNAL_CHANNELS_DIR_MODE = PRIVATE_DIRECTORY_MODE;
export const EXTERNAL_CHANNELS_FILE_MODE = PRIVATE_FILE_MODE;

const SAFE_CHANNEL_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function resolveExternalChannelsRootDir(qooqiHome: string): string {
  return path.resolve(qooqiHome, "userdata", EXTERNAL_CHANNELS_DIR_NAME);
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === "ENOENT"
  );
}

function validateFileName(fileName: string): void {
  if (
    !SAFE_CHANNEL_FILE_PATTERN.test(fileName) ||
    fileName.includes("..") ||
    fileName.toLowerCase() === "state.sqlite"
  ) {
    throw new ExternalChannelError({
      code: "STORAGE_ERROR",
      message: `Unsafe external-channel storage filename "${fileName}".`,
    });
  }
}

async function assertNoSymlink(targetPath: string, label: string): Promise<void> {
  try {
    const stat = await fs.lstat(targetPath);
    if (stat.isSymbolicLink()) {
      throw new ExternalChannelError({
        code: "STORAGE_ERROR",
        message: `Refusing to follow symbolic link for ${label}.`,
      });
    }
  } catch (error) {
    if (error instanceof ExternalChannelError) throw error;
    if (isEnoent(error)) return;
    throw new ExternalChannelError({
      code: "STORAGE_ERROR",
      message: `Failed to inspect ${label}.`,
      cause: error,
    });
  }
}

/**
 * Ensures `<qooqiHome>/userdata/external-channels` exists with `0700` permissions
 * on POSIX without following a symlinked leaf, returning its canonical realpath.
 */
export async function ensureExternalChannelsRootDir(
  rootDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  const resolved = path.resolve(rootDir);
  await assertNoSymlink(resolved, "external-channels root directory");
  await fs.mkdir(resolved, { recursive: true, mode: EXTERNAL_CHANNELS_DIR_MODE });

  const stat = await fs.lstat(resolved);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new ExternalChannelError({
      code: "STORAGE_ERROR",
      message: "External-channels root path must be a real directory.",
    });
  }
  if (supportsPosixPermissions(platform) && (stat.mode & 0o777) !== EXTERNAL_CHANNELS_DIR_MODE) {
    await fs.chmod(resolved, EXTERNAL_CHANNELS_DIR_MODE);
  }
  return fs.realpath(resolved);
}

/**
 * Resolves a regular file strictly inside `rootDir`, ensuring `0700` on the root
 * directory and rejecting symlinks, traversal, and `state.sqlite`.
 */
export async function resolveContainedChannelFilePath(
  rootDir: string,
  fileName: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  validateFileName(fileName);
  const realRootDir = await ensureExternalChannelsRootDir(rootDir, platform);
  const candidatePath = path.resolve(realRootDir, fileName);
  const relative = path.relative(realRootDir, candidatePath);
  if (
    relative !== fileName ||
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    path.dirname(candidatePath) !== realRootDir
  ) {
    throw new ExternalChannelError({
      code: "STORAGE_ERROR",
      message: `External-channel file "${fileName}" escaped containment root.`,
    });
  }
  await assertNoSymlink(candidatePath, `external-channel file (${fileName})`);
  return candidatePath;
}

/**
 * Reads a private JSON file from `rootDir` without creating `rootDir` if absent.
 * Returns `null` when either `rootDir` or `fileName` does not exist.
 */
export async function readPrivateJsonFile<T>(
  rootDir: string,
  fileName: string,
  platform: NodeJS.Platform = process.platform,
): Promise<T | null> {
  validateFileName(fileName);
  const resolvedRoot = path.resolve(rootDir);
  let realRootDir: string;
  try {
    const rootStat = await fs.lstat(resolvedRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new ExternalChannelError({
        code: "STORAGE_ERROR",
        message: "External-channels root path must be a real directory.",
      });
    }
    realRootDir = await fs.realpath(resolvedRoot);
  } catch (error) {
    if (error instanceof ExternalChannelError) throw error;
    if (isEnoent(error)) return null;
    throw new ExternalChannelError({
      code: "STORAGE_ERROR",
      message: "Unable to inspect external-channels root directory.",
      cause: error,
    });
  }

  const filePath = path.resolve(realRootDir, fileName);
  if (path.dirname(filePath) !== realRootDir) {
    throw new ExternalChannelError({
      code: "STORAGE_ERROR",
      message: `External-channel file "${fileName}" escaped containment root.`,
    });
  }

  const flags = supportsPosixPermissions(platform)
    ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
    : fsConstants.O_RDONLY;

  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, flags);
  } catch (error) {
    if (isEnoent(error)) return null;
    throw new ExternalChannelError({
      code: "STORAGE_ERROR",
      message: `Unable to open external-channel file "${fileName}".`,
      cause: error,
    });
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new ExternalChannelError({
        code: "STORAGE_ERROR",
        message: `External-channel path "${fileName}" is not a regular file.`,
      });
    }
    const raw = await handle.readFile({ encoding: "utf8" });
    return JSON.parse(raw) as T;
  } catch (error) {
    if (error instanceof ExternalChannelError) throw error;
    throw new ExternalChannelError({
      code: "STORAGE_ERROR",
      message: `Unable to parse external-channel file "${fileName}".`,
      cause: error,
    });
  } finally {
    await handle.close();
  }
}

/**
 * Atomically writes a JSON file with `0600` permissions inside the `0700`
 * external-channels root directory using Qooqi's `writeFileStringAtomically`.
 */
export async function writePrivateJsonFile(
  rootDir: string,
  fileName: string,
  value: unknown,
  platform: NodeJS.Platform = process.platform,
  options?: { readonly compact?: boolean },
): Promise<void> {
  const filePath = await resolveContainedChannelFilePath(rootDir, fileName, platform);
  const contents = options?.compact
    ? `${JSON.stringify(value)}\n`
    : `${JSON.stringify(value, null, 2)}\n`;
  try {
    await Effect.runPromise(
      writeFileStringAtomically({
        filePath,
        contents,
        mode: EXTERNAL_CHANNELS_FILE_MODE,
      }),
    );
  } catch (error) {
    throw new ExternalChannelError({
      code: "STORAGE_ERROR",
      message: `Failed to persist external-channel file "${fileName}".`,
      cause: error,
    });
  }
}
