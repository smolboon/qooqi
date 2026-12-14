// FILE: scratchWorkspaces.ts
// Purpose: Per-thread scratch working directories for provider sessions that
//          start before any project workspace exists (e.g. a chat's first
//          turn). The root stays in the user's cache so it is outside project
//          ancestry and outside temporary directories writable by agents.
// Layer: Server filesystem utility
// Exports: ensureIsolatedScratchWorkspace

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import type { ThreadId } from "@qooqi/contracts";
import { SCRATCH_WORKSPACES_DIRNAME } from "@qooqi/shared/threadWorkspace";
import { ensurePrivateDirectory } from "./privatePathPermissions";

function scratchOwnerSegment(homeDirectory = homedir()): string {
  const owner =
    typeof process.getuid === "function" ? `uid:${String(process.getuid())}` : homeDirectory;
  return createHash("sha256").update(owner).digest("hex").slice(0, 16);
}

function scratchCacheRoot(homeDirectory: string, platform: NodeJS.Platform): string {
  if (platform === "darwin") return path.join(homeDirectory, "Library", "Caches", "qooqi");
  if (platform === "win32") {
    return path.join(homeDirectory, "AppData", "Local", "Qooqi", "Cache");
  }
  return path.join(homeDirectory, ".cache", "qooqi");
}

export function resolveScratchWorkspacesRoot(
  options: {
    readonly homeDirectory?: string;
    readonly platform?: NodeJS.Platform;
  } = {},
): string {
  const homeDirectory = options.homeDirectory ?? homedir();
  const ownerContainer = path.join(
    scratchCacheRoot(homeDirectory, options.platform ?? process.platform),
    `.qooqi-${scratchOwnerSegment(homeDirectory)}`,
  );
  return path.join(ownerContainer, SCRATCH_WORKSPACES_DIRNAME);
}

function scratchWorkspaceSegment(threadId: ThreadId): string {
  const raw = String(threadId);
  const safePrefix = raw
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^\.+/g, "")
    .slice(0, 64);
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 12);
  return `${safePrefix || "thread"}-${digest}`;
}

async function isOwnedRealDirectory(directoryPath: string): Promise<boolean> {
  try {
    const stat = await lstat(directoryPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    return typeof process.getuid !== "function" || stat.uid === process.getuid();
  } catch (cause) {
    if (["ELOOP", "ENOENT", "ENOTDIR"].includes((cause as NodeJS.ErrnoException).code ?? "")) {
      return false;
    }
    throw cause;
  }
}

async function openOwnedDirectoryHandle(
  directoryPath: string,
): Promise<FileHandle | "win32" | undefined> {
  if (process.platform === "win32") {
    return (await isOwnedRealDirectory(directoryPath)) ? "win32" : undefined;
  }
  let handle: FileHandle;
  try {
    handle = await open(
      directoryPath,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
  } catch (cause) {
    if (["ELOOP", "ENOENT", "ENOTDIR"].includes((cause as NodeJS.ErrnoException).code ?? "")) {
      return undefined;
    }
    throw cause;
  }
  const stat = await handle.stat();
  if (
    !stat.isDirectory() ||
    (typeof process.getuid === "function" && stat.uid !== process.getuid())
  ) {
    await handle.close();
    return undefined;
  }
  return handle;
}

async function ensurePrivateScratchRoot(workspaceRoot: string): Promise<void> {
  if (workspaceRoot === resolveScratchWorkspacesRoot()) {
    const ownerContainer = path.dirname(workspaceRoot);
    await ensurePrivateDirectory(path.dirname(ownerContainer));
    await ensurePrivateDirectory(ownerContainer);
  }
  await ensurePrivateDirectory(workspaceRoot);
}

async function repairOwnedScratchWorkspace(workspacePath: string): Promise<string | undefined> {
  const handle = await openOwnedDirectoryHandle(workspacePath);
  if (handle === undefined) return undefined;
  if (handle === "win32") return workspacePath;
  try {
    const openedStat = await handle.stat();
    await handle.chmod(0o700);
    const currentStat = await lstat(workspacePath);
    if (
      !currentStat.isDirectory() ||
      currentStat.isSymbolicLink() ||
      currentStat.dev !== openedStat.dev ||
      currentStat.ino !== openedStat.ino
    ) {
      return undefined;
    }
    return workspacePath;
  } catch (cause) {
    if (["ELOOP", "ENOENT", "ENOTDIR"].includes((cause as NodeJS.ErrnoException).code ?? "")) {
      return undefined;
    }
    throw cause;
  } finally {
    await handle.close();
  }
}

async function secureOwnedLegacyRoot(legacyWorkspaceRoot: string): Promise<boolean> {
  const handle = await openOwnedDirectoryHandle(legacyWorkspaceRoot);
  if (handle === undefined) return false;
  if (handle === "win32") return true;
  try {
    const openedStat = await handle.stat();
    const writableByOtherUsers = (openedStat.mode & 0o022) !== 0;
    const hasStickyBit = (openedStat.mode & 0o1000) !== 0;
    if (writableByOtherUsers && !hasStickyBit) {
      // Keep legacy multi-user access, but prevent other users from replacing
      // an owned workspace entry between validation and provider startup.
      await handle.chmod((openedStat.mode & 0o7777) | 0o1000);
    }
    const currentStat = await lstat(legacyWorkspaceRoot);
    return (
      currentStat.isDirectory() &&
      !currentStat.isSymbolicLink() &&
      currentStat.dev === openedStat.dev &&
      currentStat.ino === openedStat.ino
    );
  } catch (cause) {
    if (["ELOOP", "ENOENT", "ENOTDIR"].includes((cause as NodeJS.ErrnoException).code ?? "")) {
      return false;
    }
    throw cause;
  } finally {
    await handle.close();
  }
}

async function repairLegacyScratchWorkspace(
  legacyWorkspaceRoot: string,
  workspaceSegment: string,
): Promise<string | undefined> {
  if (!(await secureOwnedLegacyRoot(legacyWorkspaceRoot))) return undefined;
  const legacyWorkspaceDir = path.join(legacyWorkspaceRoot, workspaceSegment);
  return repairOwnedScratchWorkspace(legacyWorkspaceDir);
}

async function ensurePrivateScratchWorkspace(
  workspaceRoot: string,
  workspaceSegment: string,
): Promise<string> {
  await ensurePrivateScratchRoot(workspaceRoot);
  const workspaceDir = path.join(workspaceRoot, workspaceSegment);
  await ensurePrivateDirectory(workspaceDir);
  return workspaceDir;
}

export async function ensureIsolatedScratchWorkspace(
  threadId: ThreadId,
  workspaceRoot = resolveScratchWorkspacesRoot(),
  legacyWorkspaceRoot?: string,
): Promise<string> {
  const defaultWorkspaceRoot = resolveScratchWorkspacesRoot();
  const workspaceSegment = scratchWorkspaceSegment(threadId);
  const legacyRoot =
    legacyWorkspaceRoot ??
    (workspaceRoot === defaultWorkspaceRoot
      ? path.join(tmpdir(), SCRATCH_WORKSPACES_DIRNAME)
      : undefined);
  if (legacyRoot) {
    const repairedLegacyWorkspace = await repairLegacyScratchWorkspace(
      legacyRoot,
      workspaceSegment,
    );
    if (repairedLegacyWorkspace) return repairedLegacyWorkspace;
  }
  return ensurePrivateScratchWorkspace(workspaceRoot, workspaceSegment);
}

export async function resolveScratchWorkspaceCwd(
  threadId: ThreadId,
  persistedCwd?: string,
  roots: {
    readonly workspaceRoot?: string;
    readonly legacyWorkspaceRoot?: string;
  } = {},
): Promise<string> {
  const workspaceRoot = roots.workspaceRoot ?? resolveScratchWorkspacesRoot();
  const legacyWorkspaceRoot =
    roots.legacyWorkspaceRoot ?? path.join(tmpdir(), SCRATCH_WORKSPACES_DIRNAME);
  const workspaceSegment = scratchWorkspaceSegment(threadId);
  if (!persistedCwd) {
    return ensureIsolatedScratchWorkspace(threadId, workspaceRoot, legacyWorkspaceRoot);
  }

  const privateWorkspace = path.join(workspaceRoot, workspaceSegment);
  if (path.resolve(persistedCwd) === path.resolve(privateWorkspace)) {
    return ensurePrivateScratchWorkspace(workspaceRoot, workspaceSegment);
  }

  const legacyWorkspace = path.join(legacyWorkspaceRoot, workspaceSegment);
  if (path.resolve(persistedCwd) === path.resolve(legacyWorkspace)) {
    return (
      (await repairLegacyScratchWorkspace(legacyWorkspaceRoot, workspaceSegment)) ??
      (await ensurePrivateScratchWorkspace(workspaceRoot, workspaceSegment))
    );
  }

  return persistedCwd;
}
