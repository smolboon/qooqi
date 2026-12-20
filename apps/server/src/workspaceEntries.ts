import fs from "node:fs/promises";
import type { Dirent } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runProcess } from "./processRunner";

import {
  FilesystemBrowseInput,
  FilesystemBrowseResult,
  FilesystemCreateFolderInput,
  FILESYSTEM_PATH_MAX_LENGTH,
  ProjectDiscoverScriptsInput,
  ProjectDiscoverScriptsResult,
  ProjectDirectoryEntry,
  ProjectDiscoveredScriptTarget,
  ProjectFileSystemEntry,
  ProjectListDirectoriesInput,
  ProjectListDirectoriesResult,
  ProjectEntry,
  ProjectLocalSearchEntry,
  ProjectPrewarmSearchIndexInput,
  ProjectPrewarmSearchIndexResult,
  ProjectResolveWorkspaceFileReferencesInput,
  ProjectResolveWorkspaceFileReferencesResult,
  ProjectResolveEntryInput,
  ProjectResolveEntryResult,
  ProjectSearchContentInput,
  ProjectSearchContentResult,
  ProjectSearchEntriesInput,
  ProjectSearchEntriesResult,
  ProjectSearchLocalEntriesInput,
  ProjectSearchLocalEntriesResult,
  PROJECT_SEARCH_CONTENT_MAX_LIMIT,
  PROJECT_SEARCH_CONTENT_MAX_LINE_LENGTH,
  PROJECT_SEARCH_CONTENT_MIN_QUERY_LENGTH,
} from "@qooqi/contracts";
import {
  isExplicitRelativePath,
  isWindowsAbsolutePath,
  isWorkspaceRelativePathSafe,
} from "@qooqi/shared/path";
import { normalizeProjectDirectoryName } from "@qooqi/shared/projectDirectoryName";
import { normalizeWorkspaceEntrySearchQuery } from "@qooqi/shared/searchQuery";
import { isContainedPath, resolveRealPathWithinRoot } from "./workspace/realPathContainment";

const WORKSPACE_CACHE_TTL_MS = 15_000;
const WORKSPACE_CACHE_MAX_KEYS = 4;
const MAX_WORKSPACE_INDEX_GENERATIONS = 256;
const compareWorkspaceText = new Intl.Collator().compare;
const WORKSPACE_INDEX_MAX_ENTRIES = 25_000;
const WORKSPACE_SCAN_READDIR_CONCURRENCY = 32;
const PROJECT_SCRIPT_DISCOVERY_DEFAULT_DEPTH = 2;
const PROJECT_PACKAGE_JSON_MAX_BYTES = 1024 * 1024;
const PROJECT_PACKAGE_SCAN_MAX_TARGETS = 80;
const PROJECT_PACKAGE_SCAN_READDIR_CONCURRENCY = 16;
const GIT_CHECK_IGNORE_MAX_STDIN_BYTES = 256 * 1024;
const WORKSPACE_GIT_HARDENED_CONFIG_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
] as const;
const IGNORED_DIRECTORY_NAMES = new Set([
  ".git",
  ".convex",
  "node_modules",
  ".next",
  ".turbo",
  "dist",
  "build",
  "out",
  ".cache",
]);

interface WorkspaceIndex {
  scannedAt: number;
  entries: SearchableWorkspaceEntry[];
  truncated: boolean;
  filesSorted: boolean;
}

export interface SearchableWorkspaceEntry extends ProjectEntry {
  normalizedPath: string;
  normalizedName: string;
  /** Number of path segments; used to break score ties towards shallower entries. */
  depth: number;
}

interface RankedWorkspaceEntry {
  entry: SearchableWorkspaceEntry;
  score: number;
}

const workspaceIndexCache = new Map<string, WorkspaceIndex>();
const inFlightWorkspaceIndexBuilds = new Map<string, Promise<WorkspaceIndex>>();

function toPosixPath(input: string): string {
  // On POSIX the split/join is an identity copy; skip it for every scanned path.
  return path.sep === "/" ? input : input.split(path.sep).join("/");
}

function parentPathOf(input: string): string | undefined {
  const separatorIndex = input.lastIndexOf("/");
  if (separatorIndex === -1) {
    return undefined;
  }
  return input.slice(0, separatorIndex);
}

// Builds the indexed entry in one object literal (same key order as spreading a
// `{ path, kind, parentPath }` ProjectEntry) and derives depth and basename
// from a single pass over the lowercased path.
function makeSearchableWorkspaceEntry(
  entryPath: string,
  kind: ProjectEntry["kind"],
): SearchableWorkspaceEntry {
  const normalizedPath = entryPath.toLowerCase();
  let depth = 1;
  let lastSeparatorIndex = -1;
  for (let index = 0; index < normalizedPath.length; index += 1) {
    if (normalizedPath.charCodeAt(index) === 47 /* "/" */) {
      depth += 1;
      lastSeparatorIndex = index;
    }
  }
  return {
    path: entryPath,
    kind,
    parentPath: parentPathOf(entryPath),
    normalizedPath,
    normalizedName:
      lastSeparatorIndex === -1 ? normalizedPath : normalizedPath.slice(lastSeparatorIndex + 1),
    depth,
  };
}

// Local filesystem search keeps its own normalizer instead of the shared
// normalizeWorkspaceEntrySearchQuery: here a leading "." is meaningful — it
// switches the walk to include dotfiles — so only mention/path noise is
// stripped ("@" and "/" prefixes plus "./" pairs) while a dotfile prefix
// like ".env" survives.
function normalizeLocalSearchQuery(input: string): string {
  let query = input.trim();
  while (query.startsWith("@") || query.startsWith("/") || query.startsWith("./")) {
    query = query.startsWith("./") ? query.slice(2) : query.slice(1);
  }
  return query.toLowerCase();
}

function scoreSubsequenceMatch(value: string, query: string): number | null {
  const queryLength = query.length;
  if (queryLength === 0) return 0;
  const valueLength = value.length;
  if (valueLength < queryLength) return null;

  // Use V8's fast indexOf for the first character to skip non-matching entries quickly.
  const firstMatchIndex = value.indexOf(query[0]!, 0);
  if (firstMatchIndex === -1 || valueLength - firstMatchIndex < queryLength) {
    return null;
  }
  if (queryLength === 1) {
    return firstMatchIndex * 2 + Math.min(64, valueLength - 1);
  }

  let queryIndex = 1;
  let previousMatchIndex = firstMatchIndex;
  let gapPenalty = 0;
  let targetCode = query.charCodeAt(1);

  for (let valueIndex = firstMatchIndex + 1; valueIndex < valueLength; valueIndex += 1) {
    if (value.charCodeAt(valueIndex) !== targetCode) {
      if (valueLength - valueIndex - 1 < queryLength - queryIndex) {
        return null;
      }
      continue;
    }

    gapPenalty += valueIndex - previousMatchIndex - 1;
    previousMatchIndex = valueIndex;
    queryIndex += 1;
    if (queryIndex === queryLength) {
      const spanPenalty = valueIndex - firstMatchIndex + 1 - queryLength;
      const lengthPenalty = Math.min(64, valueLength - queryLength);
      return firstMatchIndex * 2 + gapPenalty * 3 + spanPenalty + lengthPenalty;
    }
    targetCode = query.charCodeAt(queryIndex);
  }

  return null;
}

function scoreEntry(
  entry: SearchableWorkspaceEntry,
  query: string,
  slashQuery = query ? `/${query}` : "",
  maxScore = Number.POSITIVE_INFINITY,
): number | null {
  if (!query) {
    return entry.kind === "directory" ? 0 : 1;
  }

  const { normalizedPath, normalizedName } = entry;

  // Every match on the entry's own name outranks every match that only exists in
  // its ancestry. A single matching directory ("central-icons-fill") otherwise
  // promotes each of its thousands of children to the same score, burying the
  // handful of entries the user actually named.
  if (normalizedName === query) return 0;
  if (normalizedPath === query) return 1;
  if (normalizedName.startsWith(query)) return 2;
  if (normalizedName.includes(query)) return 3;
  if (maxScore < 100) return null;

  const nameFuzzyScore = scoreSubsequenceMatch(normalizedName, query);
  if (nameFuzzyScore !== null) {
    const score = 100 + nameFuzzyScore;
    return score <= maxScore ? score : null;
  }
  if (maxScore < 1000) return null;

  if (normalizedPath.startsWith(query)) return 1000;
  if (normalizedPath.includes(slashQuery)) return 1001;
  if (normalizedPath.includes(query)) return 1002;
  if (maxScore < 1100) return null;

  const pathFuzzyScore = scoreSubsequenceMatch(normalizedPath, query);
  if (pathFuzzyScore !== null) {
    const score = 1100 + pathFuzzyScore;
    return score <= maxScore ? score : null;
  }

  return null;
}

function compareRankedWorkspaceEntries(
  left: RankedWorkspaceEntry,
  right: RankedWorkspaceEntry,
): number {
  const scoreDelta = left.score - right.score;
  if (scoreDelta !== 0) return scoreDelta;
  // Equally scored entries: surface the shallower one first, so a top-level hit
  // never sits below a deeply nested namesake, then fall back to a stable order.
  const depthDelta = left.entry.depth - right.entry.depth;
  if (depthDelta !== 0) return depthDelta;
  return compareWorkspaceText(left.entry.path, right.entry.path);
}

function findInsertionIndex(
  rankedEntries: RankedWorkspaceEntry[],
  candidate: RankedWorkspaceEntry,
): number {
  let low = 0;
  let high = rankedEntries.length;

  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const current = rankedEntries[middle];
    if (!current) {
      break;
    }

    if (compareRankedWorkspaceEntries(candidate, current) < 0) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }

  return low;
}

function insertRankedEntry(
  rankedEntries: RankedWorkspaceEntry[],
  entry: SearchableWorkspaceEntry,
  score: number,
  limit: number,
): void {
  if (limit <= 0) {
    return;
  }

  // O(1) fast-reject when the top-K buffer is already full and the candidate
  // cannot beat the current worst kept entry (avoids wrapper allocation,
  // binary search, and localeCompare).
  if (rankedEntries.length >= limit) {
    const worst = rankedEntries[limit - 1]!;
    if (score > worst.score) return;
    if (score === worst.score) {
      if (entry.depth > worst.entry.depth) return;
      if (
        entry.depth === worst.entry.depth &&
        compareWorkspaceText(entry.path, worst.entry.path) >= 0
      ) {
        return;
      }
    }
  }

  const candidate: RankedWorkspaceEntry = { entry, score };
  const insertionIndex = findInsertionIndex(rankedEntries, candidate);
  if (rankedEntries.length < limit) {
    rankedEntries.splice(insertionIndex, 0, candidate);
    return;
  }

  if (insertionIndex >= limit) {
    return;
  }

  rankedEntries.splice(insertionIndex, 0, candidate);
  rankedEntries.pop();
}

function isPathInIgnoredDirectory(relativePath: string): boolean {
  // First segment without splitting the whole path into an array.
  const separatorIndex = relativePath.indexOf("/");
  const firstSegment = separatorIndex === -1 ? relativePath : relativePath.slice(0, separatorIndex);
  if (!firstSegment) return false;
  return IGNORED_DIRECTORY_NAMES.has(firstSegment);
}

type ProjectPackageManager = "bun" | "pnpm" | "yarn" | "npm";

const PROJECT_PACKAGE_MANAGER_LOCKFILES: ReadonlyArray<{
  readonly manager: ProjectPackageManager;
  readonly filenames: readonly string[];
}> = [
  { manager: "bun", filenames: ["bun.lock", "bun.lockb"] },
  { manager: "pnpm", filenames: ["pnpm-lock.yaml"] },
  { manager: "yarn", filenames: ["yarn.lock"] },
  { manager: "npm", filenames: ["package-lock.json", "npm-shrinkwrap.json"] },
];

function normalizeDiscoveryDepth(input: ProjectDiscoverScriptsInput): number {
  const rawDepth = input.depth ?? PROJECT_SCRIPT_DISCOVERY_DEFAULT_DEPTH;
  return Math.max(0, Math.min(3, Math.floor(rawDepth)));
}

async function pathExists(absolutePath: string): Promise<boolean> {
  try {
    await fs.access(absolutePath);
    return true;
  } catch {
    return false;
  }
}

async function detectPackageManager(packageDir: string): Promise<ProjectPackageManager> {
  for (const candidate of PROJECT_PACKAGE_MANAGER_LOCKFILES) {
    for (const filename of candidate.filenames) {
      if (await pathExists(path.join(packageDir, filename))) {
        return candidate.manager;
      }
    }
  }
  return "npm";
}

function commandForPackageScript(manager: ProjectPackageManager, scriptName: string): string {
  if (manager === "yarn") {
    return `yarn ${scriptName}`;
  }
  return `${manager} run ${scriptName}`;
}

async function collectPackageJsonCandidates(
  cwd: string,
  maxDepth: number,
): Promise<Array<{ absoluteDir: string; relativePath: string }>> {
  const candidates: Array<{ absoluteDir: string; relativePath: string }> = [];
  let pendingDirectories: Array<{ absoluteDir: string; relativePath: string; depth: number }> = [
    { absoluteDir: cwd, relativePath: "", depth: 0 },
  ];

  while (pendingDirectories.length > 0 && candidates.length < PROJECT_PACKAGE_SCAN_MAX_TARGETS) {
    const currentDirectories = pendingDirectories;
    pendingDirectories = [];

    const directoryEntries = await mapWithConcurrency(
      currentDirectories,
      PROJECT_PACKAGE_SCAN_READDIR_CONCURRENCY,
      async (directory) => {
        try {
          const dirents = await fs.readdir(directory.absoluteDir, { withFileTypes: true });
          return { directory, dirents };
        } catch {
          return { directory, dirents: null };
        }
      },
    );

    for (const { directory, dirents } of directoryEntries) {
      if (!dirents) {
        continue;
      }
      if (dirents.some((dirent) => dirent.isFile() && dirent.name === "package.json")) {
        candidates.push({
          absoluteDir: directory.absoluteDir,
          relativePath: directory.relativePath,
        });
        if (candidates.length >= PROJECT_PACKAGE_SCAN_MAX_TARGETS) {
          break;
        }
      }
      if (directory.depth >= maxDepth) {
        continue;
      }
      for (const dirent of dirents.toSorted((left, right) =>
        compareWorkspaceText(left.name, right.name),
      )) {
        if (!dirent.isDirectory() || IGNORED_DIRECTORY_NAMES.has(dirent.name)) {
          continue;
        }
        if (dirent.name === "." || dirent.name === "..") {
          continue;
        }
        const childRelativePath = toPosixPath(
          directory.relativePath ? path.join(directory.relativePath, dirent.name) : dirent.name,
        );
        if (isPathInIgnoredDirectory(childRelativePath)) {
          continue;
        }
        pendingDirectories.push({
          absoluteDir: path.join(directory.absoluteDir, dirent.name),
          relativePath: childRelativePath,
          depth: directory.depth + 1,
        });
      }
    }
  }

  return candidates;
}

async function readDiscoveredPackageTarget(input: {
  cwd: string;
  relativePath: string;
}): Promise<ProjectDiscoveredScriptTarget | null> {
  const packageJsonPath = path.join(input.cwd, "package.json");
  const stats = await fs.stat(packageJsonPath).catch(() => null);
  if (!stats?.isFile() || stats.size > PROJECT_PACKAGE_JSON_MAX_BYTES) {
    return null;
  }

  const packageJsonText = await fs.readFile(packageJsonPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(packageJsonText);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== "object") {
    return null;
  }
  const packageRecord = parsed as Record<string, unknown>;
  const rawScripts = packageRecord.scripts;
  if (!rawScripts || typeof rawScripts !== "object" || Array.isArray(rawScripts)) {
    return null;
  }

  const manager = await detectPackageManager(input.cwd);
  const scripts = Object.entries(rawScripts)
    .flatMap(([name, command]) =>
      typeof command === "string" && name.trim().length > 0 && command.trim().length > 0
        ? [
            {
              name: name.trim(),
              command: commandForPackageScript(manager, name.trim()),
            },
          ]
        : [],
    )
    .toSorted((left, right) => compareWorkspaceText(left.name, right.name));
  if (scripts.length === 0) {
    return null;
  }

  const packageName =
    typeof packageRecord.name === "string" && packageRecord.name.trim().length > 0
      ? packageRecord.name.trim()
      : null;

  return {
    cwd: input.cwd,
    relativePath: input.relativePath,
    packageJsonPath,
    ...(packageName ? { packageName } : {}),
    scripts,
  };
}

function splitNullSeparatedPaths(input: string, truncated: boolean): string[] {
  const parts = input.split("\0");
  if (parts.length === 0) return [];

  // If output was truncated, the final token can be partial.
  if (truncated && parts[parts.length - 1]?.length) {
    parts.pop();
  }

  return parts.filter((value) => value.length > 0);
}

function directoryAncestorsOf(relativePath: string): string[] {
  const segments = relativePath.split("/").filter((segment) => segment.length > 0);
  if (segments.length <= 1) return [];
  const directories: string[] = [];
  for (let index = 1; index < segments.length; index += 1) {
    directories.push(segments.slice(0, index).join("/"));
  }
  return directories;
}

/**
 * Adds every non-ignored directory ancestor of each file to one set. Same set
 * as `directoryAncestorsOf` per file, but well-formed paths walk their own
 * separators from the deepest ancestor up and stop at the first one already
 * present: whenever a directory is added, all of its ancestors are added too,
 * so sibling files cost O(1) set probes instead of O(depth²) re-joins.
 */
export function collectWorkspaceDirectoryAncestors(filePaths: Iterable<string>): Set<string> {
  const directorySet = new Set<string>();
  for (const filePath of filePaths) {
    if (filePath.startsWith("/") || filePath.endsWith("/") || filePath.includes("//")) {
      // Empty segments are collapsed by the general path; keep its exact output.
      for (const directoryPath of directoryAncestorsOf(filePath)) {
        if (!isPathInIgnoredDirectory(directoryPath)) {
          directorySet.add(directoryPath);
        }
      }
      continue;
    }
    let separatorIndex = filePath.lastIndexOf("/");
    while (separatorIndex > 0) {
      const directoryPath = filePath.slice(0, separatorIndex);
      // Every ancestor shares the first segment, so an ignored ancestor means
      // all shallower ones are ignored as well.
      if (directorySet.has(directoryPath) || isPathInIgnoredDirectory(directoryPath)) break;
      directorySet.add(directoryPath);
      separatorIndex = filePath.lastIndexOf("/", separatorIndex - 1);
    }
  }
  return directorySet;
}

async function mapWithConcurrency<TInput, TOutput>(
  items: readonly TInput[],
  concurrency: number,
  mapper: (item: TInput, index: number) => Promise<TOutput>,
): Promise<TOutput[]> {
  if (items.length === 0) {
    return [];
  }

  const boundedConcurrency = Math.max(1, Math.min(concurrency, items.length));
  const results = Array.from({ length: items.length }) as TOutput[];
  let nextIndex = 0;

  const workers = Array.from({ length: boundedConcurrency }, async () => {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await mapper(items[currentIndex] as TInput, currentIndex);
    }
  });

  await Promise.all(workers);
  return results;
}

async function isInsideGitWorkTree(cwd: string): Promise<boolean> {
  const insideWorkTree = await runProcess("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd,
    allowNonZeroExit: true,
    timeoutMs: 5_000,
    maxBufferBytes: 4_096,
  }).catch(() => null);
  return Boolean(
    insideWorkTree && insideWorkTree.code === 0 && insideWorkTree.stdout.trim() === "true",
  );
}

async function filterGitIgnoredPaths(cwd: string, relativePaths: string[]): Promise<string[]> {
  if (relativePaths.length === 0) {
    return relativePaths;
  }

  const ignoredPaths = new Set<string>();
  let chunk: string[] = [];
  let chunkBytes = 0;

  const flushChunk = async (): Promise<boolean> => {
    if (chunk.length === 0) {
      return true;
    }

    const checkIgnore = await runProcess(
      "git",
      [...WORKSPACE_GIT_HARDENED_CONFIG_ARGS, "check-ignore", "--no-index", "-z", "--stdin"],
      {
        cwd,
        allowNonZeroExit: true,
        timeoutMs: 20_000,
        maxBufferBytes: 16 * 1024 * 1024,
        outputMode: "truncate",
        stdin: `${chunk.join("\0")}\0`,
      },
    ).catch(() => null);
    chunk = [];
    chunkBytes = 0;

    if (!checkIgnore) {
      return false;
    }

    // git-check-ignore exits with 1 when no paths match.
    if (checkIgnore.code !== 0 && checkIgnore.code !== 1) {
      return false;
    }

    const matchedIgnoredPaths = splitNullSeparatedPaths(
      checkIgnore.stdout,
      Boolean(checkIgnore.stdoutTruncated),
    );
    for (const ignoredPath of matchedIgnoredPaths) {
      ignoredPaths.add(ignoredPath);
    }
    return true;
  };

  for (const relativePath of relativePaths) {
    const relativePathBytes = Buffer.byteLength(relativePath) + 1;
    if (
      chunk.length > 0 &&
      chunkBytes + relativePathBytes > GIT_CHECK_IGNORE_MAX_STDIN_BYTES &&
      !(await flushChunk())
    ) {
      return relativePaths;
    }

    chunk.push(relativePath);
    chunkBytes += relativePathBytes;

    if (chunkBytes >= GIT_CHECK_IGNORE_MAX_STDIN_BYTES && !(await flushChunk())) {
      return relativePaths;
    }
  }

  if (!(await flushChunk())) {
    return relativePaths;
  }

  if (ignoredPaths.size === 0) {
    return relativePaths;
  }

  return relativePaths.filter((relativePath) => !ignoredPaths.has(relativePath));
}

async function buildWorkspaceIndexFromGit(cwd: string): Promise<WorkspaceIndex | null> {
  if (!(await isInsideGitWorkTree(cwd))) {
    return null;
  }

  // `--cached` keeps listing tracked files that were deleted from disk but not
  // staged (e.g. an agent's `rm`), so they would show up in search and open to
  // ENOENT. Run both `git ls-files` queries concurrently to halve subprocess latency.
  const [listedFiles, deletedFiles] = await Promise.all([
    runProcess(
      "git",
      [
        ...WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
        "-z",
      ],
      {
        cwd,
        allowNonZeroExit: true,
        timeoutMs: 20_000,
        maxBufferBytes: 16 * 1024 * 1024,
        outputMode: "truncate",
      },
    ).catch(() => null),
    runProcess("git", [...WORKSPACE_GIT_HARDENED_CONFIG_ARGS, "ls-files", "--deleted", "-z"], {
      cwd,
      allowNonZeroExit: true,
      timeoutMs: 20_000,
      maxBufferBytes: 16 * 1024 * 1024,
      outputMode: "truncate",
    }).catch(() => null),
  ]);
  if (!listedFiles || listedFiles.code !== 0) {
    return null;
  }
  if (!deletedFiles || deletedFiles.code !== 0 || deletedFiles.stdoutTruncated) {
    return null;
  }
  const deletedPaths = new Set(splitNullSeparatedPaths(deletedFiles.stdout, false));

  const listedPaths: string[] = [];
  for (const listedPath of splitNullSeparatedPaths(
    listedFiles.stdout,
    Boolean(listedFiles.stdoutTruncated),
  )) {
    if (deletedPaths.has(listedPath)) continue;
    const posixPath = toPosixPath(listedPath);
    if (posixPath.length > 0 && !isPathInIgnoredDirectory(posixPath)) {
      listedPaths.push(posixPath);
    }
  }
  const filePaths = await filterGitIgnoredPaths(cwd, listedPaths);
  const { entries, entryCount } = buildGitWorkspaceIndexEntries(filePaths);
  return {
    scannedAt: Date.now(),
    entries,
    truncated: Boolean(listedFiles.stdoutTruncated) || entryCount > WORKSPACE_INDEX_MAX_ENTRIES,
    filesSorted: true,
  };
}

/**
 * Sorted directories first, then sorted unique files, capped at the index
 * limit. Entries past the cap are counted but never materialized.
 */
export function buildGitWorkspaceIndexEntries(
  filePaths: readonly string[],
  maxEntries = WORKSPACE_INDEX_MAX_ENTRIES,
): { entries: SearchableWorkspaceEntry[]; entryCount: number } {
  const sortedDirectories = [...collectWorkspaceDirectoryAncestors(filePaths)].toSorted(
    compareWorkspaceText,
  );
  const sortedFiles = [...new Set(filePaths)].toSorted(compareWorkspaceText);
  const entryCount = sortedDirectories.length + sortedFiles.length;
  const entries: SearchableWorkspaceEntry[] = [];
  for (const directoryPath of sortedDirectories) {
    if (entries.length >= maxEntries) break;
    entries.push(makeSearchableWorkspaceEntry(directoryPath, "directory"));
  }
  for (const filePath of sortedFiles) {
    if (entries.length >= maxEntries) break;
    entries.push(makeSearchableWorkspaceEntry(filePath, "file"));
  }
  return { entries, entryCount };
}

async function buildWorkspaceIndex(cwd: string): Promise<WorkspaceIndex> {
  const gitIndexed = await buildWorkspaceIndexFromGit(cwd);
  if (gitIndexed) {
    return gitIndexed;
  }
  const shouldFilterWithGitIgnore = await isInsideGitWorkTree(cwd);

  let pendingDirectories: string[] = [""];
  const entries: SearchableWorkspaceEntry[] = [];
  let truncated = false;

  while (pendingDirectories.length > 0 && !truncated) {
    const currentDirectories = pendingDirectories;
    pendingDirectories = [];
    const directoryEntries = await mapWithConcurrency(
      currentDirectories,
      WORKSPACE_SCAN_READDIR_CONCURRENCY,
      async (relativeDir) => {
        const absoluteDir = relativeDir ? path.join(cwd, relativeDir) : cwd;
        try {
          const dirents = await fs.readdir(absoluteDir, { withFileTypes: true });
          return { relativeDir, dirents };
        } catch (error) {
          if (!relativeDir) {
            throw new Error(
              `Unable to scan workspace entries at '${cwd}': ${error instanceof Error ? error.message : "unknown error"}`,
              { cause: error },
            );
          }
          return { relativeDir, dirents: null };
        }
      },
    );

    const candidateEntriesByDirectory = directoryEntries.map((directoryEntry) => {
      const { relativeDir, dirents } = directoryEntry;
      if (!dirents) return [] as Array<{ dirent: Dirent; relativePath: string }>;

      dirents.sort((left, right) => compareWorkspaceText(left.name, right.name));
      const candidates: Array<{ dirent: Dirent; relativePath: string }> = [];
      for (const dirent of dirents) {
        if (!dirent.name || dirent.name === "." || dirent.name === "..") {
          continue;
        }
        if (dirent.isDirectory() && IGNORED_DIRECTORY_NAMES.has(dirent.name)) {
          continue;
        }
        if (!dirent.isDirectory() && !dirent.isFile()) {
          continue;
        }

        const relativePath = toPosixPath(
          relativeDir ? path.join(relativeDir, dirent.name) : dirent.name,
        );
        if (isPathInIgnoredDirectory(relativePath)) {
          continue;
        }
        candidates.push({ dirent, relativePath });
      }
      return candidates;
    });

    const candidatePaths = candidateEntriesByDirectory.flatMap((candidateEntries) =>
      candidateEntries.map((entry) => entry.relativePath),
    );
    const allowedPathSet = shouldFilterWithGitIgnore
      ? new Set(await filterGitIgnoredPaths(cwd, candidatePaths))
      : null;

    for (const candidateEntries of candidateEntriesByDirectory) {
      for (const candidate of candidateEntries) {
        if (allowedPathSet && !allowedPathSet.has(candidate.relativePath)) {
          continue;
        }

        const entry = makeSearchableWorkspaceEntry(
          candidate.relativePath,
          candidate.dirent.isDirectory() ? "directory" : "file",
        );
        entries.push(entry);

        if (candidate.dirent.isDirectory()) {
          pendingDirectories.push(candidate.relativePath);
        }

        if (entries.length >= WORKSPACE_INDEX_MAX_ENTRIES) {
          truncated = true;
          break;
        }
      }

      if (truncated) {
        break;
      }
    }
  }

  return {
    scannedAt: Date.now(),
    entries,
    truncated,
    filesSorted: false,
  };
}

// Bumped on every invalidation so a build that STARTED before the
// invalidation can never re-populate the cache with a pre-invalidation
// snapshot when it completes. Bounded to avoid unbounded growth over transient cwds.
const workspaceIndexGenerations = new Map<string, number>();

async function getWorkspaceIndex(cwd: string): Promise<WorkspaceIndex> {
  const cached = workspaceIndexCache.get(cwd);
  if (cached && Date.now() - cached.scannedAt < WORKSPACE_CACHE_TTL_MS) {
    workspaceIndexCache.delete(cwd);
    workspaceIndexCache.set(cwd, cached);
    return cached;
  }

  const inFlight = inFlightWorkspaceIndexBuilds.get(cwd);
  if (inFlight) {
    return inFlight;
  }

  const generation = workspaceIndexGenerations.get(cwd) ?? 0;
  const nextPromise = buildWorkspaceIndex(cwd)
    .then((next) => {
      if ((workspaceIndexGenerations.get(cwd) ?? 0) === generation) {
        workspaceIndexCache.delete(cwd);
        workspaceIndexCache.set(cwd, next);
        while (workspaceIndexCache.size > WORKSPACE_CACHE_MAX_KEYS) {
          const oldestKey = workspaceIndexCache.keys().next().value;
          if (!oldestKey) break;
          workspaceIndexCache.delete(oldestKey);
        }
      }
      return next;
    })
    .finally(() => {
      // Only clear our own registration: an invalidation may have replaced it
      // with a newer in-flight build, which must stay awaitable.
      if (inFlightWorkspaceIndexBuilds.get(cwd) === nextPromise) {
        inFlightWorkspaceIndexBuilds.delete(cwd);
      }
    });
  inFlightWorkspaceIndexBuilds.set(cwd, nextPromise);
  return nextPromise;
}

export function clearWorkspaceIndexCache(cwd: string): void {
  workspaceIndexCache.delete(cwd);
  inFlightWorkspaceIndexBuilds.delete(cwd);
  const nextGeneration = (workspaceIndexGenerations.get(cwd) ?? 0) + 1;
  workspaceIndexGenerations.delete(cwd);
  workspaceIndexGenerations.set(cwd, nextGeneration);
  while (workspaceIndexGenerations.size > MAX_WORKSPACE_INDEX_GENERATIONS) {
    const oldestKey = workspaceIndexGenerations.keys().next().value;
    if (!oldestKey || oldestKey === cwd) break;
    workspaceIndexGenerations.delete(oldestKey);
  }
}

// Kick off the workspace index build without waiting for it. The search
// palette calls this when it opens; getWorkspaceIndex caches the in-flight
// build, so the first real query awaits the same promise instead of paying
// for a cold index scan on the first keystroke.
export function prewarmWorkspaceSearchIndex(
  input: ProjectPrewarmSearchIndexInput,
): ProjectPrewarmSearchIndexResult {
  void getWorkspaceIndex(input.cwd).catch(() => undefined);
  return { started: true };
}

function expandHomePath(input: string): string {
  if (input === "~") {
    return os.homedir();
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}

function resolveBrowseTarget(input: FilesystemBrowseInput): string {
  if (process.platform !== "win32" && isWindowsAbsolutePath(input.partialPath)) {
    throw new Error("Windows-style paths are only supported on Windows.");
  }

  if (!input.cwd && isExplicitRelativePath(input.partialPath)) {
    throw new Error("Relative filesystem browse paths require a current project.");
  }

  return path.resolve(
    input.cwd ? expandHomePath(input.cwd) : "",
    expandHomePath(input.partialPath),
  );
}

/** Picker mutation: one new child of an existing absolute parent, never mkdir -p. */
export async function createWorkspaceFolder({
  parentPath,
  name,
}: FilesystemCreateFolderInput): Promise<string> {
  if (!path.isAbsolute(parentPath) || normalizeProjectDirectoryName(name) !== name) {
    throw new Error("Choose an absolute parent folder and a valid folder name.");
  }
  const fullPath = path.join(parentPath, name);
  if (fullPath.length + 1 > FILESYSTEM_PATH_MAX_LENGTH) {
    throw new Error("The folder path is too long to browse.");
  }
  await fs.mkdir(fullPath);
  return fullPath;
}

export async function browseWorkspaceEntries(
  input: FilesystemBrowseInput,
): Promise<FilesystemBrowseResult> {
  const resolvedInputPath = resolveBrowseTarget(input);
  const endsWithSeparator = /[\\/]$/.test(input.partialPath) || input.partialPath === "~";
  const parentPath = endsWithSeparator ? resolvedInputPath : path.dirname(resolvedInputPath);
  const prefix = endsWithSeparator ? "" : path.basename(resolvedInputPath);

  const dirents = await fs.readdir(parentPath, { withFileTypes: true });

  const showHidden = endsWithSeparator || prefix.startsWith(".");
  const lowerPrefix = prefix.toLowerCase();

  return {
    parentPath,
    entries: dirents
      .filter(
        (dirent) =>
          dirent.isDirectory() &&
          dirent.name.toLowerCase().startsWith(lowerPrefix) &&
          (showHidden || !dirent.name.startsWith(".")),
      )
      .map((dirent) => ({
        name: dirent.name,
        fullPath: path.join(parentPath, dirent.name),
      }))
      .toSorted((left, right) => compareWorkspaceText(left.name, right.name)),
  };
}

/**
 * Pure top-K ranking over a pre-built workspace index. Once the top-K buffer is
 * full and truncation is already established, candidates worse than the current
 * worst kept score are pruned before fuzzy/path scoring.
 */
export function rankWorkspaceEntries(
  entries: readonly SearchableWorkspaceEntry[],
  query: string,
  limit: number,
  kind?: ProjectEntry["kind"],
  indexTruncated = false,
): ProjectSearchEntriesResult {
  const normalizedQuery = normalizeWorkspaceEntrySearchQuery(query);
  const slashQuery = normalizedQuery ? `/${normalizedQuery}` : "";
  const normalizedLimit = Math.max(0, Math.floor(limit));
  if (normalizedLimit === 0 && indexTruncated) {
    return { entries: [], truncated: true };
  }

  const rankedEntries: RankedWorkspaceEntry[] = [];
  let matchedEntryCount = 0;

  for (const entry of entries) {
    if (kind && entry.kind !== kind) {
      continue;
    }

    // Once truncation is already guaranteed and top-K is full, any entry whose
    // score exceeds the current worst kept score can neither enter `rankedEntries`
    // nor flip `truncated`.
    const maxScore =
      normalizedLimit > 0 &&
      rankedEntries.length >= normalizedLimit &&
      (indexTruncated || matchedEntryCount > normalizedLimit)
        ? rankedEntries[normalizedLimit - 1]!.score
        : Number.POSITIVE_INFINITY;

    const score = scoreEntry(entry, normalizedQuery, slashQuery, maxScore);
    if (score === null) {
      continue;
    }

    matchedEntryCount += 1;
    if (normalizedLimit === 0) {
      return { entries: [], truncated: true };
    }
    insertRankedEntry(rankedEntries, entry, score, normalizedLimit);
  }

  return {
    entries: rankedEntries.map((candidate) => candidate.entry),
    truncated: indexTruncated || matchedEntryCount > normalizedLimit,
  };
}

export async function searchWorkspaceEntries(
  input: ProjectSearchEntriesInput,
): Promise<ProjectSearchEntriesResult> {
  const index = await getWorkspaceIndex(input.cwd);
  return rankWorkspaceEntries(index.entries, input.query, input.limit, input.kind, index.truncated);
}

const CONTENT_SEARCH_DEFAULT_LIMIT = 50;
// Bounds shared with the contracts schema so a request the client considers
// valid can never fail schema decode here.
const CONTENT_SEARCH_MAX_LIMIT = PROJECT_SEARCH_CONTENT_MAX_LIMIT;
const CONTENT_SEARCH_MIN_QUERY_LENGTH = PROJECT_SEARCH_CONTENT_MIN_QUERY_LENGTH;
const CONTENT_SEARCH_MAX_FILE_BYTES = 512 * 1024;
const CONTENT_SEARCH_MAX_MATCHES_PER_FILE = 5;
const CONTENT_SEARCH_TIME_BUDGET_MS = 4_000;
const CONTENT_SEARCH_LINE_READ_CONCURRENCY = 24;
const CONTENT_SEARCH_MAX_LINE_LENGTH = PROJECT_SEARCH_CONTENT_MAX_LINE_LENGTH;

// A file is treated as binary when its first 8 KiB contains a null byte.
const CONTENT_SEARCH_BINARY_SNIFF_BYTES = 8 * 1024;

export interface ContentSearchMatch {
  path: string;
  lineNumber: number;
  lineText: string;
}

function buildContentLineText(line: string): string {
  const trimmed = line.trimEnd();
  if (trimmed.length <= CONTENT_SEARCH_MAX_LINE_LENGTH) {
    return trimmed;
  }
  return `${trimmed.slice(0, CONTENT_SEARCH_MAX_LINE_LENGTH - 1)}…`;
}

function encodeAsciiLowerQuery(normalizedQuery: string): Uint8Array | null {
  const length = normalizedQuery.length;
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    const code = normalizedQuery.charCodeAt(index);
    if (code > 0x7f) return null;
    bytes[index] = code;
  }
  return bytes;
}

// Fast-reject pure-ASCII buffers before UTF-8 decoding and `.toLowerCase()`.
// Any byte >= 0x80 immediately defers to the full Unicode string path so
// case-folding edge cases (such as U+0130 or U+212A) stay exact.
function probeAsciiBufferCaseInsensitive(
  buffer: Uint8Array,
  asciiQuery: Uint8Array,
): "match" | "no-match" | "non-ascii" {
  const queryLength = asciiQuery.length;
  const bufferLength = buffer.length;
  if (queryLength === 0 || bufferLength < queryLength) {
    for (let i = 0; i < bufferLength; i += 1) {
      if (buffer[i]! >= 0x80) return "non-ascii";
    }
    return "no-match";
  }
  const firstLower = asciiQuery[0]!;
  const firstUpper = firstLower >= 0x61 && firstLower <= 0x7a ? firstLower - 32 : firstLower;
  const lastStart = bufferLength - queryLength;
  for (let i = 0; i < bufferLength; i += 1) {
    const byte = buffer[i]!;
    if (byte >= 0x80) return "non-ascii";
    if (i <= lastStart && (byte === firstLower || byte === firstUpper)) {
      let matched = true;
      for (let j = 1; j < queryLength; j += 1) {
        const nextByte = buffer[i + j]!;
        if (nextByte >= 0x80) return "non-ascii";
        const lower = nextByte >= 0x41 && nextByte <= 0x5a ? nextByte + 32 : nextByte;
        if (lower !== asciiQuery[j]!) {
          matched = false;
          break;
        }
      }
      if (matched) return "match";
    }
  }
  return "no-match";
}

async function searchFileContent(
  cwd: string,
  realRoot: string,
  relativePath: string,
  normalizedQuery: string,
  asciiQuery: Uint8Array | null,
): Promise<ContentSearchMatch[] | null> {
  const realTarget = await fs.realpath(path.join(cwd, relativePath)).catch(() => null);
  if (!realTarget || !isContainedPath(realRoot, realTarget)) {
    return null;
  }
  let fileHandle: Awaited<ReturnType<typeof fs.open>>;
  try {
    fileHandle = await fs.open(realTarget, "r");
  } catch {
    return null;
  }

  try {
    const stats = await fileHandle.stat();
    if (!stats.isFile() || stats.size === 0 || stats.size > CONTENT_SEARCH_MAX_FILE_BYTES) {
      return null;
    }

    // Read the bounded file in one pre-sized buffer using the size we already
    // stat'd, avoiding fileHandle.readFile()'s redundant internal fstat + chunk
    // concatenation, and sniff its prefix in memory.
    const buffer = Buffer.allocUnsafe(stats.size);
    let bytesRead = 0;
    while (bytesRead < stats.size) {
      const result = await fileHandle.read(buffer, bytesRead, stats.size - bytesRead, bytesRead);
      if (result.bytesRead === 0) break;
      bytesRead += result.bytesRead;
    }
    const contentBuffer = bytesRead === stats.size ? buffer : buffer.subarray(0, bytesRead);
    const sniffEnd = Math.min(contentBuffer.length, CONTENT_SEARCH_BINARY_SNIFF_BYTES);
    if (contentBuffer.subarray(0, sniffEnd).includes(0)) {
      return null;
    }

    if (
      asciiQuery !== null &&
      probeAsciiBufferCaseInsensitive(contentBuffer, asciiQuery) === "no-match"
    ) {
      return [];
    }

    return findContentLineMatches(contentBuffer.toString("utf8"), normalizedQuery, relativePath);
  } catch {
    return null;
  } finally {
    await fileHandle.close().catch(() => undefined);
  }
}

/**
 * First matching lines of one file, as if each `\n`-split line were lowercased
 * and tested on its own. Lowercasing never adds, drops or moves a `\n` (it is
 * neither cased nor case-ignorable, so it also bounds final-sigma context), so
 * line k of the lowercased file is exactly line k lowercased, even when a
 * character changes length (U+0130). That lets one lowercase copy and indexOf
 * find matches without splitting or re-lowercasing every line.
 */
export function findContentLineMatches(
  contents: string,
  normalizedQuery: string,
  relativePath: string,
  maxMatches = CONTENT_SEARCH_MAX_MATCHES_PER_FILE,
): ContentSearchMatch[] {
  const lowerContents = contents.toLowerCase();
  let matchIndex = lowerContents.indexOf(normalizedQuery);
  // A query spanning a newline can never match within a single line.
  if (matchIndex === -1 || normalizedQuery.includes("\n")) {
    return [];
  }
  const matches: ContentSearchMatch[] = [];
  let lineNumber = 1;
  let lowerLineStart = 0;
  let lowerLineEnd = lowerContents.indexOf("\n");
  let lineStart = 0;
  let lineEnd = contents.indexOf("\n");
  while (matchIndex !== -1 && matches.length < maxMatches) {
    // Advance both copies line by line until the line holding the match.
    while (lowerLineEnd !== -1 && lowerLineEnd < matchIndex) {
      lineNumber += 1;
      lowerLineStart = lowerLineEnd + 1;
      lowerLineEnd = lowerContents.indexOf("\n", lowerLineStart);
      lineStart = lineEnd + 1;
      lineEnd = contents.indexOf("\n", lineStart);
    }
    matches.push({
      path: relativePath,
      lineNumber,
      lineText: buildContentLineText(
        contents.slice(lineStart, lineEnd === -1 ? contents.length : lineEnd),
      ),
    });
    if (lowerLineEnd === -1) break;
    matchIndex = lowerContents.indexOf(normalizedQuery, lowerLineEnd + 1);
  }
  return matches;
}

// Grep-style keyword search over the project's tracked workspace files.
// Reuses the workspace index (git ls-files when available) so the file set
// respects .gitignore, then scans file contents with a hard time budget and
// per-file match caps so a query in a large repository stays responsive.
export async function searchWorkspaceContent(
  input: ProjectSearchContentInput,
): Promise<ProjectSearchContentResult> {
  const normalizedQuery = input.query.trim().toLowerCase();
  if (normalizedQuery.length < CONTENT_SEARCH_MIN_QUERY_LENGTH) {
    return { matches: [], truncated: false };
  }

  const limit = Math.max(
    1,
    Math.min(input.limit ?? CONTENT_SEARCH_DEFAULT_LIMIT, CONTENT_SEARCH_MAX_LIMIT),
  );

  const index = await getWorkspaceIndex(input.cwd);
  if (normalizedQuery.includes("\n")) {
    return { matches: [], truncated: index.truncated };
  }
  const realRoot = await fs.realpath(input.cwd).catch(() => null);
  if (!realRoot) {
    return { matches: [], truncated: index.truncated };
  }
  // Scan every indexed file in sorted path order so once the completed prefix
  // has strictly more than `limit` matches, both the top-K results and the
  // `truncated` flag are final and remaining files can be skipped immediately.
  const filePaths: string[] = [];
  for (const entry of index.entries) {
    if (entry.kind === "file") {
      filePaths.push(entry.path);
    }
  }
  if (!index.filesSorted && filePaths.length > 1) {
    filePaths.sort(compareWorkspaceText);
  }

  const asciiQuery = encodeAsciiLowerQuery(normalizedQuery);
  const deadline = Date.now() + CONTENT_SEARCH_TIME_BUDGET_MS;
  const matchesByIndex = new Map<number, ContentSearchMatch[]>();
  const completed = new Uint8Array(filePaths.length);
  let completedPrefixIndex = 0;
  let completedPrefixMatches = 0;
  let totalMatches = 0;
  let scannedFiles = 0;
  let truncated = index.truncated;
  let enoughMatchesFound = false;
  let highestStartedIndex = -1;

  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(CONTENT_SEARCH_LINE_READ_CONCURRENCY, filePaths.length)) },
    async () => {
      while (nextIndex < filePaths.length && !enoughMatchesFound) {
        if (Date.now() > deadline) {
          truncated = true;
          break;
        }
        const currentIndex = nextIndex;
        nextIndex += 1;
        if (currentIndex > highestStartedIndex) {
          highestStartedIndex = currentIndex;
        }
        const fileMatches = await searchFileContent(
          input.cwd,
          realRoot,
          filePaths[currentIndex] as string,
          normalizedQuery,
          asciiQuery,
        );
        scannedFiles += 1;
        completed[currentIndex] = 1;
        if (fileMatches && fileMatches.length > 0) {
          matchesByIndex.set(currentIndex, fileMatches);
          totalMatches += fileMatches.length;
        }
        while (completedPrefixIndex < filePaths.length && completed[completedPrefixIndex] === 1) {
          completedPrefixMatches += matchesByIndex.get(completedPrefixIndex)?.length ?? 0;
          completedPrefixIndex += 1;
        }
        if (completedPrefixMatches > limit) {
          enoughMatchesFound = true;
          break;
        }
      }
    },
  );
  await Promise.all(workers);

  if (Date.now() > deadline) {
    truncated = true;
  }

  const orderedMatches: ContentSearchMatch[] = [];
  for (let i = 0; i <= highestStartedIndex && orderedMatches.length < limit; i += 1) {
    const fileMatches = matchesByIndex.get(i);
    if (!fileMatches) continue;
    for (const match of fileMatches) {
      orderedMatches.push(match);
      if (orderedMatches.length >= limit) break;
    }
  }

  return {
    matches: orderedMatches,
    truncated: truncated || totalMatches > limit || scannedFiles < filePaths.length,
  };
}

// Resolve a workspace-relative reference that omits its leading directories.
// Agents (and rendered chat links) frequently cite a file by just its basename
// (e.g. `chatReferences.test.ts`) or a partial tail (`lib/chatReferences.ts`),
// which resolves to a non-existent path under the workspace root. Match it
// against the shared workspace index by exact path or `/`-anchored suffix and
// only resolve when exactly one file matches, so an ambiguous name (many
// `index.ts`) stays unresolved rather than opening the wrong file.
function normalizedWorkspaceFileReference(reference: string): string | null {
  const trimmed = reference.trim();
  if (!isWorkspaceRelativePathSafe(trimmed)) {
    return null;
  }
  const normalized = path.posix.normalize(toPosixPath(trimmed)).replace(/^\.\/+/, "");
  return normalized.length > 0 && normalized !== "." ? normalized : null;
}

// The index is immutable once built and replaced wholesale on rebuild, so the
// basename map can live alongside it instead of being rebuilt over up to 25k
// entries on every reference-resolution RPC.
const pathsByBasenameByIndex = new WeakMap<
  WorkspaceIndex,
  ReadonlyMap<string, ReadonlyArray<string>>
>();

function filePathsByBasename(index: WorkspaceIndex): ReadonlyMap<string, ReadonlyArray<string>> {
  const cached = pathsByBasenameByIndex.get(index);
  if (cached) {
    return cached;
  }
  const built = buildFilePathsByBasename(index);
  pathsByBasenameByIndex.set(index, built);
  return built;
}

function buildFilePathsByBasename(
  index: WorkspaceIndex,
): ReadonlyMap<string, ReadonlyArray<string>> {
  const pathsByBasename = new Map<string, string[]>();
  for (const entry of index.entries) {
    if (entry.kind !== "file") {
      continue;
    }
    const basename = path.posix.basename(entry.path);
    const paths = pathsByBasename.get(basename);
    if (paths) {
      paths.push(entry.path);
    } else {
      pathsByBasename.set(basename, [entry.path]);
    }
  }
  return pathsByBasename;
}

function resolveWorkspaceFileReferenceFromIndex(
  reference: string,
  pathsByBasename: ReadonlyMap<string, ReadonlyArray<string>>,
): string | null {
  const normalized = normalizedWorkspaceFileReference(reference);
  if (!normalized) {
    return null;
  }
  const candidates = pathsByBasename.get(path.posix.basename(normalized)) ?? [];
  const suffix = `/${normalized}`;
  let match: string | null = null;
  for (const candidate of candidates) {
    if (candidate !== normalized && !candidate.endsWith(suffix)) {
      continue;
    }
    if (match !== null) {
      return null;
    }
    match = candidate;
  }
  return match;
}

export async function resolveWorkspaceFileReferences(
  input: ProjectResolveWorkspaceFileReferencesInput,
): Promise<ProjectResolveWorkspaceFileReferencesResult> {
  const index = await getWorkspaceIndex(input.cwd);
  const pathsByBasename = filePathsByBasename(index);
  return {
    relativePaths: input.relativePaths.map((reference) =>
      resolveWorkspaceFileReferenceFromIndex(reference, pathsByBasename),
    ),
  };
}

export async function resolveWorkspaceFileBySuffix(input: {
  cwd: string;
  relativePath: string;
}): Promise<string | null> {
  const result = await resolveWorkspaceFileReferences({
    cwd: input.cwd,
    relativePaths: [input.relativePath],
  });
  return result.relativePaths[0] ?? null;
}

// Stat-only probe used before the dock opens a file tab. Absolute references
// are probed directly (the preview grant already stats them); relative ones
// stay contained by the workspace root returning "missing" when they escape.
export async function resolveWorkspaceEntry(
  input: ProjectResolveEntryInput,
): Promise<ProjectResolveEntryResult> {
  const requestedPath = input.path.trim();
  if (requestedPath.length === 0) {
    return { kind: "missing" };
  }

  let absolutePath: string;
  if (path.isAbsolute(requestedPath) || isWindowsAbsolutePath(requestedPath)) {
    absolutePath = requestedPath;
  } else {
    if (!input.cwd) {
      throw new Error("A workspace is required to resolve a relative entry.");
    }
    const workspaceRoot = path.resolve(input.cwd);
    try {
      const target = resolveDirectoryWithinRoot(workspaceRoot, requestedPath);
      const realTarget = await resolveRealPathWithinRoot(workspaceRoot, target);
      if (realTarget === null) return { kind: "missing" };
      absolutePath = realTarget;
    } catch {
      return { kind: "missing" };
    }
  }

  const stat = await fs.stat(absolutePath).catch(() => null);
  if (!stat) {
    return { kind: "missing" };
  }
  if (stat.isDirectory()) {
    return { kind: "directory" };
  }
  return stat.isFile() ? { kind: "file" } : { kind: "missing" };
}

export async function discoverProjectScripts(
  input: ProjectDiscoverScriptsInput,
): Promise<ProjectDiscoverScriptsResult> {
  const cwd = path.resolve(expandHomePath(input.cwd));
  const maxDepth = normalizeDiscoveryDepth(input);
  const candidates = await collectPackageJsonCandidates(cwd, maxDepth);
  const targets = await mapWithConcurrency(
    candidates,
    PROJECT_PACKAGE_SCAN_READDIR_CONCURRENCY,
    (candidate) =>
      readDiscoveredPackageTarget({
        cwd: candidate.absoluteDir,
        relativePath: candidate.relativePath,
      }),
  );

  return {
    targets: targets
      .filter((target): target is ProjectDiscoveredScriptTarget => target !== null)
      .toSorted((left, right) => compareWorkspaceText(left.relativePath, right.relativePath)),
  };
}

async function directoryHasChildDirectories(absolutePath: string): Promise<boolean> {
  try {
    const dirents = await fs.readdir(absolutePath, { withFileTypes: true });
    return dirents.some(
      (dirent) => dirent.isDirectory() && dirent.name !== "." && dirent.name !== "..",
    );
  } catch {
    return false;
  }
}

// Resolve a client-supplied relative directory against the workspace root and
// refuse anything that escapes it (absolute paths, "..", "a/../../b", ...).
// Same containment rule as WorkspacePaths.resolveRelativePathWithinRoot, but
// the workspace root itself (empty relative path) is a valid listing target.
function resolveDirectoryWithinRoot(cwd: string, relativePath: string): string {
  if (path.isAbsolute(relativePath) || isWindowsAbsolutePath(relativePath)) {
    throw new Error("Directory path is outside the workspace root.");
  }
  const absolutePath = path.resolve(cwd, relativePath);
  const relativeToRoot = path.relative(cwd, absolutePath);
  if (
    relativeToRoot === ".." ||
    relativeToRoot.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeToRoot)
  ) {
    throw new Error("Directory path is outside the workspace root.");
  }
  return absolutePath;
}

export async function listWorkspaceDirectories(
  input: ProjectListDirectoriesInput,
): Promise<ProjectListDirectoriesResult> {
  const relativePath = input.relativePath?.trim() ?? "";
  const resolvedTarget = relativePath
    ? resolveDirectoryWithinRoot(input.cwd, relativePath)
    : input.cwd;
  // String containment above cannot see symlinks; re-check on canonical paths.
  const targetDirectory = await resolveRealPathWithinRoot(input.cwd, resolvedTarget);
  if (targetDirectory === null) {
    throw new Error("Directory path is outside the workspace root.");
  }
  const dirents = await fs.readdir(targetDirectory, { withFileTypes: true });
  const entries = await mapWithConcurrency(
    dirents
      .filter(
        (dirent) =>
          dirent.name.length > 0 &&
          dirent.name !== "." &&
          dirent.name !== ".." &&
          dirent.name !== ".git" &&
          (dirent.isDirectory() || (input.includeFiles === true && dirent.isFile())),
      )
      .toSorted((left, right) => {
        if (left.isDirectory() !== right.isDirectory()) {
          return left.isDirectory() ? -1 : 1;
        }
        return compareWorkspaceText(left.name, right.name);
      }),
    16,
    async (dirent) => {
      const childRelativePath = toPosixPath(
        relativePath ? path.join(relativePath, dirent.name) : dirent.name,
      );
      if (dirent.isDirectory()) {
        const childAbsolutePath = path.join(input.cwd, childRelativePath);
        return {
          path: childRelativePath,
          name: dirent.name,
          kind: "directory",
          ...(relativePath ? { parentPath: relativePath } : {}),
          hasChildren: await directoryHasChildDirectories(childAbsolutePath),
        } satisfies ProjectDirectoryEntry & ProjectFileSystemEntry;
      }
      return {
        path: childRelativePath,
        name: dirent.name,
        kind: "file",
        ...(relativePath ? { parentPath: relativePath } : {}),
      } satisfies ProjectFileSystemEntry;
    },
  );

  return { entries };
}

const LOCAL_SEARCH_MAX_DEPTH = 6;
const LOCAL_SEARCH_DEFAULT_LIMIT = 50;
const LOCAL_SEARCH_TIME_BUDGET_MS = 600;
const LOCAL_SEARCH_READDIR_CONCURRENCY = 16;
// Directory names to skip during recursive local search. These are either
// high-volume caches or user-private areas that would blow up a walk without
// producing useful matches for a composer mention.
const LOCAL_SEARCH_IGNORED_DIRECTORY_NAMES = new Set([
  ".git",
  ".hg",
  ".svn",
  ".DS_Store",
  ".Trash",
  "node_modules",
  ".next",
  ".turbo",
  ".cache",
  ".convex",
  ".pnpm-store",
  ".yarn",
  ".gradle",
  ".m2",
  ".nuget",
  ".bundle",
  "Library",
  "Pods",
  "dist",
  "build",
  "out",
  "target",
  "vendor",
  "__pycache__",
  ".venv",
  "venv",
]);

interface RankedLocalSearchEntry {
  entry: ProjectLocalSearchEntry;
  score: number;
}

function compareRankedLocalSearchEntries(
  left: RankedLocalSearchEntry,
  right: RankedLocalSearchEntry,
): number {
  const scoreDelta = left.score - right.score;
  if (scoreDelta !== 0) return scoreDelta;
  return compareWorkspaceText(left.entry.path, right.entry.path);
}

function insertRankedLocalEntry(
  ranked: RankedLocalSearchEntry[],
  candidate: RankedLocalSearchEntry,
  limit: number,
): void {
  if (limit <= 0) return;

  if (ranked.length >= limit) {
    const worst = ranked[limit - 1]!;
    if (candidate.score > worst.score) return;
    if (
      candidate.score === worst.score &&
      compareWorkspaceText(candidate.entry.path, worst.entry.path) >= 0
    ) {
      return;
    }
  }

  let low = 0;
  let high = ranked.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const current = ranked[middle];
    if (!current) break;
    if (compareRankedLocalSearchEntries(candidate, current) < 0) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }

  if (ranked.length < limit) {
    ranked.splice(low, 0, candidate);
    return;
  }
  if (low >= limit) return;
  ranked.splice(low, 0, candidate);
  ranked.pop();
}

function scoreLocalName(name: string, query: string): number | null {
  const normalizedName = name.toLowerCase();
  if (normalizedName === query) return 0;
  if (normalizedName.startsWith(query)) return 2;
  if (normalizedName.includes(query)) return 5;
  const fuzzy = scoreSubsequenceMatch(normalizedName, query);
  if (fuzzy !== null) return 100 + fuzzy;
  return null;
}

export async function searchLocalEntries(
  input: ProjectSearchLocalEntriesInput,
): Promise<ProjectSearchLocalEntriesResult> {
  const normalizedQuery = normalizeLocalSearchQuery(input.query);
  if (normalizedQuery.length === 0) {
    return { entries: [], truncated: false };
  }

  const limit = Math.max(
    1,
    Math.min(input.limit ?? LOCAL_SEARCH_DEFAULT_LIMIT, LOCAL_SEARCH_DEFAULT_LIMIT),
  );
  const includeFiles = input.includeFiles !== false;
  // When the user explicitly searches for a dotfile prefix (`.ss`, `.en`) surface
  // hidden entries; otherwise skip them so the walk is bounded and predictable.
  const includeDotfiles = normalizedQuery.startsWith(".");
  const deadline = Date.now() + LOCAL_SEARCH_TIME_BUDGET_MS;

  const ranked: RankedLocalSearchEntry[] = [];
  let truncated = false;
  let currentLevel: Array<{ absolutePath: string; depth: number }> = [
    { absolutePath: input.rootPath, depth: 0 },
  ];

  while (currentLevel.length > 0) {
    if (Date.now() > deadline) {
      truncated = true;
      break;
    }

    const nextLevel: Array<{ absolutePath: string; depth: number }> = [];
    await mapWithConcurrency(
      currentLevel,
      LOCAL_SEARCH_READDIR_CONCURRENCY,
      async ({ absolutePath, depth }) => {
        if (Date.now() > deadline) return;
        let dirents: Dirent[];
        try {
          dirents = await fs.readdir(absolutePath, { withFileTypes: true });
        } catch {
          return;
        }

        for (const dirent of dirents) {
          const name = dirent.name;
          if (!name || name === "." || name === "..") continue;
          if (LOCAL_SEARCH_IGNORED_DIRECTORY_NAMES.has(name)) continue;
          if (!includeDotfiles && name.startsWith(".")) continue;

          const isDirectory = dirent.isDirectory();
          const isFile = dirent.isFile();
          if (!isDirectory && !isFile) continue;
          if (!includeFiles && !isDirectory) continue;

          const childAbsolutePath = path.join(absolutePath, name);

          const score = scoreLocalName(name, normalizedQuery);
          if (score !== null) {
            insertRankedLocalEntry(
              ranked,
              {
                entry: {
                  path: childAbsolutePath,
                  name,
                  kind: isDirectory ? "directory" : "file",
                  parentPath: absolutePath,
                },
                score,
              },
              limit,
            );
          }

          if (isDirectory && depth + 1 < LOCAL_SEARCH_MAX_DEPTH) {
            nextLevel.push({ absolutePath: childAbsolutePath, depth: depth + 1 });
          }
        }
      },
    );

    currentLevel = nextLevel;
  }

  return {
    entries: ranked.map((candidate) => candidate.entry),
    truncated,
  };
}
