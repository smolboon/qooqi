// FILE: agentTablesPaths.ts
// Purpose: Async, symlink-safe realpath containment and 0700/0600 permission enforcement for scope DBs.
// Layer: Server agent tables (zero sync fs, zero external deps — shared by host and worker)

import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { AGENT_TABLES_DIR_NAME, isValidScopeId } from "./agentTablesProtocol.ts";

export const AGENT_TABLES_DIR_MODE = 0o700;
export const AGENT_TABLES_FILE_MODE = 0o600;

export class AgentTablesPathError extends Error {
  readonly code: "INVALID_SCOPE_ID" | "PATH_CONTAINMENT_VIOLATION";

  constructor(code: "INVALID_SCOPE_ID" | "PATH_CONTAINMENT_VIOLATION", message: string) {
    super(message);
    this.name = "AgentTablesPathError";
    this.code = code;
  }
}

export function resolveAgentTablesRootDir(qooqiHome: string): string {
  return path.resolve(qooqiHome, "userdata", AGENT_TABLES_DIR_NAME);
}

function isPosix(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "win32";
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
      throw new AgentTablesPathError(
        "PATH_CONTAINMENT_VIOLATION",
        `Refusing to follow symbolic link for ${label}.`,
      );
    }
  } catch (error) {
    if (error instanceof AgentTablesPathError) throw error;
    if (isEnoent(error)) return;
    throw new AgentTablesPathError(
      "PATH_CONTAINMENT_VIOLATION",
      `Failed to inspect ${label}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Ensures the agent-tables root directory exists with 0700 permissions (without following a symlinked leaf)
 * and returns its canonical realpath.
 */
export async function ensureAgentTablesRootDir(
  rootDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  const resolved = path.resolve(rootDir);
  await assertNoSymlink(resolved, "agent-tables root directory");
  await fs.mkdir(resolved, { recursive: true, mode: AGENT_TABLES_DIR_MODE });

  const stat = await fs.lstat(resolved);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new AgentTablesPathError(
      "PATH_CONTAINMENT_VIOLATION",
      "Agent-tables root path must be a real directory.",
    );
  }
  if (isPosix(platform)) {
    await fs.chmod(resolved, AGENT_TABLES_DIR_MODE);
  }
  return fs.realpath(resolved);
}

/**
 * Resolves and validates `<realRootDir>/<scopeId>.db` with strict realpath containment.
 * Never touches `state.sqlite` and rejects symlinks, traversal, and non-regular files.
 */
export async function resolveContainedScopeDbPath(
  rootDir: string,
  scopeId: string,
  platform: NodeJS.Platform = process.platform,
): Promise<{ readonly realRootDir: string; readonly dbPath: string }> {
  if (!isValidScopeId(scopeId)) {
    throw new AgentTablesPathError(
      "INVALID_SCOPE_ID",
      `Invalid scopeId "${scopeId}": must match /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.`,
    );
  }

  const realRootDir = await ensureAgentTablesRootDir(rootDir, platform);
  const fileName = `${scopeId}.db`;
  if (fileName.toLowerCase() === "state.sqlite") {
    throw new AgentTablesPathError(
      "PATH_CONTAINMENT_VIOLATION",
      "Agent tables must never target state.sqlite.",
    );
  }

  const candidatePath = path.resolve(realRootDir, fileName);
  const relative = path.relative(realRootDir, candidatePath);
  if (
    relative !== fileName ||
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    path.dirname(candidatePath) !== realRootDir
  ) {
    throw new AgentTablesPathError(
      "PATH_CONTAINMENT_VIOLATION",
      `Scope database path escaped containment root for scopeId "${scopeId}".`,
    );
  }

  // Reject symlinks on the target DB or any SQLite sidecar paths.
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const checkPath = `${candidatePath}${suffix}`;
    await assertNoSymlink(checkPath, `scope database file (${fileName}${suffix})`);
  }

  try {
    const stat = await fs.lstat(candidatePath);
    if (!stat.isFile()) {
      throw new AgentTablesPathError(
        "PATH_CONTAINMENT_VIOLATION",
        `Scope database target "${fileName}" is not a regular file.`,
      );
    }
    const realCandidate = await fs.realpath(candidatePath);
    if (realCandidate !== candidatePath) {
      throw new AgentTablesPathError(
        "PATH_CONTAINMENT_VIOLATION",
        `Scope database target "${fileName}" resolved outside containment root.`,
      );
    }
  } catch (error) {
    if (error instanceof AgentTablesPathError) throw error;
    if (!isEnoent(error)) {
      throw new AgentTablesPathError(
        "PATH_CONTAINMENT_VIOLATION",
        `Unable to verify scope database path: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return { realRootDir, dbPath: candidatePath };
}

/**
 * Creates (if absent) and tightens permissions of a scope database file to 0600 on POSIX
 * using O_NOFOLLOW to prevent symlink-following attacks.
 */
export async function ensurePrivateScopeDbFile(
  dbPath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const posix = isPosix(platform);
  const flags = posix
    ? fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW
    : fsConstants.O_WRONLY | fsConstants.O_CREAT;
  const handle = await fs.open(dbPath, flags, AGENT_TABLES_FILE_MODE);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new AgentTablesPathError(
        "PATH_CONTAINMENT_VIOLATION",
        "Scope database target is not a regular file.",
      );
    }
    if (posix) {
      await handle.chmod(AGENT_TABLES_FILE_MODE);
    }
  } finally {
    await handle.close();
  }
}

/**
 * Repairs any existing SQLite journal/sidecar files alongside `dbPath` to 0600 on POSIX.
 */
export async function tightenScopeDbSidecarPermissions(
  dbPath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (!isPosix(platform)) return;
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const target = `${dbPath}${suffix}`;
    try {
      const handle = await fs.open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      try {
        if ((await handle.stat()).isFile()) {
          await handle.chmod(AGENT_TABLES_FILE_MODE);
        }
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (isEnoent(error)) continue;
      throw error;
    }
  }
}
