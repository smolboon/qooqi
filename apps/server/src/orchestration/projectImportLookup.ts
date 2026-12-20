// FILE: projectImportLookup.ts
// Purpose: Pure paging and placement helpers for project import catalogs and
//          single-conversation lookups.
// Layer: Server orchestration (project import)

import { isWorkspaceRootWithin, workspaceRootsEqual } from "@qooqi/shared/threadWorkspace";

import { compareImportThreads } from "./projectImportCatalog";
import {
  canonicalImportPath,
  findImportGitWorkspace,
  type ImportPathCache,
} from "./projectImportPaths";

const CURSOR_SEPARATOR = "|";

/**
 * One page of newest-first threads. The cursor names the last returned thread,
 * so a page boundary survives a rescan that adds or removes other threads.
 */
export function pageProjectImportThreads<
  T extends { readonly updatedAt: string; readonly key: string },
>(
  threads: ReadonlyArray<T>,
  input: { readonly cursor?: string | undefined; readonly limit: number },
): { readonly items: ReadonlyArray<T>; readonly nextCursor: string | null } | null {
  let start = 0;
  if (input.cursor !== undefined) {
    const separator = input.cursor.lastIndexOf(CURSOR_SEPARATOR);
    if (separator <= 0 || separator === input.cursor.length - 1) return null;
    const boundary = {
      updatedAt: input.cursor.slice(0, separator),
      key: input.cursor.slice(separator + 1),
    };
    let low = 0;
    let high = threads.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (compareImportThreads(boundary, threads[mid]!) < 0) {
        high = mid;
      } else {
        low = mid + 1;
      }
    }
    start = low;
  }
  const items = threads.slice(start, start + input.limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      last && start + items.length < threads.length
        ? `${last.updatedAt}${CURSOR_SEPARATOR}${last.key}`
        : null,
  };
}

/** Where a conversation ran relative to the folder of the project it joins. */
export async function projectImportLocation(
  cwd: string,
  workspaceRoot: string,
  pathCache?: ImportPathCache,
): Promise<"root" | "subfolder" | "worktree" | "elsewhere"> {
  const options = { platform: process.platform };
  const physical = await canonicalImportPath(cwd, pathCache).catch(() => cwd);
  if (workspaceRootsEqual(physical, workspaceRoot, options)) return "root";
  const git = await findImportGitWorkspace(physical, pathCache).catch(() => null);
  if (git?.worktree) return "worktree";
  return isWorkspaceRootWithin(physical, workspaceRoot, options) ? "subfolder" : "elsewhere";
}
