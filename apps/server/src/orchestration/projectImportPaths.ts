import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { normalizeWorkspaceRootForComparison } from "@qooqi/shared/threadWorkspace";
import { parseManagedWorktreeWorkspaceRoot } from "../workspace/managedWorktree";

const MAX_GIT_POINTER_FILE_BYTES = 8192;
const OPEN_READ_NOFOLLOW_FLAGS =
  fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

async function readBoundedGitPointerFile(gitPath: string): Promise<string> {
  const handle = await open(gitPath, OPEN_READ_NOFOLLOW_FLAGS);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_GIT_POINTER_FILE_BYTES) return "";
    const buffer = Buffer.allocUnsafe(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return offset === info.size ? buffer.subarray(0, offset).toString("utf8") : "";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "ENXIO" || code === "EISDIR") return "";
    throw error;
  } finally {
    await handle.close();
  }
}

export function projectImportKey(...parts: ReadonlyArray<string>): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

// Codex on Windows can store extended-length paths. Resolve their ordinary
// drive/UNC equivalents so a missing child's parent remains a valid root.
export function normalizeWindowsImportPath(value: string): string {
  if (!value.startsWith("\\\\?\\")) return value;
  const rest = value.slice(4);
  if (/^UNC\\/i.test(rest)) return `\\\\${rest.slice(4)}`;
  return /^[a-z]:\\/i.test(rest) ? rest : value;
}

export interface ImportPathCache {
  readonly canonical?: Map<string, Promise<string>>;
  readonly gitWorkspace?: Map<string, Promise<{ root: string; worktree: string | null } | null>>;
}

export async function canonicalImportPath(value: string, cache?: ImportPathCache): Promise<string> {
  const absolute = path.resolve(
    process.platform === "win32" ? normalizeWindowsImportPath(value) : value,
  );
  const canonicalCache = cache?.canonical;
  const cached = canonicalCache?.get(absolute);
  if (cached !== undefined) return cached;
  const resolvePromise = (async () => {
    try {
      const physical = await realpath(absolute);
      return process.platform === "win32" ? normalizeWindowsImportPath(physical) : physical;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(absolute);
      return parent === absolute
        ? absolute
        : path.join(await canonicalImportPath(parent, cache), path.basename(absolute));
    }
  })();
  canonicalCache?.set(absolute, resolvePromise);
  return resolvePromise;
}

export function importPathIdentity(value: string): string {
  return normalizeWorkspaceRootForComparison(value, { platform: process.platform });
}

export async function importDirectoryExists(value: string): Promise<boolean> {
  try {
    return (await stat(value)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

// Read Git's local pointer only; discovery never runs hooks, fetches, or changes a checkout.
export async function findImportGitWorkspace(
  cwd: string,
  cache?: ImportPathCache,
): Promise<{ root: string; worktree: string | null } | null> {
  const gitCache = cache?.gitWorkspace;
  const cached = gitCache?.get(cwd);
  if (cached !== undefined) return cached;

  const lookupPromise = (async () => {
    const gitPath = path.join(cwd, ".git");
    try {
      const info = await lstat(gitPath);
      if (info.isDirectory()) return { root: cwd, worktree: null };
      if (info.isSymbolicLink()) {
        // Allow symlinked `.git` directories without ever reading symlinked pointer files.
        const target = await stat(gitPath);
        if (target.isDirectory()) return { root: cwd, worktree: null };
      } else if (info.isFile()) {
        const pointer =
          info.size <= MAX_GIT_POINTER_FILE_BYTES ? await readBoundedGitPointerFile(gitPath) : "";
        const root = parseManagedWorktreeWorkspaceRoot({
          gitPointerFileContents: pointer,
          path,
          worktreePath: cwd,
        });
        if (root) return { root: await canonicalImportPath(root, cache), worktree: cwd };
        return { root: cwd, worktree: null };
      }
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "ENOENT" &&
        (error as NodeJS.ErrnoException).code !== "ENOTDIR"
      )
        throw error;
    }
    const parent = path.dirname(cwd);
    if (parent === cwd) return null;
    return findImportGitWorkspace(parent, cache);
  })();
  gitCache?.set(cwd, lookupPromise);
  return lookupPromise;
}
