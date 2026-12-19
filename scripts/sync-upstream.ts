// FILE: sync-upstream.ts
// Purpose: One-way upstream parity checker and stateless 3-way synthetic merge engine.
// Layer: Sync tooling (strictly pull-only from upstream; never pushes or configures push URLs).

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  REBRAND_CODEMOD_VERSION,
  isPathSensitiveRebrandTarget,
  isWranglerConfigPath,
  rebrandContent,
  rebrandPath,
} from "./lib/rebrandRules.ts";

export const SYNC_MANIFEST_FILE = ".upstream-sync.json";
const MAX_GIT_BUFFER = 64 * 1024 * 1024;
const MAX_SINGLE_FILE_DIFF_BUFFER = 512 * 1024 * 1024;
const MAX_CAT_FILE_CHECK_OIDS = 4_096;
const MAX_CAT_FILE_BATCH_OIDS = 256;
const MAX_CAT_FILE_BATCH_BYTES = 16 * 1024 * 1024;
const CAT_FILE_HEADER_OVERHEAD_BYTES = 128;
const MAX_DIFF_PATHS_PER_BATCH = 64;
const MAX_DIFF_PATHSPEC_BYTES = 24 * 1024;
const ZERO_OID = "0000000000000000000000000000000000000000";

const IGNORED_EXTERNAL_DOMAINS = new Set([
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "example.com",
  "example.org",
  "example.net",
  "w3.org",
  "www.w3.org",
  "json-schema.org",
  "schemas.openxmlformats.org",
]);

export interface UpstreamSyncManifest {
  readonly upstreamRepo: string;
  readonly upstreamBranch: string;
  readonly direction: "one-way-pull-only";
  readonly lastSyncedSha: string;
  readonly codemodVersion: number;
  readonly excludePaths: readonly string[];
  readonly lastSyncedAt: string;
}

export interface DiffTreeEntry {
  readonly srcMode: string;
  readonly dstMode: string;
  readonly srcOid: string;
  readonly dstOid: string;
  readonly status: string;
  readonly origPath: string;
  readonly mappedPath: string;
}

export interface WranglerAccountIdFinding {
  readonly path: string;
  readonly accountId: string;
}

export interface DriftCommitSummary {
  readonly sha: string;
  readonly subject: string;
}

export interface DriftReport {
  readonly upstreamRepo: string;
  readonly upstreamBranch: string;
  readonly direction: "one-way-pull-only";
  readonly lastSyncedSha: string;
  readonly targetSha: string;
  readonly commitsAhead: number;
  readonly commits: readonly DriftCommitSummary[];
  readonly changedFileCount: number;
  readonly excludedFileCount: number;
  readonly newSqliteMigrations: readonly string[];
  readonly newDrizzleMigrations: readonly string[];
  readonly packageJsonChanges: readonly string[];
  readonly newExternalDomains: readonly string[];
  readonly newWranglerAccountIds: readonly WranglerAccountIdFinding[];
  readonly overlappingLocalFiles: readonly string[];
  readonly uiTouchingPaths: readonly string[];
}

export interface SyncRunOptions {
  readonly target?: string;
  readonly dryRun?: boolean;
  readonly allowDirty?: boolean;
  readonly noFetch?: boolean;
  readonly now?: () => string;
}

export interface SyncChangedFile {
  readonly status: string;
  readonly path: string;
}

export interface SyncRunResult {
  readonly status: "up-to-date" | "synced" | "dry-run-clean" | "conflicts" | "dry-run-conflicts";
  readonly lastSyncedSha: string;
  readonly targetSha: string;
  readonly changedFiles: readonly SyncChangedFile[];
  readonly conflictedFiles: readonly string[];
  readonly conflictMessages: readonly string[];
}

interface GitResult {
  readonly status: number;
  readonly stdout: Buffer;
  readonly stderr: string;
}

function isEnobufsError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOBUFS"
  );
}

function runGitRaw(
  cwd: string,
  args: readonly string[],
  options?: {
    readonly input?: string | Buffer;
    readonly env?: NodeJS.ProcessEnv;
    readonly maxBuffer?: number;
  },
): GitResult {
  const result = spawnSync("git", args, {
    cwd,
    input: options?.input,
    env: options?.env ? { ...process.env, ...options.env } : process.env,
    maxBuffer: options?.maxBuffer ?? MAX_GIT_BUFFER,
  });
  if (result.error) {
    throw result.error;
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? Buffer.alloc(0),
    stderr: (result.stderr ?? Buffer.alloc(0)).toString("utf8"),
  };
}

function runGit(
  cwd: string,
  args: readonly string[],
  options?: {
    readonly input?: string | Buffer;
    readonly env?: NodeJS.ProcessEnv;
    readonly maxBuffer?: number;
  },
): string {
  const result = runGitRaw(cwd, args, options);
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (exit ${result.status}): ${result.stderr.trim()}`,
    );
  }
  return result.stdout.toString("utf8");
}

function normalizePath(filePath: string): string {
  return filePath.replaceAll("\\", "/");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegExp(pattern: string): RegExp {
  const normalized = normalizePath(pattern).replace(/^\/+/, "");
  let regex = "^";
  let i = 0;
  while (i < normalized.length) {
    if (normalized.slice(i, i + 3) === "**/") {
      regex += "(?:.*/)?";
      i += 3;
      continue;
    }
    if (normalized.slice(i, i + 2) === "**") {
      regex += ".*";
      i += 2;
      continue;
    }
    const ch = normalized[i]!;
    if (ch === "*") {
      regex += "[^/]*";
    } else if (ch === "?") {
      regex += "[^/]";
    } else {
      regex += escapeRegExp(ch);
    }
    i += 1;
  }
  regex += "$";
  return new RegExp(regex);
}

export function matchesExcludePath(filePath: string, patterns: readonly string[]): boolean {
  const normalized = normalizePath(filePath);
  return patterns.some((pattern) => globToRegExp(pattern).test(normalized));
}

export function readSyncManifest(repoRoot: string): UpstreamSyncManifest {
  const manifestPath = join(repoRoot, SYNC_MANIFEST_FILE);
  const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as Partial<UpstreamSyncManifest>;
  if (raw.direction !== "one-way-pull-only") {
    throw new Error(
      `${SYNC_MANIFEST_FILE}: direction must be "one-way-pull-only" (got ${JSON.stringify(raw.direction)}).`,
    );
  }
  if (typeof raw.upstreamRepo !== "string" || raw.upstreamRepo.trim().length === 0) {
    throw new Error(`${SYNC_MANIFEST_FILE}: upstreamRepo must be a non-empty string.`);
  }
  if (typeof raw.upstreamBranch !== "string" || raw.upstreamBranch.trim().length === 0) {
    throw new Error(`${SYNC_MANIFEST_FILE}: upstreamBranch must be a non-empty string.`);
  }
  if (typeof raw.lastSyncedSha !== "string" || !/^[0-9a-f]{40}$/i.test(raw.lastSyncedSha)) {
    throw new Error(`${SYNC_MANIFEST_FILE}: lastSyncedSha must be a 40-char commit SHA.`);
  }
  if (typeof raw.codemodVersion !== "number" || !Number.isInteger(raw.codemodVersion)) {
    throw new Error(`${SYNC_MANIFEST_FILE}: codemodVersion must be an integer.`);
  }
  if (!Array.isArray(raw.excludePaths) || !raw.excludePaths.every((p) => typeof p === "string")) {
    throw new Error(`${SYNC_MANIFEST_FILE}: excludePaths must be an array of strings.`);
  }
  return {
    upstreamRepo: raw.upstreamRepo,
    upstreamBranch: raw.upstreamBranch,
    direction: "one-way-pull-only",
    lastSyncedSha: raw.lastSyncedSha,
    codemodVersion: raw.codemodVersion,
    excludePaths: raw.excludePaths,
    lastSyncedAt: typeof raw.lastSyncedAt === "string" ? raw.lastSyncedAt : "",
  };
}

export function writeSyncManifest(repoRoot: string, manifest: UpstreamSyncManifest): void {
  const manifestPath = join(repoRoot, SYNC_MANIFEST_FILE);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

/**
 * Fetches upstream branch strictly read-only into refs/remotes/upstream/<branch>
 * using the explicit URL from .upstream-sync.json without adding or modifying any
 * git remote or push URL.
 */
export function fetchUpstreamReadOnly(repoRoot: string, manifest: UpstreamSyncManifest): string {
  const trackingRef = `refs/remotes/upstream/${manifest.upstreamBranch}`;
  runGit(repoRoot, [
    "fetch",
    "--no-tags",
    "--quiet",
    manifest.upstreamRepo,
    `+refs/heads/${manifest.upstreamBranch}:${trackingRef}`,
  ]);
  return runGit(repoRoot, ["rev-parse", "--verify", `${trackingRef}^{commit}`]).trim();
}

function resolveTargetCommit(
  repoRoot: string,
  manifest: UpstreamSyncManifest,
  options: { readonly target?: string | undefined; readonly noFetch?: boolean | undefined },
): string {
  if (options.target) {
    const localTry = runGitRaw(repoRoot, ["rev-parse", "--verify", `${options.target}^{commit}`]);
    if (localTry.status === 0) {
      return localTry.stdout.toString("utf8").trim();
    }
    if (!options.noFetch) {
      fetchUpstreamReadOnly(repoRoot, manifest);
      return runGit(repoRoot, ["rev-parse", "--verify", `${options.target}^{commit}`]).trim();
    }
    throw new Error(
      `Target commit ${options.target} is not present locally (and --no-fetch was set).`,
    );
  }

  if (!options.noFetch) {
    return fetchUpstreamReadOnly(repoRoot, manifest);
  }
  const trackingRef = `refs/remotes/upstream/${manifest.upstreamBranch}`;
  return runGit(repoRoot, ["rev-parse", "--verify", `${trackingRef}^{commit}`]).trim();
}

function listDiffTreeEntries(
  repoRoot: string,
  fromSha: string,
  toSha: string,
): readonly DiffTreeEntry[] {
  const raw = runGit(repoRoot, ["diff-tree", "-r", "--no-renames", "--raw", "-z", fromSha, toSha]);
  if (raw.length === 0) return [];
  const parts = raw.split("\0");
  const entries: DiffTreeEntry[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i]!;
    const origPath = parts[i + 1]!;
    if (!meta.startsWith(":")) continue;
    const fields = meta.slice(1).split(" ");
    if (fields.length < 5) continue;
    const [srcMode, dstMode, srcOid, dstOid, status] = fields as [
      string,
      string,
      string,
      string,
      string,
    ];
    entries.push({
      srcMode,
      dstMode,
      srcOid,
      dstOid,
      status,
      origPath,
      mappedPath: rebrandPath(origPath),
    });
  }
  return entries;
}

function readBlobSizes(repoRoot: string, oidList: readonly string[]): Map<string, number> {
  const sizes = new Map<string, number>();
  for (let i = 0; i < oidList.length; i += MAX_CAT_FILE_CHECK_OIDS) {
    const chunk = oidList.slice(i, i + MAX_CAT_FILE_CHECK_OIDS);
    const input = `${chunk.join("\n")}\n`;
    const result = runGitRaw(
      repoRoot,
      ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
      { input },
    );
    if (result.status !== 0) {
      throw new Error(`git cat-file --batch-check failed: ${result.stderr.trim()}`);
    }
    const output = result.stdout.toString("utf8");
    for (const line of output.split("\n")) {
      if (!line) continue;
      const [oid, type, sizeStr] = line.split(" ");
      if (!oid || type === "missing" || !sizeStr) continue;
      const size = Number.parseInt(sizeStr, 10);
      if (Number.isFinite(size) && size >= 0) {
        sizes.set(oid, size);
      }
    }
  }
  return sizes;
}

export function batchReadBlobs(
  repoRoot: string,
  oids: ReadonlySet<string>,
  options?: {
    readonly maxBatchBytes?: number;
    readonly maxBatchOids?: number;
  },
): Map<string, Buffer> {
  const map = new Map<string, Buffer>();
  if (oids.size === 0) return map;

  const maxBatchBytes = Math.max(1, options?.maxBatchBytes ?? MAX_CAT_FILE_BATCH_BYTES);
  const maxBatchOids = Math.max(1, options?.maxBatchOids ?? MAX_CAT_FILE_BATCH_OIDS);
  const oidList = Array.from(oids);
  const sizes = readBlobSizes(repoRoot, oidList);

  const batches: Array<{ readonly oids: string[]; readonly estimatedBytes: number }> = [];
  let currentBatch: string[] = [];
  let currentBytes = 0;

  for (const oid of oidList) {
    const size = sizes.get(oid);
    if (size === undefined) continue;
    const entryBytes = size + CAT_FILE_HEADER_OVERHEAD_BYTES;
    if (
      currentBatch.length > 0 &&
      (currentBatch.length >= maxBatchOids || currentBytes + entryBytes > maxBatchBytes)
    ) {
      batches.push({ oids: currentBatch, estimatedBytes: currentBytes });
      currentBatch = [];
      currentBytes = 0;
    }
    currentBatch.push(oid);
    currentBytes += entryBytes;
    if (currentBytes > maxBatchBytes) {
      batches.push({ oids: currentBatch, estimatedBytes: currentBytes });
      currentBatch = [];
      currentBytes = 0;
    }
  }
  if (currentBatch.length > 0) {
    batches.push({ oids: currentBatch, estimatedBytes: currentBytes });
  }

  for (const batch of batches) {
    const input = `${batch.oids.join("\n")}\n`;
    const maxBuffer = Math.max(MAX_GIT_BUFFER, batch.estimatedBytes + 1024 * 1024);
    const result = runGitRaw(repoRoot, ["cat-file", "--batch"], { input, maxBuffer });
    if (result.status !== 0) {
      throw new Error(`git cat-file --batch failed: ${result.stderr.trim()}`);
    }

    const buf = result.stdout;
    let offset = 0;
    while (offset < buf.length) {
      const newline = buf.indexOf(0x0a, offset);
      if (newline === -1) break;
      const header = buf.subarray(offset, newline).toString("utf8");
      offset = newline + 1;
      const [oid, type, sizeStr] = header.split(" ");
      if (!oid || type === "missing" || !sizeStr) continue;
      const size = Number.parseInt(sizeStr, 10);
      const content = Buffer.from(buf.subarray(offset, offset + size));
      offset += size + 1; // skip trailing LF after blob payload
      map.set(oid, content);
    }
  }
  return map;
}

function readHeadTreeEntries(
  repoRoot: string,
): Map<string, { readonly mode: string; readonly oid: string }> {
  const output = runGit(repoRoot, ["ls-tree", "-r", "-z", "HEAD"]);
  const result = new Map<string, { readonly mode: string; readonly oid: string }>();
  for (const record of output.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab === -1) continue;
    const [mode, _type, oid] = record.slice(0, tab).split(" ");
    const filePath = record.slice(tab + 1);
    if (mode && oid) {
      result.set(filePath, { mode, oid });
    }
  }
  return result;
}

function transformBlobBytes(raw: Buffer, mode: string, mappedPath: string): Buffer {
  if (mode === "160000" || raw.includes(0)) {
    return raw;
  }
  const text = raw.toString("utf8");
  const transformed = mode === "120000" ? rebrandPath(text) : rebrandContent(text, mappedPath);
  if (transformed === text) {
    return raw;
  }
  return Buffer.from(transformed, "utf8");
}

function isUiTouchingPath(filePath: string): boolean {
  const normalized = normalizePath(filePath);
  const isTestFile =
    /\.(?:test|spec|browser)\.[cm]?[jt]sx?$/i.test(normalized) || normalized.includes("/src/test/");
  if (isTestFile) return false;
  return (
    normalized.startsWith("apps/web/src/") ||
    normalized.startsWith("apps/web/public/") ||
    normalized.startsWith("apps/desktop/src/") ||
    normalized.startsWith("apps/desktop/resources/") ||
    normalized.startsWith("apps/marketing/src/") ||
    normalized.startsWith("apps/marketing/public/") ||
    normalized.startsWith("packages/shared/src/locales/") ||
    normalized.startsWith("assets/")
  );
}

const ADDED_DOMAIN_URL_PATTERN =
  /https?:\/\/([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,})(?::\d+)?(?:\/|["'`\s),;>]|$)/gi;

function scanDiffForAddedDomains(
  diff: string,
  excludePaths: readonly string[],
  domains: Set<string>,
): void {
  let currentExcluded = false;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      if (match) {
        const origPath = match[2]!;
        const mappedPath = rebrandPath(origPath);
        currentExcluded =
          matchesExcludePath(origPath, excludePaths) ||
          matchesExcludePath(mappedPath, excludePaths);
      } else {
        currentExcluded = false;
      }
      continue;
    }
    if (currentExcluded || !line.startsWith("+") || line.startsWith("+++ ")) continue;
    for (const match of line.matchAll(ADDED_DOMAIN_URL_PATTERN)) {
      const host = match[1]!.toLowerCase();
      if (IGNORED_EXTERNAL_DOMAINS.has(host)) continue;
      if (
        host.endsWith(".local") ||
        host.endsWith(".invalid") ||
        host.endsWith(".test") ||
        host.endsWith(".example") ||
        host.endsWith(".example.com") ||
        host.endsWith(".example.org") ||
        host.endsWith(".example.net")
      ) {
        continue;
      }
      domains.add(host);
    }
  }
}

function chunkDiffPaths(
  paths: readonly string[],
  maxPathsPerBatch = MAX_DIFF_PATHS_PER_BATCH,
  maxPathspecBytes = MAX_DIFF_PATHSPEC_BYTES,
): readonly (readonly string[])[] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;

  for (const filePath of paths) {
    const pathBytes = Buffer.byteLength(filePath, "utf8") + 1;
    if (
      current.length > 0 &&
      (current.length >= maxPathsPerBatch || currentBytes + pathBytes > maxPathspecBytes)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(filePath);
    currentBytes += pathBytes;
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

export function extractAddedDomains(
  repoRoot: string,
  fromSha: string,
  toSha: string,
  excludePaths: readonly string[],
  includedEntries?: readonly DiffTreeEntry[],
  options?: {
    readonly maxPathsPerBatch?: number;
    readonly maxBuffer?: number;
  },
): readonly string[] {
  const domains = new Set<string>();
  const initialMaxBuffer = Math.max(1024, options?.maxBuffer ?? MAX_GIT_BUFFER);

  if (includedEntries === undefined) {
    const diff = runGit(repoRoot, ["diff", "-U0", "--no-renames", fromSha, toSha], {
      maxBuffer: initialMaxBuffer,
    });
    scanDiffForAddedDomains(diff, excludePaths, domains);
    return Array.from(domains).toSorted();
  }

  const candidatePaths = includedEntries
    .filter((entry) => entry.status !== "D" && entry.dstMode !== "160000")
    .map((entry) => entry.origPath);
  if (candidatePaths.length === 0) {
    return [];
  }

  const runChunk = (paths: readonly string[], maxBuffer: number): void => {
    try {
      const diff = runGit(
        repoRoot,
        ["diff", "-U0", "--no-renames", fromSha, toSha, "--", ...paths],
        { maxBuffer },
      );
      scanDiffForAddedDomains(diff, excludePaths, domains);
    } catch (error) {
      if (!isEnobufsError(error)) {
        throw error;
      }
      if (paths.length > 1) {
        const mid = Math.floor(paths.length / 2);
        runChunk(paths.slice(0, mid), maxBuffer);
        runChunk(paths.slice(mid), maxBuffer);
        return;
      }
      const nextBuffer = Math.min(MAX_SINGLE_FILE_DIFF_BUFFER, maxBuffer * 4);
      if (nextBuffer > maxBuffer) {
        runChunk(paths, nextBuffer);
        return;
      }
      throw new Error(
        `git diff exceeded ${MAX_SINGLE_FILE_DIFF_BUFFER} bytes for "${paths[0]}" (${fromSha}..${toSha}).`,
        { cause: error },
      );
    }
  };

  for (const chunk of chunkDiffPaths(candidatePaths, options?.maxPathsPerBatch)) {
    runChunk(chunk, initialMaxBuffer);
  }
  return Array.from(domains).toSorted();
}

function extractWranglerAccountIds(
  entries: readonly DiffTreeEntry[],
  blobs: ReadonlyMap<string, Buffer>,
): readonly WranglerAccountIdFinding[] {
  const findings: WranglerAccountIdFinding[] = [];
  const jsoncPattern = /"account_id"\s*:\s*"([^"]+)"/g;
  const tomlPattern = /^\s*account_id\s*=\s*"([^"]+)"/gm;

  for (const entry of entries) {
    if (entry.status === "D" || !isWranglerConfigPath(entry.mappedPath)) continue;
    const raw = blobs.get(entry.dstOid);
    if (!raw || raw.includes(0)) continue;
    const text = raw.toString("utf8");
    const pattern = entry.mappedPath.toLowerCase().endsWith(".toml") ? tomlPattern : jsoncPattern;
    for (const match of text.matchAll(pattern)) {
      findings.push({ path: entry.mappedPath, accountId: match[1]! });
    }
  }
  return findings;
}

export function computeDriftReport(
  repoRoot: string,
  manifest: UpstreamSyncManifest,
  targetSha: string,
): DriftReport {
  const logOut = runGit(repoRoot, [
    "log",
    "--format=%H%x09%s",
    `${manifest.lastSyncedSha}..${targetSha}`,
  ]).trim();
  const commits: DriftCommitSummary[] = logOut
    ? logOut.split("\n").map((line) => {
        const tab = line.indexOf("\t");
        return {
          sha: tab === -1 ? line : line.slice(0, tab),
          subject: tab === -1 ? "" : line.slice(tab + 1),
        };
      })
    : [];

  const allEntries = listDiffTreeEntries(repoRoot, manifest.lastSyncedSha, targetSha);
  const included: DiffTreeEntry[] = [];
  let excludedFileCount = 0;

  for (const entry of allEntries) {
    if (
      matchesExcludePath(entry.origPath, manifest.excludePaths) ||
      matchesExcludePath(entry.mappedPath, manifest.excludePaths)
    ) {
      excludedFileCount += 1;
    } else {
      included.push(entry);
    }
  }

  const headEntries = readHeadTreeEntries(repoRoot);
  const oidsToRead = new Set<string>();
  for (const entry of included) {
    if (entry.status !== "A" && entry.srcMode !== "160000" && entry.srcOid !== ZERO_OID) {
      oidsToRead.add(entry.srcOid);
    }
    if (
      entry.status !== "D" &&
      isWranglerConfigPath(entry.mappedPath) &&
      entry.dstOid !== ZERO_OID
    ) {
      oidsToRead.add(entry.dstOid);
    }
    const headEntry = headEntries.get(entry.mappedPath);
    if (headEntry && headEntry.mode !== "160000") {
      oidsToRead.add(headEntry.oid);
    }
  }

  const blobs = batchReadBlobs(repoRoot, oidsToRead);
  const overlappingLocalFiles: string[] = [];

  for (const entry of included) {
    const headEntry = headEntries.get(entry.mappedPath);
    if (entry.status === "A") {
      if (headEntry) {
        overlappingLocalFiles.push(entry.mappedPath);
      }
      continue;
    }
    if (!headEntry) {
      overlappingLocalFiles.push(entry.mappedPath);
      continue;
    }
    if (headEntry.mode !== entry.srcMode) {
      overlappingLocalFiles.push(entry.mappedPath);
      continue;
    }
    if (entry.srcMode === "160000") {
      if (headEntry.oid !== entry.srcOid) overlappingLocalFiles.push(entry.mappedPath);
      continue;
    }
    const baseRaw = blobs.get(entry.srcOid);
    const headRaw = blobs.get(headEntry.oid);
    if (!baseRaw || !headRaw) {
      overlappingLocalFiles.push(entry.mappedPath);
      continue;
    }
    const rebrandedBase = transformBlobBytes(baseRaw, entry.srcMode, entry.mappedPath);
    if (!rebrandedBase.equals(headRaw)) {
      overlappingLocalFiles.push(entry.mappedPath);
    }
  }

  const newSqliteMigrations = included
    .filter(
      (entry) =>
        entry.status === "A" &&
        /^apps\/server\/src\/persistence\/Migrations\/[^/]+\.ts$/.test(entry.mappedPath) &&
        !entry.mappedPath.endsWith(".test.ts"),
    )
    .map((entry) => entry.mappedPath)
    .toSorted();

  const newDrizzleMigrations = included
    .filter(
      (entry) => entry.status === "A" && /^apps\/api\/drizzle\/[^/]+\.sql$/.test(entry.mappedPath),
    )
    .map((entry) => entry.mappedPath)
    .toSorted();

  const packageJsonChanges = included
    .filter((entry) => /(^|\/)package\.json$/.test(entry.mappedPath))
    .map((entry) => entry.mappedPath)
    .toSorted();

  const newExternalDomains = extractAddedDomains(
    repoRoot,
    manifest.lastSyncedSha,
    targetSha,
    manifest.excludePaths,
    included,
  );
  const newWranglerAccountIds = extractWranglerAccountIds(included, blobs);
  const uiTouchingPaths = included
    .filter((entry) => isUiTouchingPath(entry.mappedPath))
    .map((entry) => entry.mappedPath)
    .toSorted();

  return {
    upstreamRepo: manifest.upstreamRepo,
    upstreamBranch: manifest.upstreamBranch,
    direction: manifest.direction,
    lastSyncedSha: manifest.lastSyncedSha,
    targetSha,
    commitsAhead: commits.length,
    commits,
    changedFileCount: included.length,
    excludedFileCount,
    newSqliteMigrations,
    newDrizzleMigrations,
    packageJsonChanges,
    newExternalDomains,
    newWranglerAccountIds,
    overlappingLocalFiles: overlappingLocalFiles.toSorted(),
    uiTouchingPaths,
  };
}

export function formatDriftReport(report: DriftReport): string {
  const lines: string[] = [
    `Upstream parity drift report (${report.direction})`,
    `  Upstream:      ${report.upstreamRepo} (${report.upstreamBranch})`,
    `  Last synced:   ${report.lastSyncedSha}`,
    `  Upstream head: ${report.targetSha}`,
    `  Commits ahead: ${report.commitsAhead}`,
    `  Changed files: ${report.changedFileCount} (${report.excludedFileCount} excluded)`,
    "",
  ];

  const appendList = (title: string, items: readonly string[], limit = 40): void => {
    lines.push(`${title} (${items.length}):`);
    if (items.length === 0) {
      lines.push("  (none)");
      return;
    }
    for (const item of items.slice(0, limit)) {
      lines.push(`  - ${item}`);
    }
    if (items.length > limit) {
      lines.push(`  ... and ${items.length - limit} more`);
    }
  };

  appendList("New SQLite migrations", report.newSqliteMigrations);
  appendList("New Drizzle migrations", report.newDrizzleMigrations);
  appendList("package.json changes", report.packageJsonChanges);
  appendList("New external domains in added lines", report.newExternalDomains);
  appendList(
    "Wrangler account IDs detected in upstream target (scrubbed during sync)",
    report.newWranglerAccountIds.map((item) => `${item.path}: ${item.accountId}`),
  );
  appendList("Files overlapping local divergence", report.overlappingLocalFiles);
  appendList("UI-touching paths (check AGENTS.md authorization)", report.uiTouchingPaths, 30);

  return `${lines.join("\n")}\n`;
}

function buildSyntheticTrees(
  repoRoot: string,
  entries: readonly DiffTreeEntry[],
): { readonly baseTree: string; readonly targetTree: string } {
  // Detect mapped path collisions (two distinct upstream paths mapping to one Qooqi path).
  const mappedToOrig = new Map<string, string>();
  for (const entry of entries) {
    const existing = mappedToOrig.get(entry.mappedPath);
    if (existing !== undefined && existing !== entry.origPath) {
      throw new Error(
        `Rebrand path collision: both "${existing}" and "${entry.origPath}" map to "${entry.mappedPath}".`,
      );
    }
    mappedToOrig.set(entry.mappedPath, entry.origPath);
  }

  const oidsToRead = new Set<string>();
  for (const entry of entries) {
    if (entry.status !== "A" && entry.srcMode !== "160000" && entry.srcOid !== ZERO_OID) {
      oidsToRead.add(entry.srcOid);
    }
    if (entry.status !== "D" && entry.dstMode !== "160000" && entry.dstOid !== ZERO_OID) {
      oidsToRead.add(entry.dstOid);
    }
  }
  const rawBlobs = batchReadBlobs(repoRoot, oidsToRead);

  const scratch = mkdtempSync(join(tmpdir(), "qooqi-upstream-sync-"));
  try {
    // Deduplicate transformed blob writes via a single `git hash-object -w --stdin-paths` pass.
    const cacheKeyToOid = new Map<string, string>();
    const pendingWrites: { readonly key: string; readonly tempPath: string }[] = [];

    const resolveRebrandedOid = (oid: string, mode: string, mappedPath: string): string => {
      if (mode === "160000" || oid === ZERO_OID) return oid;
      const pathSensitive = isPathSensitiveRebrandTarget(mappedPath);
      const cacheKey = `${oid}:${mode}:${pathSensitive ? mappedPath : ""}`;
      const cached = cacheKeyToOid.get(cacheKey);
      if (cached !== undefined) return cached;

      const raw = rawBlobs.get(oid);
      if (!raw) {
        throw new Error(`Missing blob ${oid} for ${mappedPath}`);
      }
      const transformed = transformBlobBytes(raw, mode, mappedPath);
      if (transformed === raw) {
        cacheKeyToOid.set(cacheKey, oid);
        return oid;
      }

      const tempPath = join(scratch, `blob-${pendingWrites.length}.bin`);
      writeFileSync(tempPath, transformed);
      pendingWrites.push({ key: cacheKey, tempPath });
      cacheKeyToOid.set(cacheKey, "__PENDING__");
      return "__PENDING__";
    };

    // First pass: schedule all changed blobs for batched hash-object.
    for (const entry of entries) {
      if (entry.status !== "A") {
        resolveRebrandedOid(entry.srcOid, entry.srcMode, entry.mappedPath);
      }
      if (entry.status !== "D") {
        resolveRebrandedOid(entry.dstOid, entry.dstMode, entry.mappedPath);
      }
    }

    if (pendingWrites.length > 0) {
      const hashInput = `${pendingWrites.map((item) => item.tempPath).join("\n")}\n`;
      const hashOut = runGit(repoRoot, ["hash-object", "-w", "--stdin-paths"], {
        input: hashInput,
      }).trim();
      const hashedOids = hashOut.split("\n");
      if (hashedOids.length !== pendingWrites.length) {
        throw new Error(
          `git hash-object returned ${hashedOids.length} OIDs for ${pendingWrites.length} blobs.`,
        );
      }
      for (let i = 0; i < pendingWrites.length; i += 1) {
        cacheKeyToOid.set(pendingWrites[i]!.key, hashedOids[i]!.trim());
      }
    }

    const baseRemovals: string[] = [];
    const baseUpdates: string[] = [];
    const targetRemovals: string[] = [];
    const targetUpdates: string[] = [];

    for (const entry of entries) {
      if (entry.status === "A") {
        baseRemovals.push(`0 ${ZERO_OID}\t${entry.mappedPath}\0`);
        const dstOid = resolveRebrandedOid(entry.dstOid, entry.dstMode, entry.mappedPath);
        targetUpdates.push(`${entry.dstMode} ${dstOid}\t${entry.mappedPath}\0`);
      } else if (entry.status === "D") {
        const srcOid = resolveRebrandedOid(entry.srcOid, entry.srcMode, entry.mappedPath);
        baseUpdates.push(`${entry.srcMode} ${srcOid}\t${entry.mappedPath}\0`);
        targetRemovals.push(`0 ${ZERO_OID}\t${entry.mappedPath}\0`);
      } else {
        const srcOid = resolveRebrandedOid(entry.srcOid, entry.srcMode, entry.mappedPath);
        const dstOid = resolveRebrandedOid(entry.dstOid, entry.dstMode, entry.mappedPath);
        baseUpdates.push(`${entry.srcMode} ${srcOid}\t${entry.mappedPath}\0`);
        targetUpdates.push(`${entry.dstMode} ${dstOid}\t${entry.mappedPath}\0`);
      }
    }

    const buildTreeFromHead = (
      indexName: string,
      removals: readonly string[],
      updates: readonly string[],
    ): string => {
      const indexFile = join(scratch, indexName);
      const env = { GIT_INDEX_FILE: indexFile };
      runGit(repoRoot, ["read-tree", "HEAD"], { env });
      if (removals.length > 0) {
        runGit(repoRoot, ["update-index", "-z", "--index-info"], {
          env,
          input: removals.join(""),
        });
      }
      if (updates.length > 0) {
        runGit(repoRoot, ["update-index", "-z", "--index-info"], {
          env,
          input: updates.join(""),
        });
      }
      return runGit(repoRoot, ["write-tree"], { env }).trim();
    };

    const baseTree = buildTreeFromHead("base.index", baseRemovals, baseUpdates);
    const targetTree = buildTreeFromHead("target.index", targetRemovals, targetUpdates);
    return { baseTree, targetTree };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function parseMergeTreeOutput(output: string): {
  readonly resultTree: string;
  readonly stageEntries: readonly string[];
  readonly conflictedFiles: readonly string[];
  readonly conflictMessages: readonly string[];
} {
  const parts = output.split("\0");
  const resultTree = parts[0]?.trim() ?? "";
  if (!/^[0-9a-f]{40}$/i.test(resultTree)) {
    throw new Error(`Unexpected git merge-tree output: ${output.slice(0, 200)}`);
  }
  const stageEntries: string[] = [];
  const conflictedSet = new Set<string>();
  let index = 1;
  while (index < parts.length && parts[index] !== "") {
    const entry = parts[index]!;
    stageEntries.push(entry);
    const tab = entry.indexOf("\t");
    if (tab !== -1) {
      conflictedSet.add(entry.slice(tab + 1));
    }
    index += 1;
  }

  // Informational messages follow the empty NUL separator:
  // <num-paths>\0<path1>\0...<conflict-type>\0<message>\0
  const conflictMessages: string[] = [];
  index += 1;
  while (index < parts.length && parts[index] !== "") {
    const count = Number.parseInt(parts[index]!, 10);
    if (!Number.isFinite(count) || count < 0) break;
    const messageIndex = index + 1 + count + 1;
    const message = parts[messageIndex]?.trim();
    if (message && !message.startsWith("Auto-merging ")) {
      conflictMessages.push(message);
    }
    index = messageIndex + 1;
  }

  return {
    resultTree,
    stageEntries,
    conflictedFiles: Array.from(conflictedSet).toSorted(),
    conflictMessages,
  };
}

function listChangedFilesBetweenTrees(
  repoRoot: string,
  fromTree: string,
  toTree: string,
): readonly SyncChangedFile[] {
  const raw = runGit(repoRoot, [
    "diff-tree",
    "-r",
    "--no-renames",
    "--name-status",
    "-z",
    fromTree,
    toTree,
  ]);
  if (!raw) return [];
  const parts = raw.split("\0");
  const changed: SyncChangedFile[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i]!;
    const filePath = parts[i + 1]!;
    if (status && filePath) {
      changed.push({ status, path: filePath });
    }
  }
  return changed;
}

export function runUpstreamSync(repoRoot: string, options: SyncRunOptions = {}): SyncRunResult {
  const manifest = readSyncManifest(repoRoot);
  if (!options.dryRun && !options.allowDirty) {
    const porcelain = runGit(repoRoot, ["status", "--porcelain"]).trim();
    if (porcelain.length > 0) {
      throw new Error(
        "Working tree is dirty. Commit or stash changes before running upstream:sync (or pass --allow-dirty).",
      );
    }
  }

  const targetSha = resolveTargetCommit(repoRoot, manifest, {
    target: options.target,
    noFetch: options.noFetch,
  });

  if (targetSha === manifest.lastSyncedSha) {
    return {
      status: "up-to-date",
      lastSyncedSha: manifest.lastSyncedSha,
      targetSha,
      changedFiles: [],
      conflictedFiles: [],
      conflictMessages: [],
    };
  }

  const allEntries = listDiffTreeEntries(repoRoot, manifest.lastSyncedSha, targetSha);
  const includedEntries = allEntries.filter(
    (entry) =>
      !matchesExcludePath(entry.origPath, manifest.excludePaths) &&
      !matchesExcludePath(entry.mappedPath, manifest.excludePaths),
  );

  const { baseTree, targetTree } = buildSyntheticTrees(repoRoot, includedEntries);

  const mergeResult = runGitRaw(repoRoot, [
    "merge-tree",
    "--write-tree",
    "-z",
    `--merge-base=${baseTree}`,
    "HEAD",
    targetTree,
  ]);
  if (mergeResult.status !== 0 && mergeResult.status !== 1) {
    throw new Error(
      `git merge-tree failed (exit ${mergeResult.status}): ${mergeResult.stderr.trim()}`,
    );
  }

  const parsed = parseMergeTreeOutput(mergeResult.stdout.toString("utf8"));
  const changedFiles = listChangedFilesBetweenTrees(repoRoot, "HEAD", parsed.resultTree);
  const hasConflicts = mergeResult.status === 1 || parsed.conflictedFiles.length > 0;

  if (options.dryRun) {
    return {
      status: hasConflicts ? "dry-run-conflicts" : "dry-run-clean",
      lastSyncedSha: manifest.lastSyncedSha,
      targetSha,
      changedFiles,
      conflictedFiles: parsed.conflictedFiles,
      conflictMessages: parsed.conflictMessages,
    };
  }

  // Apply the merged tree cleanly to both the real index and working tree.
  runGit(repoRoot, ["read-tree", "-m", "-u", "HEAD", parsed.resultTree]);

  if (hasConflicts) {
    // Preserve conflict markers on disk and restore native unmerged stages (1/2/3)
    // in the index so `git status` shows conflicts and `git commit` blocks until resolved.
    const indexInfo = [
      ...parsed.conflictedFiles.map((filePath) => `0 ${ZERO_OID}\t${filePath}\0`),
      ...parsed.stageEntries.map((entry) => `${entry}\0`),
    ].join("");
    if (indexInfo.length > 0) {
      runGit(repoRoot, ["update-index", "-z", "--index-info"], { input: indexInfo });
    }
    return {
      status: "conflicts",
      lastSyncedSha: manifest.lastSyncedSha,
      targetSha,
      changedFiles,
      conflictedFiles: parsed.conflictedFiles,
      conflictMessages: parsed.conflictMessages,
    };
  }

  const now = options.now ?? (() => new Date().toISOString());
  writeSyncManifest(repoRoot, {
    ...manifest,
    lastSyncedSha: targetSha,
    codemodVersion: REBRAND_CODEMOD_VERSION,
    lastSyncedAt: now(),
  });

  return {
    status: "synced",
    lastSyncedSha: manifest.lastSyncedSha,
    targetSha,
    changedFiles,
    conflictedFiles: [],
    conflictMessages: [],
  };
}

interface ParsedCliArgs {
  readonly mode: "check" | "sync" | "help";
  readonly json: boolean;
  readonly dryRun: boolean;
  readonly allowDirty: boolean;
  readonly noFetch: boolean;
  readonly target?: string;
}

function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let mode: "check" | "sync" | "help" | null = null;
  let json = false;
  let dryRun = false;
  let allowDirty = false;
  let noFetch = false;
  let target: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--check") {
      mode = "check";
    } else if (arg === "--sync") {
      mode = "sync";
    } else if (arg === "--help" || arg === "-h") {
      mode = "help";
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--allow-dirty") {
      allowDirty = true;
    } else if (arg === "--no-fetch") {
      noFetch = true;
    } else if (arg === "--target") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error("--target requires a commit SHA or ref.");
      }
      target = value;
      i += 1;
    } else if (arg.startsWith("--target=")) {
      target = arg.slice("--target=".length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    mode: mode ?? "help",
    json,
    dryRun,
    allowDirty,
    noFetch,
    ...(target !== undefined ? { target } : {}),
  };
}

function printUsage(): void {
  console.log(
    [
      "Usage: node scripts/sync-upstream.ts <--check | --sync> [options]",
      "",
      "One-way upstream parity tool (pull-only from upstream into Qooqi).",
      "",
      "Modes:",
      "  --check             Fetch upstream read-only and print drift report.",
      "  --sync              Run stateless 3-way synthetic merge into working tree.",
      "",
      "Options:",
      "  --target <sha|ref>  Override target upstream commit SHA or ref.",
      "  --dry-run           (--sync) Simulate 3-way merge without modifying files.",
      "  --allow-dirty       (--sync) Allow syncing with uncommitted local edits.",
      "  --no-fetch          Skip network fetch and use already-fetched refs.",
      "  --json              Emit machine-readable JSON output.",
      "  -h, --help          Show this help message.",
    ].join("\n"),
  );
}

function main(argv: readonly string[]): number {
  const args = parseCliArgs(argv);
  if (args.mode === "help") {
    printUsage();
    return 0;
  }

  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  if (args.mode === "check") {
    const manifest = readSyncManifest(repoRoot);
    const targetSha = resolveTargetCommit(repoRoot, manifest, {
      ...(args.target !== undefined ? { target: args.target } : {}),
      noFetch: args.noFetch,
    });
    const report = computeDriftReport(repoRoot, manifest, targetSha);
    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      process.stdout.write(formatDriftReport(report));
    }
    return 0;
  }

  const result = runUpstreamSync(repoRoot, {
    ...(args.target !== undefined ? { target: args.target } : {}),
    dryRun: args.dryRun,
    allowDirty: args.allowDirty,
    noFetch: args.noFetch,
  });

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.status === "up-to-date") {
    console.log(`Already synced to upstream ${result.targetSha}.`);
  } else if (result.status === "dry-run-clean") {
    console.log(
      `Dry-run clean: ${result.changedFiles.length} files would change (${result.lastSyncedSha.slice(0, 9)}..${result.targetSha.slice(0, 9)}).`,
    );
  } else if (result.status === "dry-run-conflicts") {
    console.error(
      `Dry-run detected ${result.conflictedFiles.length} conflict(s) (${result.lastSyncedSha.slice(0, 9)}..${result.targetSha.slice(0, 9)}):`,
    );
    for (const file of result.conflictedFiles) console.error(`  - ${file}`);
    for (const msg of result.conflictMessages) console.error(`  ${msg}`);
  } else if (result.status === "synced") {
    console.log(
      `Synced cleanly to upstream ${result.targetSha} (${result.changedFiles.length} files updated; ${SYNC_MANIFEST_FILE} updated).`,
    );
  } else if (result.status === "conflicts") {
    console.error(
      `Sync applied ${result.changedFiles.length} file changes with ${result.conflictedFiles.length} conflict(s):`,
    );
    for (const file of result.conflictedFiles) console.error(`  - ${file}`);
    for (const msg of result.conflictMessages) console.error(`  ${msg}`);
    console.error(
      `\nResolve the conflicts above, stage them, update ${SYNC_MANIFEST_FILE} lastSyncedSha to ${result.targetSha}, then run verification checks.`,
    );
  }

  return result.status === "conflicts" || result.status === "dry-run-conflicts" ? 1 : 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
