// Merge native provider metadata by local workspace identity, retaining each thread's source cwd.
import path from "node:path";
import { setImmediate } from "node:timers/promises";

import type { ProjectId, ProjectImportProvider, ProviderInstanceId } from "@qooqi/contracts";
import { isWorkspaceRootWithin } from "@qooqi/shared/threadWorkspace";

import type {
  NativeImportSession,
  NativeProjectImportCatalog,
} from "../provider/projectImportTypes";
import {
  canonicalImportPath,
  findImportGitWorkspace,
  importDirectoryExists,
  importPathIdentity,
  projectImportKey,
  type ImportPathCache,
} from "./projectImportPaths";

export interface ResolvedImportSession extends NativeImportSession {
  key: string;
  provider: ProjectImportProvider;
  /** The account the session was discovered through; undefined means the default. */
  providerInstanceId?: ProviderInstanceId;
  sourceHome: string;
}

export interface ResolvedImportProject {
  key: string;
  title: string;
  workspaceRoot: string;
  directoryExists: boolean;
  existingProjectId: ProjectId | null;
  providers: ProjectImportProvider[];
  /** Newest first. */
  threads: ResolvedImportSession[];
  /** Newest thread update; null without threads. */
  lastActiveAt: string | null;
  /** Distinct Git worktrees, other than the main checkout, the threads ran in. */
  worktreeCount: number;
  /** Missing folder only: the single same-named directory next to a known project folder. */
  suggestedWorkspaceRoot: string | null;
}

interface ExistingProject {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly kind?: string | undefined;
  readonly deletedAt: string | null;
}

function isAbsoluteDirectory(value: string): boolean {
  return value.trim().length > 0 && !value.includes("\0") && path.isAbsolute(value);
}

function contains(root: string, cwd: string): boolean {
  return isWorkspaceRootWithin(cwd, root, { platform: process.platform });
}

interface IndexedRoot {
  readonly root: string;
  readonly identityLength: number;
}

function mostSpecificIndexedRoot(
  roots: ReadonlyArray<IndexedRoot>,
  cwd: string,
): string | undefined {
  let bestRoot: string | undefined;
  let bestLength = -1;
  for (let index = 0; index < roots.length; index += 1) {
    const entry = roots[index]!;
    if (entry.identityLength <= bestLength) continue;
    if (contains(entry.root, cwd)) {
      bestRoot = entry.root;
      bestLength = entry.identityLength;
    }
  }
  return bestRoot;
}

function cachedLookup<T>(lookup: (value: string) => Promise<T>): (value: string) => Promise<T> {
  const cache = new Map<string, Promise<T>>();
  return (value) => {
    let result = cache.get(value);
    if (!result) {
      result = lookup(value);
      cache.set(value, result);
    }
    return result;
  };
}

// A stale or inaccessible native cwd must not hide other providers' projects.
// Keep unexpected filesystem failures visible instead of treating them as missing paths.
async function availableImportEntry<T>(lookup: () => Promise<T>): Promise<T | undefined> {
  try {
    return await lookup();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM" || code === "EISDIR" || code === "ENOTDIR")
      return undefined;
    throw error;
  }
}

export async function buildProjectImportCatalog(
  sources: ReadonlyArray<{
    provider: ProjectImportProvider;
    catalog: NativeProjectImportCatalog;
    providerInstanceId?: ProviderInstanceId;
  }>,
  existingProjects: ReadonlyArray<ExistingProject>,
): Promise<ResolvedImportProject[]> {
  const pathCache: ImportPathCache = {
    canonical: new Map(),
    gitWorkspace: new Map(),
  };
  const canonical = cachedLookup((value) => canonicalImportPath(value, pathCache));
  const gitWorkspace = cachedLookup((value) => findImportGitWorkspace(value, pathCache));
  const directoryExists = cachedLookup(importDirectoryExists);
  const existingByRoot = new Map<string, ExistingProject>();
  for (const project of existingProjects) {
    if (
      project.deletedAt !== null ||
      (project.kind && project.kind !== "project") ||
      !isAbsoluteDirectory(project.workspaceRoot)
    )
      continue;
    const root = await availableImportEntry(() => canonical(project.workspaceRoot));
    if (!root) continue;
    // Keep a deterministic existing destination even if an older database contains duplicate roots.
    const identity = importPathIdentity(root);
    if (!existingByRoot.has(identity))
      existingByRoot.set(identity, { ...project, workspaceRoot: root });
  }
  const declaredRoots = new Map<string, { root: string; title: string }>();
  for (const { provider, catalog } of sources) {
    if (provider !== "codex" || !isAbsoluteDirectory(catalog.sourceHome)) continue;
    for (const project of catalog.projects) {
      for (const value of project.roots) {
        if (!isAbsoluteDirectory(value)) continue;
        const root = await availableImportEntry(() => canonical(value));
        if (!root) continue;
        const identity = importPathIdentity(root);
        if (!declaredRoots.has(identity))
          declaredRoots.set(identity, { root, title: project.title });
      }
    }
  }
  const inferenceRoots: IndexedRoot[] = [];
  for (const [identity, project] of existingByRoot) {
    inferenceRoots.push({ root: project.workspaceRoot, identityLength: identity.length });
  }
  for (const [identity, entry] of declaredRoots) {
    inferenceRoots.push({ root: entry.root, identityLength: identity.length });
  }
  const projects = new Map<string, ResolvedImportProject>();
  const importedSessionKeys = new Set<string>();

  const derivedWorkspace = cachedLookup(async (cwd: string): Promise<string> => {
    const git = await gitWorkspace(cwd);
    const existing = mostSpecificIndexedRoot(inferenceRoots, cwd);
    if (!git) return existing ?? cwd;
    // Saved Qooqi and explicitly declared Codex subprojects both outrank Git's root.
    if (existing && contains(git.worktree ?? git.root, existing)) return existing;
    if (git.worktree) {
      const originalCwd = path.join(git.root, path.relative(git.worktree, cwd));
      const originalExisting = mostSpecificIndexedRoot(inferenceRoots, originalCwd);
      if (originalExisting && contains(git.root, originalExisting)) return originalExisting;
    }
    return canonical(git.root);
  });

  const ensureProject = async (root: string, title: string, provider: ProjectImportProvider) => {
    const identity = importPathIdentity(root);
    let project = projects.get(identity);
    if (!project) {
      const existing = existingByRoot.get(identity);
      project = {
        key: projectImportKey("project", identity),
        title: existing?.title ?? declaredRoots.get(identity)?.title ?? title,
        workspaceRoot: root,
        directoryExists: await directoryExists(root),
        existingProjectId: existing?.id ?? null,
        providers: [],
        threads: [],
        lastActiveAt: null,
        worktreeCount: 0,
        suggestedWorkspaceRoot: null,
      };
      projects.set(identity, project);
    }
    if (!project.providers.includes(provider)) project.providers.push(provider);
    return project;
  };

  let sessionCount = 0;
  for (const { provider, catalog, providerInstanceId } of sources) {
    if (!isAbsoluteDirectory(catalog.sourceHome)) continue;
    const sourceHome = await canonical(catalog.sourceHome);
    const sourceProjects = new Map<
      string,
      { title: string; roots: IndexedRoot[]; hasUnavailableRoot: boolean }
    >();
    for (const sourceProject of catalog.projects) {
      const roots = new Map<string, IndexedRoot>();
      let hasUnavailableRoot = false;
      for (const sourceRoot of sourceProject.roots) {
        if (!isAbsoluteDirectory(sourceRoot)) continue;
        const physicalRoot = await availableImportEntry(() => canonical(sourceRoot));
        if (!physicalRoot) {
          hasUnavailableRoot = true;
          continue;
        }
        // Claude has no native project IDs: its discovery groups are cwd hints.
        const root =
          provider === "claudeAgent"
            ? await availableImportEntry(() => derivedWorkspace(physicalRoot))
            : physicalRoot;
        if (!root) {
          hasUnavailableRoot = true;
          continue;
        }
        const project = await availableImportEntry(() =>
          ensureProject(
            root,
            provider === "claudeAgent"
              ? path.basename(root) || sourceProject.title
              : sourceProject.title,
            provider,
          ),
        );
        if (!project) {
          hasUnavailableRoot = true;
          continue;
        }
        const rootIdentity = importPathIdentity(root);
        roots.set(rootIdentity, { root, identityLength: rootIdentity.length });
      }
      sourceProjects.set(sourceProject.id, {
        title: sourceProject.title,
        roots: [...roots.values()],
        hasUnavailableRoot,
      });
    }

    for (const session of catalog.sessions) {
      if (++sessionCount % 128 === 0) await setImmediate();
      if (!session.id.trim() || !isAbsoluteDirectory(session.cwd)) continue;
      const key = projectImportKey(provider, sourceHome, session.id);
      if (importedSessionKeys.has(key)) continue;
      const cwd = await availableImportEntry(() => canonical(session.cwd));
      if (!cwd) continue;
      const sourceProject =
        provider === "codex" && session.projectId
          ? sourceProjects.get(session.projectId)
          : undefined;
      let root: string | undefined;
      if (sourceProject?.roots.length === 1 && !sourceProject.hasUnavailableRoot) {
        // Explicit assignment survives even after a temporary worktree has been deleted.
        root = sourceProject.roots[0]!.root;
      } else if (sourceProject?.roots.length) {
        root = mostSpecificIndexedRoot(sourceProject.roots, cwd);
        if (!root) {
          const git = await availableImportEntry(() => gitWorkspace(cwd));
          if (git === undefined) continue;
          if (git?.worktree) {
            const originalCwd = path.join(git.root, path.relative(git.worktree, cwd));
            root = mostSpecificIndexedRoot(sourceProject.roots, originalCwd);
          }
        }
      }
      const assigned = root !== undefined;
      if (!root) root = await availableImportEntry(() => derivedWorkspace(cwd));
      if (!root) continue;
      const title = assigned ? sourceProject!.title : path.basename(root) || root;
      const project = await availableImportEntry(() => ensureProject(root, title, provider));
      if (!project) continue;
      project.threads.push({
        ...session,
        key,
        provider,
        ...(providerInstanceId !== undefined ? { providerInstanceId } : {}),
        sourceHome,
      });
      importedSessionKeys.add(key);
    }
  }

  // Known parent folders a moved project may sit inside: saved Qooqi projects and
  // discovered projects whose folder still exists. Deduplicate parents once so
  // missing projects do not repeatedly probe the same directory.
  const knownParentDirsByIdentity = new Map<string, string>();
  const addKnownParentDir = (workspaceRoot: string) => {
    const parent = path.dirname(workspaceRoot);
    const parentIdentity = importPathIdentity(parent);
    if (!knownParentDirsByIdentity.has(parentIdentity)) {
      knownParentDirsByIdentity.set(parentIdentity, parent);
    }
  };
  for (const project of existingByRoot.values()) addKnownParentDir(project.workspaceRoot);
  for (const project of projects.values()) {
    if (project.directoryExists) addKnownParentDir(project.workspaceRoot);
  }
  const knownParentDirs = [...knownParentDirsByIdentity.values()];

  for (const project of projects.values()) {
    project.providers = project.providers.toSorted();
    project.threads = project.threads.toSorted(compareImportThreads);
    project.lastActiveAt = project.threads[0]?.updatedAt ?? null;
    const worktrees = new Set<string>();
    const seenCwds = new Set<string>();
    for (const thread of project.threads) {
      if (seenCwds.has(thread.cwd)) continue;
      seenCwds.add(thread.cwd);
      const git = await availableImportEntry(() =>
        canonical(thread.cwd).then((physical) => gitWorkspace(physical)),
      );
      if (git?.worktree) worktrees.add(importPathIdentity(git.worktree));
    }
    project.worktreeCount = worktrees.size;
    if (!project.directoryExists) {
      project.suggestedWorkspaceRoot = await suggestMovedWorkspaceRoot(
        project.workspaceRoot,
        knownParentDirs,
        directoryExists,
      );
    }
  }
  return [...projects.values()].toSorted(
    (left, right) =>
      compareIsoOrLocale(right.lastActiveAt ?? "", left.lastActiveAt ?? "") ||
      left.title.localeCompare(right.title) ||
      compareKeyOrLocale(left.key, right.key),
  );
}

const ISO_UTC_MS_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const LOWER_HEX_OR_ALNUM_PATTERN = /^[0-9a-z]+$/;

function compareIsoOrLocale(left: string, right: string): number {
  if (left === right) return 0;
  if (ISO_UTC_MS_PATTERN.test(left) && ISO_UTC_MS_PATTERN.test(right)) {
    return left < right ? -1 : 1;
  }
  return left.localeCompare(right);
}

function compareKeyOrLocale(left: string, right: string): number {
  if (left === right) return 0;
  // Digits sort before lowercase ASCII letters in UCA and all standard locales.
  if (LOWER_HEX_OR_ALNUM_PATTERN.test(left) && LOWER_HEX_OR_ALNUM_PATTERN.test(right)) {
    return left < right ? -1 : 1;
  }
  return left.localeCompare(right);
}

/** Newest first, then by key for a stable page boundary. */
export function compareImportThreads(
  left: { readonly updatedAt: string; readonly key: string },
  right: { readonly updatedAt: string; readonly key: string },
): number {
  return (
    compareIsoOrLocale(right.updatedAt, left.updatedAt) || compareKeyOrLocale(left.key, right.key)
  );
}

// Never guess beyond one same-named sibling of a known folder: two candidates
// are ambiguous and yield no suggestion.
async function suggestMovedWorkspaceRoot(
  missingRoot: string,
  knownParentDirs: ReadonlyArray<string>,
  directoryExists: (value: string) => Promise<boolean>,
): Promise<string | null> {
  const name = path.basename(missingRoot);
  if (!name) return null;
  const missingIdentity = importPathIdentity(missingRoot);
  const candidates = new Map<string, string>();
  for (const parentDir of knownParentDirs) {
    const candidate = path.join(parentDir, name);
    const identity = importPathIdentity(candidate);
    if (identity === missingIdentity || candidates.has(identity)) continue;
    if (await availableImportEntry(() => directoryExists(candidate))) {
      candidates.set(identity, candidate);
      if (candidates.size > 1) return null;
    }
  }
  return candidates.size === 1 ? [...candidates.values()][0]! : null;
}
