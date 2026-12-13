// FILE: storagePaths.ts
// Purpose: Async, zero-sync-fs, symlink-safe path containment and atomic 0700/0600 JSON persistence
//          for `<qooqiHome>/userdata/automation-dag/{waits,links}.json`.
// Layer: Server automation DAG storage

import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { Effect } from "effect";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  supportsPosixPermissions,
} from "../privatePathPermissions.ts";
import { AutomationDagError } from "./errors.ts";

export const AUTOMATION_DAG_DIR_NAME = "automation-dag";
export const AUTOMATION_DAG_WAITS_FILENAME = "waits.json";
export const AUTOMATION_DAG_LINKS_FILENAME = "links.json";
export const AUTOMATION_DAG_DIR_MODE = PRIVATE_DIRECTORY_MODE;
export const AUTOMATION_DAG_FILE_MODE = PRIVATE_FILE_MODE;

const MAX_STATE_FILE_BYTES = 8 * 1024 * 1024;

export type AutomationDagStateFileName =
  | typeof AUTOMATION_DAG_WAITS_FILENAME
  | typeof AUTOMATION_DAG_LINKS_FILENAME;

export function resolveAutomationDagRootDir(qooqiHome: string): string {
  return path.resolve(qooqiHome, "userdata", AUTOMATION_DAG_DIR_NAME);
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === "ENOENT"
  );
}

async function assertNoSymlink(targetPath: string, label: string): Promise<void> {
  try {
    const stat = await fs.lstat(targetPath);
    if (stat.isSymbolicLink()) {
      throw new AutomationDagError({
        code: "PATH_CONTAINMENT_VIOLATION",
        message: `Refusing to follow symbolic link for ${label}.`,
      });
    }
  } catch (error) {
    if (error instanceof AutomationDagError) throw error;
    if (isEnoent(error)) return;
    throw new AutomationDagError({
      code: "PATH_CONTAINMENT_VIOLATION",
      message: `Failed to inspect ${label}: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    });
  }
}

/**
 * Ensures `<rootDir>` exists as a real `0700` directory without following a symlinked leaf
 * and returns its canonical realpath.
 */
export async function ensureAutomationDagRootDir(
  rootDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  const resolved = path.resolve(rootDir);
  await assertNoSymlink(resolved, "automation-dag root directory");
  await fs.mkdir(resolved, { recursive: true, mode: AUTOMATION_DAG_DIR_MODE });

  const stat = await fs.lstat(resolved);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new AutomationDagError({
      code: "PATH_CONTAINMENT_VIOLATION",
      message: "Automation DAG storage root must be a real directory.",
    });
  }
  if (supportsPosixPermissions(platform)) {
    await fs.chmod(resolved, AUTOMATION_DAG_DIR_MODE);
  }
  return fs.realpath(resolved);
}

/**
 * Resolves `<realRootDir>/<fileName>` with strict realpath containment and symlink rejection.
 */
export async function resolveContainedDagFilePath(
  rootDir: string,
  fileName: AutomationDagStateFileName,
  platform: NodeJS.Platform = process.platform,
): Promise<{ readonly realRootDir: string; readonly filePath: string }> {
  const realRootDir = await ensureAutomationDagRootDir(rootDir, platform);
  const candidatePath = path.resolve(realRootDir, fileName);
  const relative = path.relative(realRootDir, candidatePath);
  if (
    relative !== fileName ||
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    path.dirname(candidatePath) !== realRootDir
  ) {
    throw new AutomationDagError({
      code: "PATH_CONTAINMENT_VIOLATION",
      message: `Automation DAG state file "${fileName}" escaped containment root.`,
    });
  }

  await assertNoSymlink(candidatePath, `automation-dag state file (${fileName})`);
  try {
    const stat = await fs.lstat(candidatePath);
    if (!stat.isFile()) {
      throw new AutomationDagError({
        code: "PATH_CONTAINMENT_VIOLATION",
        message: `Automation DAG state file "${fileName}" is not a regular file.`,
      });
    }
    const realCandidate = await fs.realpath(candidatePath);
    if (realCandidate !== candidatePath) {
      throw new AutomationDagError({
        code: "PATH_CONTAINMENT_VIOLATION",
        message: `Automation DAG state file "${fileName}" resolved outside containment root.`,
      });
    }
  } catch (error) {
    if (error instanceof AutomationDagError) throw error;
    if (!isEnoent(error)) {
      throw new AutomationDagError({
        code: "PATH_CONTAINMENT_VIOLATION",
        message: `Unable to verify automation-dag state file "${fileName}": ${
          error instanceof Error ? error.message : String(error)
        }`,
        cause: error,
      });
    }
  }

  return { realRootDir, filePath: candidatePath };
}

/**
 * Reads a private JSON state file without following symlinks. Returns `null` if the file
 * does not exist yet (and never creates directories or mutates disk on read).
 */
export async function readPrivateDagJsonFile(
  rootDir: string,
  fileName: AutomationDagStateFileName,
  platform: NodeJS.Platform = process.platform,
): Promise<unknown | null> {
  const resolvedRoot = path.resolve(rootDir);
  await assertNoSymlink(resolvedRoot, "automation-dag root directory");
  let realRootDir: string;
  try {
    const rootStat = await fs.lstat(resolvedRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      throw new AutomationDagError({
        code: "PATH_CONTAINMENT_VIOLATION",
        message: "Automation DAG storage root must be a real directory.",
      });
    }
    realRootDir = await fs.realpath(resolvedRoot);
  } catch (error) {
    if (error instanceof AutomationDagError) throw error;
    if (isEnoent(error)) return null;
    throw new AutomationDagError({
      code: "STORAGE_ERROR",
      message: `Failed to inspect automation-dag storage root: ${
        error instanceof Error ? error.message : String(error)
      }`,
      cause: error,
    });
  }

  const filePath = path.resolve(realRootDir, fileName);
  if (path.dirname(filePath) !== realRootDir) {
    throw new AutomationDagError({
      code: "PATH_CONTAINMENT_VIOLATION",
      message: `Automation DAG state file "${fileName}" escaped containment root.`,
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
    if ((error as NodeJS.ErrnoException).code === "ELOOP") {
      throw new AutomationDagError({
        code: "PATH_CONTAINMENT_VIOLATION",
        message: `Refusing to follow symbolic link for automation-dag state file (${fileName}).`,
        cause: error,
      });
    }
    throw new AutomationDagError({
      code: "STORAGE_ERROR",
      message: `Failed to open automation-dag state file "${fileName}": ${
        error instanceof Error ? error.message : String(error)
      }`,
      cause: error,
    });
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new AutomationDagError({
        code: "PATH_CONTAINMENT_VIOLATION",
        message: `Automation DAG state file "${fileName}" is not a regular file.`,
      });
    }
    if (stat.size > MAX_STATE_FILE_BYTES) {
      throw new AutomationDagError({
        code: "STORAGE_ERROR",
        message: `Automation DAG state file "${fileName}" exceeds the ${MAX_STATE_FILE_BYTES} byte limit.`,
      });
    }
    const raw = await handle.readFile({ encoding: "utf8" });
    try {
      return JSON.parse(raw) as unknown;
    } catch (error) {
      throw new AutomationDagError({
        code: "STORAGE_ERROR",
        message: `Corrupted JSON in automation-dag state file "${fileName}".`,
        cause: error,
      });
    }
  } finally {
    await handle.close();
  }
}

/**
 * Atomically writes a private `0600` JSON file inside the `0700` `<rootDir>` via `atomicWrite.ts`.
 */
export async function writePrivateDagJsonFileAtomically(
  rootDir: string,
  fileName: AutomationDagStateFileName,
  payload: unknown,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  const { filePath } = await resolveContainedDagFilePath(rootDir, fileName, platform);
  const contents = `${JSON.stringify(payload, null, 2)}\n`;
  try {
    await Effect.runPromise(
      writeFileStringAtomically({
        filePath,
        contents,
        mode: AUTOMATION_DAG_FILE_MODE,
      }),
    );
    return filePath;
  } catch (error) {
    throw new AutomationDagError({
      code: "STORAGE_ERROR",
      message: `Failed to atomically write automation-dag state file "${fileName}": ${
        error instanceof Error ? error.message : String(error)
      }`,
      cause: error,
    });
  }
}

/** Serializes async read-modify-write operations in-process to prevent overlapping atomic writes. */
export class AsyncSerialQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<A>(task: () => Promise<A>): Promise<A> {
    const next = this.tail.then(task, task);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
