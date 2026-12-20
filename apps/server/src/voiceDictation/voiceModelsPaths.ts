// FILE: voiceModelsPaths.ts
// Purpose: Async, symlink-safe path containment and 0700/0600 atomic storage under
//          `<qooqiHome>/userdata/voice-models/` (zero sync fs, zero main DB mutations).
// Layer: Server voice dictation storage

import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { VOICE_MODELS_DIR_NAME, type LocalVoiceModelId } from "@qooqi/contracts";
import { Effect } from "effect";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  supportsPosixPermissions,
} from "../privatePathPermissions.ts";
import { VoiceDictationError } from "./errors.ts";

export const VOICE_MODELS_DIR_MODE = PRIVATE_DIRECTORY_MODE;
export const VOICE_MODELS_FILE_MODE = PRIVATE_FILE_MODE;
export const VOICE_PRIVATE_JSON_MAX_BYTES = 1 * 1024 * 1024;

const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function resolveVoiceModelsRootDir(qooqiHome: string): string {
  return path.resolve(qooqiHome, "userdata", VOICE_MODELS_DIR_NAME);
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === "ENOENT"
  );
}

export function validateSafeVoiceSegment(segment: string, label = "voice storage path"): void {
  if (
    !SAFE_SEGMENT_PATTERN.test(segment) ||
    segment.includes("..") ||
    segment.toLowerCase() === "state.sqlite"
  ) {
    throw new VoiceDictationError({
      code: "STORAGE_ERROR",
      message: `Unsafe ${label} segment "${segment}".`,
    });
  }
}

async function assertNotSymlink(targetPath: string, label: string): Promise<void> {
  try {
    const stat = await fs.lstat(targetPath);
    if (stat.isSymbolicLink()) {
      throw new VoiceDictationError({
        code: "STORAGE_ERROR",
        message: `Refusing to follow symbolic link for ${label}.`,
      });
    }
  } catch (error) {
    if (error instanceof VoiceDictationError) throw error;
    if (isEnoent(error)) return;
    throw new VoiceDictationError({
      code: "STORAGE_ERROR",
      message: `Failed to inspect ${label}.`,
      cause: error,
    });
  }
}

async function ensurePrivateDirectory(
  dirPath: string,
  label: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  const resolved = path.resolve(dirPath);
  await assertNotSymlink(resolved, label);
  await fs.mkdir(resolved, { recursive: true, mode: VOICE_MODELS_DIR_MODE });

  const stat = await fs.lstat(resolved);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new VoiceDictationError({
      code: "STORAGE_ERROR",
      message: `${label} must be a real directory.`,
    });
  }
  if (supportsPosixPermissions(platform)) {
    await fs.chmod(resolved, VOICE_MODELS_DIR_MODE);
  }
  return fs.realpath(resolved);
}

/**
 * Ensures `<qooqiHome>/userdata/voice-models` exists with `0700` permissions
 * on POSIX without following a symlinked leaf, returning its canonical realpath.
 */
export async function ensureVoiceModelsRootDir(
  rootDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  return ensurePrivateDirectory(rootDir, "voice-models root directory", platform);
}

/**
 * Ensures a contained subdirectory under `rootDir` (e.g. `["staging"]` or
 * `["models", modelId]`) exists with `0700` permissions and zero symlink escapes.
 */
export async function ensureVoiceModelsSubdir(
  rootDir: string,
  segments: readonly string[],
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  let current = await ensureVoiceModelsRootDir(rootDir, platform);
  const realRoot = current;
  for (const segment of segments) {
    validateSafeVoiceSegment(segment, "voice-models directory");
    const next = path.resolve(current, segment);
    if (path.dirname(next) !== current) {
      throw new VoiceDictationError({
        code: "STORAGE_ERROR",
        message: `Voice-models directory "${segment}" escaped containment root.`,
      });
    }
    current = await ensurePrivateDirectory(next, `voice-models directory (${segment})`, platform);
    const rel = path.relative(realRoot, current);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new VoiceDictationError({
        code: "STORAGE_ERROR",
        message: `Voice-models directory "${segment}" escaped canonical root.`,
      });
    }
  }
  return current;
}

/**
 * Resolves a regular file directly inside `rootDir` (such as `registry.json`,
 * `config.json`, or `credentials.json`), rejecting symlinks and traversal.
 */
export async function resolveContainedVoiceFilePath(
  rootDir: string,
  fileName: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  validateSafeVoiceSegment(fileName, "voice-models file");
  const realRoot = await ensureVoiceModelsRootDir(rootDir, platform);
  const candidatePath = path.resolve(realRoot, fileName);
  const relative = path.relative(realRoot, candidatePath);
  if (
    relative !== fileName ||
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    path.dirname(candidatePath) !== realRoot
  ) {
    throw new VoiceDictationError({
      code: "STORAGE_ERROR",
      message: `Voice-models file "${fileName}" escaped containment root.`,
    });
  }
  await assertNotSymlink(candidatePath, `voice-models file (${fileName})`);
  return candidatePath;
}

/**
 * Resolves a model artifact file under `<rootDir>/models/<modelId>/<fileName>`
 * without following symlinks or permitting path traversal.
 */
export async function resolveContainedModelArtifactPath(
  rootDir: string,
  modelId: LocalVoiceModelId,
  fileName: string,
  platform: NodeJS.Platform = process.platform,
): Promise<{ readonly modelDir: string; readonly filePath: string }> {
  validateSafeVoiceSegment(modelId, "model id");
  validateSafeVoiceSegment(fileName, "model artifact");
  const modelDir = await ensureVoiceModelsSubdir(rootDir, ["models", modelId], platform);
  const filePath = path.resolve(modelDir, fileName);
  if (path.dirname(filePath) !== modelDir) {
    throw new VoiceDictationError({
      code: "STORAGE_ERROR",
      message: `Model artifact "${fileName}" escaped model directory.`,
    });
  }
  await assertNotSymlink(filePath, `model artifact (${modelId}/${fileName})`);
  return { modelDir, filePath };
}

/**
 * Resolves an existing contained subdirectory under `rootDir` without creating
 * directories, rejecting symbolic links or canonical path escapes at every hop.
 * Returns `null` when any directory along the path does not exist.
 */
export async function resolveExistingContainedVoiceSubdir(
  rootDir: string,
  segments: readonly string[],
): Promise<string | null> {
  const resolvedRoot = path.resolve(rootDir);
  let realRoot: string;
  try {
    const rootStat = await fs.lstat(resolvedRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new VoiceDictationError({
        code: "STORAGE_ERROR",
        message: "Voice-models root path must be a real directory.",
      });
    }
    realRoot = await fs.realpath(resolvedRoot);
  } catch (error) {
    if (error instanceof VoiceDictationError) throw error;
    if (isEnoent(error)) return null;
    throw new VoiceDictationError({
      code: "STORAGE_ERROR",
      message: "Unable to inspect voice-models root directory.",
      cause: error,
    });
  }

  let current = realRoot;
  for (const segment of segments) {
    validateSafeVoiceSegment(segment, "voice-models directory");
    const next = path.resolve(current, segment);
    if (path.dirname(next) !== current) {
      throw new VoiceDictationError({
        code: "STORAGE_ERROR",
        message: `Voice-models directory "${segment}" escaped containment root.`,
      });
    }
    try {
      const stat = await fs.lstat(next);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new VoiceDictationError({
          code: "STORAGE_ERROR",
          message: `Voice-models directory "${segment}" must be a real directory.`,
        });
      }
      const canonical = await fs.realpath(next);
      const rel = path.relative(realRoot, canonical);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new VoiceDictationError({
          code: "STORAGE_ERROR",
          message: `Voice-models directory "${segment}" escaped canonical root.`,
        });
      }
      current = canonical;
    } catch (error) {
      if (error instanceof VoiceDictationError) throw error;
      if (isEnoent(error)) return null;
      throw new VoiceDictationError({
        code: "STORAGE_ERROR",
        message: `Unable to inspect voice-models directory "${segment}".`,
        cause: error,
      });
    }
  }
  return current;
}

/**
 * Reads a private JSON file from `rootDir` without creating `rootDir` if absent.
 * Returns `null` when either `rootDir` or `fileName` does not exist.
 */
export async function readVoicePrivateJsonFile<T>(
  rootDir: string,
  fileName: string,
  platform: NodeJS.Platform = process.platform,
): Promise<T | null> {
  validateSafeVoiceSegment(fileName, "voice-models file");
  const resolvedRoot = path.resolve(rootDir);
  let realRootDir: string;
  try {
    const rootStat = await fs.lstat(resolvedRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new VoiceDictationError({
        code: "STORAGE_ERROR",
        message: "Voice-models root path must be a real directory.",
      });
    }
    realRootDir = await fs.realpath(resolvedRoot);
  } catch (error) {
    if (error instanceof VoiceDictationError) throw error;
    if (isEnoent(error)) return null;
    throw new VoiceDictationError({
      code: "STORAGE_ERROR",
      message: "Unable to inspect voice-models root directory.",
      cause: error,
    });
  }

  const filePath = path.resolve(realRootDir, fileName);
  if (path.dirname(filePath) !== realRootDir) {
    throw new VoiceDictationError({
      code: "STORAGE_ERROR",
      message: `Voice-models file "${fileName}" escaped containment root.`,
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
    throw new VoiceDictationError({
      code: "STORAGE_ERROR",
      message: `Unable to open voice-models file "${fileName}".`,
      cause: error,
    });
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new VoiceDictationError({
        code: "STORAGE_ERROR",
        message: `Voice-models path "${fileName}" is not a regular file.`,
      });
    }
    if (stat.size > VOICE_PRIVATE_JSON_MAX_BYTES) {
      throw new VoiceDictationError({
        code: "STORAGE_ERROR",
        message: `Voice-models file "${fileName}" exceeds the ${VOICE_PRIVATE_JSON_MAX_BYTES}-byte size limit.`,
      });
    }
    const raw = await handle.readFile({ encoding: "utf8" });
    return JSON.parse(raw) as T;
  } catch (error) {
    if (error instanceof VoiceDictationError) throw error;
    throw new VoiceDictationError({
      code: "STORAGE_ERROR",
      message: `Unable to parse voice-models file "${fileName}".`,
      cause: error,
    });
  } finally {
    await handle.close();
  }
}

/**
 * Atomically writes a JSON metadata/credential file with `0600` permissions
 * inside the `0700` voice-models directory using Qooqi's `writeFileStringAtomically`.
 */
export async function writeVoicePrivateJsonFile(
  rootDir: string,
  fileName: string,
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const filePath = await resolveContainedVoiceFilePath(rootDir, fileName, platform);
  const contents = `${JSON.stringify(value, null, 2)}\n`;
  try {
    await Effect.runPromise(
      writeFileStringAtomically({
        filePath,
        contents,
        mode: VOICE_MODELS_FILE_MODE,
      }),
    );
  } catch (error) {
    throw new VoiceDictationError({
      code: "STORAGE_ERROR",
      message: `Failed to persist voice-models file "${fileName}".`,
      cause: error,
    });
  }
}
