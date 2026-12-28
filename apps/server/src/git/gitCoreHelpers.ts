import {
  Data,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Path,
  PlatformError,
  Ref,
  Result,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import * as nodeFs from "node:fs/promises";
import * as nodePath from "node:path";
import { type GitBlameLineResult, type GitRecentCommit } from "@qooqi/contracts";
import { decodeJsonResult } from "@qooqi/shared/schemaJson";

import { GitCommandError } from "./Errors.ts";
import { countTextFileLines, summarizeGitNumstatOutputs } from "./gitStatusParsing.ts";
import {
  type ExecuteGitProgress,
  type ExecuteGitInput,
  type ExecuteGitResult,
  type GitWorkingTreePatch,
} from "./Services/GitCore.ts";

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
export const GIT_MUTATION_OPTIONS = { timeoutMs: null, outputMode: "truncate" } as const;
// Failures used to use Duration.zero, re-running `git fetch` on every git.status and causing a fetch storm for unreachable remotes (#515).
const STATUS_UPSTREAM_REFRESH_INTERVAL = Duration.seconds(15);
const STATUS_UPSTREAM_REFRESH_FAILURE_INTERVAL = Duration.seconds(30);
const STATUS_UPSTREAM_REFRESH_FAILURE_INTERVAL_MAX = Duration.seconds(300);
// 5s was below realistic authenticated-fetch cost on Windows (credential helper latency); aligned with the success refresh interval.
export const STATUS_UPSTREAM_REFRESH_TIMEOUT = Duration.seconds(15);
export const STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY = 2_048;
// A new chat waits for this fetch, so a slow remote must fall back quickly.
export const WORKTREE_BASE_REFRESH_TIMEOUT = Duration.seconds(5);
export type StatusUpstreamRefreshResult = "refreshed" | "failed" | "skipped" | "missing-remote";

interface StatusUpstreamRefreshCacheKeyFields {
  readonly cwd: string;
  readonly upstreamRef: string;
  readonly remoteName: string;
  readonly upstreamBranch: string;
}

// NUL cannot appear in filesystem paths or git refs, so it is an unambiguous
// separator for the composite backoff key.
function statusUpstreamRefreshBackoffMapKey(key: StatusUpstreamRefreshCacheKeyFields): string {
  return `${key.cwd}\u0000${key.upstreamRef}\u0000${key.remoteName}\u0000${key.upstreamBranch}`;
}

export function makeStatusUpstreamRefreshCacheTimeToLive() {
  const consecutiveFailures = new Map<string, number>();
  return {
    getFailureCount(key: StatusUpstreamRefreshCacheKeyFields): number {
      return consecutiveFailures.get(statusUpstreamRefreshBackoffMapKey(key)) ?? 0;
    },
    timeToLive(
      exit: Exit.Exit<StatusUpstreamRefreshResult, never>,
      key: StatusUpstreamRefreshCacheKeyFields,
    ): Duration.Duration {
      const mapKey = statusUpstreamRefreshBackoffMapKey(key);
      if (Exit.isSuccess(exit) && exit.value === "skipped") return Duration.seconds(1);
      if (Exit.isSuccess(exit) && (exit.value === "refreshed" || exit.value === "missing-remote")) {
        consecutiveFailures.delete(mapKey);
        return STATUS_UPSTREAM_REFRESH_INTERVAL;
      }
      const failures = consecutiveFailures.get(mapKey) ?? 0;
      consecutiveFailures.delete(mapKey);
      consecutiveFailures.set(mapKey, Math.min(failures + 1, 5));
      if (consecutiveFailures.size > STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY) {
        consecutiveFailures.delete(consecutiveFailures.keys().next().value!);
      }
      return Duration.millis(
        Math.min(
          Duration.toMillis(STATUS_UPSTREAM_REFRESH_FAILURE_INTERVAL) * 2 ** failures,
          Duration.toMillis(STATUS_UPSTREAM_REFRESH_FAILURE_INTERVAL_MAX),
        ),
      );
    },
  };
}
export const DEFAULT_BASE_BRANCH_CANDIDATES = ["main", "master"] as const;
export const EMPTY_TREE_OBJECT_ID = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const RECENT_COMMIT_FIELD_SEPARATOR = "\u001f";
export const UNCOMMITTED_BLAME_RESULT: GitBlameLineResult = {
  sha: "0".repeat(40),
  shortSha: "",
  author: "",
  authorEmail: "",
  authorTime: "",
  summary: "",
  uncommitted: true,
};
export const WORKING_TREE_DIFF_TIMEOUT_MS = 15_000;
export const BLAME_LINE_TIMEOUT_MS = 10_000;
export const MAX_UNTRACKED_DIFF_CONCURRENCY = 4;
const GIT_BINARY_SNIFF_BYTES = 8000;
const GIT_BIG_FILE_THRESHOLD_BYTES = 512 * 1024 * 1024;
const UNTRACKED_NUMSTAT_READ_CHUNK_BYTES = 64 * 1024;
// Budget for paths passed on one `check-attr` command line (Windows caps at 32K chars).
export const CHECK_ATTR_ARGUMENT_BUDGET_BYTES = 16 * 1024;
export const MAX_QUEUED_REPOSITORY_MUTATIONS = 64;
export const MOVE_AWARE_WORKING_TREE_STATUS_TIMEOUT_MS = 15_000;
export const AUTO_DETACHED_WORKTREE_DIRNAME = "qooqi";
export const WORKTREE_OWNERSHIP_MARKER = "qooqi-agent-gateway-owner.json";
export const WORKTREE_TRANSFER_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
export const WORKTREE_TRANSFER_READ_OPTIONS = {
  timeoutMs: null,
  maxOutputBytes: WORKTREE_TRANSFER_MAX_OUTPUT_BYTES,
} as const;
export const NON_REPOSITORY_STATUS_DETAILS = Object.freeze({
  isRepo: false,
  hasOriginRemote: false,
  isDefaultBranch: false,
  branch: null,
  upstreamRef: null,
  upstreamBranch: null,
  configuredPrBaseBranch: null,
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
});

type TraceTailState = {
  processedBytes: number;
  /** Trailing bytes after the last newline, kept raw so a multibyte character split across reads survives. */
  remainder: Uint8Array;
};

const NEWLINE_BYTE = 0x0a;

function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  if (left.length === 0) return right;
  if (right.length === 0) return left;
  const combined = new Uint8Array(left.length + right.length);
  combined.set(left, 0);
  combined.set(right, left.length);
  return combined;
}

export class StatusUpstreamRefreshCacheKey extends Data.Class<StatusUpstreamRefreshCacheKeyFields> {}

export interface ExecuteGitOptions {
  timeoutMs?: number | null | undefined;
  allowNonZeroExit?: boolean | undefined;
  fallbackErrorMessage?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  progress?: ExecuteGitProgress | undefined;
  maxOutputBytes?: number | undefined;
  outputMode?: "error" | "truncate" | undefined;
}

export type WorkingTreeStatSummary = ReturnType<typeof summarizeGitNumstatOutputs>;

export function resolveGitPath(cwd: string, gitPath: string): string {
  return nodePath.isAbsolute(gitPath) ? gitPath : nodePath.join(cwd, gitPath);
}

export function hasNodeErrorCode(cause: unknown, code: string): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    (cause as { code?: unknown }).code === code
  );
}

export const isVanishedPathError = (cause: unknown) =>
  hasNodeErrorCode(cause, "ENOENT") || hasNodeErrorCode(cause, "ENOTDIR");

export async function readUntrackedNumstatLines(
  absolutePath: string,
  options?: { readonly binarySniffBytes?: number | null },
): Promise<number | "binary" | null> {
  const binarySniffBytes =
    options?.binarySniffBytes === undefined ? GIT_BINARY_SNIFF_BYTES : options.binarySniffBytes;
  const stat = await nodeFs.lstat(absolutePath).catch((cause: unknown) => {
    if (isVanishedPathError(cause)) return null;
    throw cause;
  });
  if (stat === null) return null;
  if (stat.isSymbolicLink()) {
    const target = await nodeFs
      .readlink(absolutePath, { encoding: "buffer" })
      .catch((cause: unknown) => {
        if (isVanishedPathError(cause)) return null;
        throw cause;
      });
    return target === null ? null : countTextFileLines(new Uint8Array(target));
  }
  if (!stat.isFile()) {
    throw new Error(`Could not access '${absolutePath}': not a regular file`);
  }
  if (stat.size > GIT_BIG_FILE_THRESHOLD_BYTES) return "binary";
  const handle = await nodeFs.open(absolutePath, "r").catch((cause: unknown) => {
    if (isVanishedPathError(cause)) return null;
    throw cause;
  });
  if (handle === null) return null;
  try {
    const buffer = Buffer.allocUnsafe(UNTRACKED_NUMSTAT_READ_CHUNK_BYTES);
    let offset = 0;
    let lineFeeds = 0;
    let lastByte = -1;
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      if (bytesRead === 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      if (binarySniffBytes === null) {
        if (chunk.includes(0)) {
          return "binary";
        }
      } else if (
        offset < binarySniffBytes &&
        chunk.subarray(0, binarySniffBytes - offset).includes(0)
      ) {
        return "binary";
      }
      for (let index = chunk.indexOf(10); index >= 0; index = chunk.indexOf(10, index + 1)) {
        lineFeeds += 1;
      }
      lastByte = chunk[bytesRead - 1]!;
      offset += bytesRead;
    }
    if (offset === 0) return 0;
    return lastByte === 10 ? lineFeeds : lineFeeds + 1;
  } finally {
    await handle.close();
  }
}

export async function countUntrackedStatusLines(absolutePath: string): Promise<number> {
  const counted = await readUntrackedNumstatLines(absolutePath, { binarySniffBytes: null });
  return typeof counted === "number" ? counted : 0;
}

export function formatUntrackedNumstatRecord(filePath: string, lines: number | "binary"): string {
  const counts = lines === "binary" ? "-\t-" : `${lines}\t0`;
  return `${counts}\t\0/dev/null\0${filePath}\0`;
}

function truncateUtf8Prefix(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const encoded = Buffer.from(value, "utf8");
  if (encoded.byteLength <= maxBytes) return value;

  let prefixEnd = maxBytes;
  while (prefixEnd > 0 && ((encoded[prefixEnd] ?? 0) & 0xc0) === 0x80) {
    prefixEnd -= 1;
  }
  return encoded.subarray(0, prefixEnd).toString("utf8");
}

export interface PatchAccumulator {
  readonly chunks: string[];
  bytes: number;
  truncated: boolean;
  endsWithNewline: boolean;
}

export function makePatchAccumulator(): PatchAccumulator {
  return { chunks: [], bytes: 0, truncated: false, endsWithNewline: false };
}

export function appendPatchSegment(
  accumulator: PatchAccumulator,
  segment: string,
  segmentTruncated: boolean,
  maxOutputBytes: number,
): void {
  if (accumulator.truncated) return;
  if (segment.length === 0) {
    accumulator.truncated = segmentTruncated;
    return;
  }

  if (accumulator.bytes > 0 && !accumulator.endsWithNewline) {
    if (accumulator.bytes >= maxOutputBytes) {
      accumulator.truncated = true;
      return;
    }
    accumulator.chunks.push("\n");
    accumulator.bytes += 1;
    accumulator.endsWithNewline = true;
  }

  const segmentBytes = Buffer.byteLength(segment, "utf8");
  const remainingBytes = maxOutputBytes - accumulator.bytes;
  const retained =
    segmentBytes <= remainingBytes ? segment : truncateUtf8Prefix(segment, remainingBytes);
  const retainedBytes = retained === segment ? segmentBytes : Buffer.byteLength(retained, "utf8");
  if (retained.length > 0) {
    accumulator.chunks.push(retained);
    accumulator.bytes += retainedBytes;
    accumulator.endsWithNewline = retained.endsWith("\n");
  }
  accumulator.truncated = segmentTruncated || retainedBytes < segmentBytes;
}

export function toWorkingTreePatch(accumulator: PatchAccumulator): GitWorkingTreePatch {
  return {
    patch: accumulator.chunks.join(""),
    truncated: accumulator.truncated,
  };
}

export function parseBranchLine(line: string): { name: string; current: boolean } | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;

  const name = trimmed.replace(/^[*+]\s+/, "");
  if (name.includes(" -> ") || name.startsWith("(")) return null;

  return {
    name,
    current: trimmed.startsWith("* "),
  };
}

export function parseRecentCommitLines(stdout: string): ReadonlyArray<GitRecentCommit> {
  const commits: GitRecentCommit[] = [];
  for (const line of stdout.split("\n")) {
    if (line.length === 0) continue;
    const [sha = "", shortSha = "", subject = "", committedAt = ""] = line.split(
      RECENT_COMMIT_FIELD_SEPARATOR,
    );
    if (sha.length === 0 || shortSha.length === 0) continue;
    commits.push({ sha, shortSha, subject, committedAt });
  }
  return commits;
}

export function parseRemoteNames(stdout: string): ReadonlyArray<string> {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .toSorted((a, b) => b.length - a.length);
}

export function sanitizeRemoteName(value: string): string {
  const sanitized = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return sanitized.length > 0 ? sanitized : "fork";
}

export function normalizeRemoteUrl(value: string): string {
  return value
    .trim()
    .replace(/\/+$/g, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
}

export function parseRemoteFetchUrls(stdout: string): Map<string, string> {
  const remotes = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(trimmed);
    if (!match) continue;
    const [, remoteName = "", remoteUrl = "", direction = ""] = match;
    if (direction !== "fetch" || remoteName.length === 0 || remoteUrl.length === 0) {
      continue;
    }
    remotes.set(remoteName, remoteUrl);
  }
  return remotes;
}

export function parseRemoteRefWithRemoteNames(
  branchName: string,
  remoteNames: ReadonlyArray<string>,
): { remoteRef: string; remoteName: string; localBranch: string } | null {
  const trimmedBranchName = branchName.trim();
  if (trimmedBranchName.length === 0) return null;

  for (const remoteName of remoteNames) {
    const remotePrefix = `${remoteName}/`;
    if (!trimmedBranchName.startsWith(remotePrefix)) {
      continue;
    }
    const localBranch = trimmedBranchName.slice(remotePrefix.length).trim();
    if (localBranch.length === 0) {
      return null;
    }
    return {
      remoteRef: trimmedBranchName,
      remoteName,
      localBranch,
    };
  }

  return null;
}

// Explicit remote-tracking refs are sufficient for background refreshes. FETCH_HEAD
// belongs to user fetch workflows that may still be resolving its commit.
export function upstreamFetchArgs(upstream: {
  upstreamRef: string;
  remoteName: string;
  upstreamBranch: string;
}): string[] {
  return [
    "fetch",
    "--quiet",
    "--no-tags",
    "--no-write-fetch-head",
    upstream.remoteName,
    `+refs/heads/${upstream.upstreamBranch}:refs/remotes/${upstream.upstreamRef}`,
  ];
}

export function parseTrackingBranchByUpstreamRef(
  stdout: string,
  upstreamRef: string,
): string | null {
  for (const line of stdout.split("\n")) {
    const trimmedLine = line.trim();
    if (trimmedLine.length === 0) {
      continue;
    }
    const [branchNameRaw, upstreamBranchRaw = ""] = trimmedLine.split("\t");
    const branchName = branchNameRaw?.trim() ?? "";
    const upstreamBranch = upstreamBranchRaw.trim();
    if (branchName.length === 0 || upstreamBranch.length === 0) {
      continue;
    }
    if (upstreamBranch === upstreamRef) {
      return branchName;
    }
  }

  return null;
}

export function deriveLocalBranchNameFromRemoteRef(branchName: string): string | null {
  const separatorIndex = branchName.indexOf("/");
  if (separatorIndex <= 0 || separatorIndex === branchName.length - 1) {
    return null;
  }
  const localBranch = branchName.slice(separatorIndex + 1).trim();
  return localBranch.length > 0 ? localBranch : null;
}

export function commandLabel(args: readonly string[]): string {
  return `git ${args.join(" ")}`;
}

export function parseDefaultBranchFromRemoteHeadRef(
  value: string,
  remoteName: string,
): string | null {
  const trimmed = value.trim();
  const prefix = `refs/remotes/${remoteName}/`;
  if (!trimmed.startsWith(prefix)) {
    return null;
  }
  const branch = trimmed.slice(prefix.length).trim();
  return branch.length > 0 ? branch : null;
}

export function createGitCommandError(
  operation: string,
  cwd: string,
  args: readonly string[],
  detail: string,
  cause?: unknown,
): GitCommandError {
  return new GitCommandError({
    operation,
    command: commandLabel(args),
    cwd,
    detail,
    ...(cause !== undefined ? { cause } : {}),
  });
}

export function isSuccessfulNoIndexDiff(result: ExecuteGitResult): boolean {
  // `--no-index` exits 1 for a normal difference and for some read errors; stderr is not decisive since Git may emit advisory warnings.
  return result.code === 0 || (result.code === 1 && result.stdout.length > 0);
}

const DIRTY_WORKTREE_PATTERN =
  /Your local changes to the following files would be overwritten by (?:checkout|merge):\s*([\s\S]*?)Please commit your changes or stash them/;
const UNTRACKED_OVERWRITE_PATTERN =
  /The following untracked working tree files would be overwritten by (?:checkout|merge):\s*([\s\S]*?)Please move or remove them/;

export function parseDirtyWorktreeFiles(stderr: string): string[] | null {
  const match = DIRTY_WORKTREE_PATTERN.exec(stderr) ?? UNTRACKED_OVERWRITE_PATTERN.exec(stderr);
  if (!match?.[1]) return null;
  const files = match[1]
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return files.length > 0 ? files : null;
}

export function explainPullBlockedByLocalChanges(error: GitCommandError): string | null {
  const files = parseDirtyWorktreeFiles(error.detail);
  if (!files) return null;
  const fileList = files.map((file) => `  - ${file}`).join("\n");
  return `Local changes block pull. Commit or stash these files first:\n${fileList}`;
}

export function parseNonEmptyLineList(input: string): string[] {
  return input
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export type StashEntry = {
  ref: string;
  hash: string;
};

export function parseStashEntries(input: string): StashEntry[] {
  return parseNonEmptyLineList(input).flatMap((line) => {
    const [ref, hash] = line.split(" ");
    return ref && hash ? [{ ref, hash }] : [];
  });
}

export function toGitCommandError(
  input: Pick<ExecuteGitInput, "operation" | "cwd" | "args">,
  detail: string,
) {
  return (cause: unknown) =>
    Schema.is(GitCommandError)(cause)
      ? cause
      : new GitCommandError({
          operation: input.operation,
          command: commandLabel(input.args),
          cwd: input.cwd,
          detail: `${cause instanceof Error && cause.message.length > 0 ? cause.message : "Unknown error"} - ${detail}`,
          ...(cause !== undefined ? { cause } : {}),
        });
}

interface Trace2Monitor {
  readonly env: NodeJS.ProcessEnv;
  readonly flush: Effect.Effect<void, never>;
}

function trace2ChildKey(record: Record<string, unknown>): string | null {
  const childId = record.child_id;
  if (typeof childId === "number" || typeof childId === "string") {
    return String(childId);
  }
  const hookName = record.hook_name;
  return typeof hookName === "string" && hookName.trim().length > 0 ? hookName.trim() : null;
}

const Trace2Record = Schema.Record(Schema.String, Schema.Unknown);

export const createTrace2Monitor = Effect.fn(function* (
  input: Pick<ExecuteGitInput, "operation" | "cwd" | "args">,
  progress: ExecuteGitProgress | undefined,
): Effect.fn.Return<
  Trace2Monitor,
  PlatformError.PlatformError,
  Scope.Scope | FileSystem.FileSystem | Path.Path
> {
  if (!progress?.onHookStarted && !progress?.onHookFinished) {
    return {
      env: {},
      flush: Effect.void,
    };
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const traceFilePath = yield* fs.makeTempFileScoped({
    prefix: `qooqi-git-trace2-${process.pid}-`,
    suffix: ".json",
  });
  const hookStartByChildKey = new Map<string, { hookName: string; startedAtMs: number }>();
  const traceTailState = yield* Ref.make<TraceTailState>({
    processedBytes: 0,
    remainder: new Uint8Array(0),
  });
  const traceDecoder = new TextDecoder();

  const handleTraceLine = (line: string) =>
    Effect.gen(function* () {
      const trimmedLine = line.trim();
      if (trimmedLine.length === 0) {
        return;
      }

      const traceRecord = decodeJsonResult(Trace2Record)(trimmedLine);
      if (Result.isFailure(traceRecord)) {
        yield* Effect.logDebug(
          `GitCore.trace2: failed to parse trace line for ${commandLabel(input.args)} in ${input.cwd}`,
          traceRecord.failure,
        );
        return;
      }

      if (traceRecord.success.child_class !== "hook") {
        return;
      }

      const event = traceRecord.success.event;
      const childKey = trace2ChildKey(traceRecord.success);
      if (childKey === null) {
        return;
      }
      const started = hookStartByChildKey.get(childKey);
      const hookNameFromEvent =
        typeof traceRecord.success.hook_name === "string"
          ? traceRecord.success.hook_name.trim()
          : "";
      const hookName = hookNameFromEvent.length > 0 ? hookNameFromEvent : (started?.hookName ?? "");
      if (hookName.length === 0) {
        return;
      }

      if (event === "child_start") {
        hookStartByChildKey.set(childKey, { hookName, startedAtMs: Date.now() });
        if (progress.onHookStarted) {
          yield* progress.onHookStarted(hookName);
        }
        return;
      }

      if (event === "child_exit") {
        hookStartByChildKey.delete(childKey);
        if (progress.onHookFinished) {
          const code = traceRecord.success.code;
          yield* progress.onHookFinished({
            hookName: started?.hookName ?? hookName,
            exitCode: typeof code === "number" && Number.isInteger(code) ? code : null,
            durationMs: started ? Math.max(0, Date.now() - started.startedAtMs) : null,
          });
        }
      }
    });

  const deltaMutex = yield* Semaphore.make(1);
  // Tail from the last consumed byte: whole-file reads on every watch event made the tail quadratic in trace size.
  const readTraceDelta = deltaMutex.withPermit(
    Effect.gen(function* () {
      const { processedBytes } = yield* Ref.get(traceTailState);
      const appended = yield* Stream.runFold(
        fs.stream(traceFilePath, { offset: processedBytes }),
        () => new Uint8Array(0),
        concatBytes,
      );
      if (appended.length === 0) {
        return;
      }
      yield* Effect.uninterruptible(
        Ref.modify(traceTailState, ({ processedBytes: consumed, remainder }) => {
          const combined = concatBytes(remainder, appended);
          const lastNewline = combined.lastIndexOf(NEWLINE_BYTE);
          if (lastNewline === -1) {
            return [[], { processedBytes: consumed + appended.length, remainder: combined }];
          }
          const lines = traceDecoder
            .decode(combined.subarray(0, lastNewline))
            .split("\n")
            .map((line) => line.replace(/\r$/, ""));
          return [
            lines,
            {
              processedBytes: consumed + appended.length,
              remainder: combined.slice(lastNewline + 1),
            },
          ];
        }).pipe(
          Effect.flatMap((lines) => Effect.forEach(lines, handleTraceLine, { discard: true })),
        ),
      );
    }).pipe(Effect.ignore({ log: true })),
  );
  const traceFileName = path.basename(traceFilePath);
  yield* Stream.runForEach(fs.watch(traceFilePath), (event) => {
    const eventPath = event.path;
    const isTargetTraceEvent =
      eventPath === traceFilePath ||
      eventPath === traceFileName ||
      path.basename(eventPath) === traceFileName;
    if (!isTargetTraceEvent) return Effect.void;
    return readTraceDelta;
  }).pipe(Effect.ignoreCause({ log: true }), Effect.forkScoped);

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* readTraceDelta;
      const finalLine = yield* Ref.modify(traceTailState, ({ processedBytes, remainder }) => [
        traceDecoder.decode(remainder).trim(),
        {
          processedBytes,
          remainder: new Uint8Array(0),
        },
      ]);
      if (finalLine.length > 0) {
        yield* handleTraceLine(finalLine);
      }
    }),
  );

  return {
    env: {
      GIT_TRACE2_EVENT: traceFilePath,
    },
    flush: readTraceDelta,
  };
});

export interface CollectedGitOutput {
  readonly text: string;
  readonly truncated: boolean;
}

export const collectGitOutput = Effect.fn(function* <E>(
  input: Pick<ExecuteGitInput, "operation" | "cwd" | "args">,
  stream: Stream.Stream<Uint8Array, E>,
  maxOutputBytes: number,
  onLine: ((line: string) => Effect.Effect<void, never>) | undefined,
  outputMode: "error" | "truncate",
  lineDelimiter: "\n" | "\0" = "\n",
): Effect.fn.Return<CollectedGitOutput, GitCommandError> {
  const decoder = new TextDecoder();
  let receivedBytes = 0;
  let retainedBytes = 0;
  let text = "";
  let truncated = false;
  let retainedPrefixComplete = false;

  const appendRetainedPrefix = (decoded: string) => {
    if (retainedPrefixComplete || decoded.length === 0) return;
    const decodedBytes = Buffer.byteLength(decoded, "utf8");
    const remainingBytes = maxOutputBytes - retainedBytes;
    const retained =
      decodedBytes <= remainingBytes ? decoded : truncateUtf8Prefix(decoded, remainingBytes);
    const appendedBytes = retained === decoded ? decodedBytes : Buffer.byteLength(retained, "utf8");
    text += retained;
    retainedBytes += appendedBytes;
    if (appendedBytes < decodedBytes) {
      retainedPrefixComplete = true;
      truncated = true;
    }
  };

  if (!onLine) {
    yield* Stream.runForEach(stream, (chunk) => {
      receivedBytes += chunk.byteLength;
      if (receivedBytes > maxOutputBytes) {
        truncated = true;
        if (outputMode === "error") {
          return Effect.fail(
            new GitCommandError({
              operation: input.operation,
              command: commandLabel(input.args),
              cwd: input.cwd,
              detail: `${commandLabel(input.args)} output exceeded ${maxOutputBytes} bytes and was truncated.`,
            }),
          );
        }
      }
      // Once the retained UTF-8 prefix is complete, keep draining the pipe so
      // the child can exit promptly without decoding bytes nobody reads.
      if (outputMode === "truncate" && retainedPrefixComplete) {
        return Effect.void;
      }
      appendRetainedPrefix(decoder.decode(chunk, { stream: true }));
      return Effect.void;
    }).pipe(Effect.mapError(toGitCommandError(input, "output stream failed.")));

    appendRetainedPrefix(decoder.decode());
    return { text, truncated };
  }

  let lineBuffer = "";
  const emitCompleteLines = (flush: boolean) =>
    Effect.gen(function* () {
      const length = lineBuffer.length;
      let cursor = 0;
      if (lineDelimiter === "\0") {
        let separatorIndex = lineBuffer.indexOf("\0", cursor);
        while (separatorIndex >= 0) {
          if (separatorIndex > cursor) {
            yield* onLine(lineBuffer.slice(cursor, separatorIndex));
          }
          cursor = separatorIndex + 1;
          separatorIndex = lineBuffer.indexOf("\0", cursor);
        }
      } else {
        let nextCr = lineBuffer.indexOf("\r", cursor);
        let nextLf = lineBuffer.indexOf("\n", cursor);
        while (nextCr >= 0 || nextLf >= 0) {
          let separatorIndex: number;
          let separatorWidth = 1;
          if (nextCr >= 0 && (nextLf < 0 || nextCr < nextLf)) {
            separatorIndex = nextCr;
            if (nextLf === nextCr + 1) {
              separatorWidth = 2;
            }
          } else {
            separatorIndex = nextLf;
          }
          if (separatorIndex > cursor) {
            yield* onLine(lineBuffer.slice(cursor, separatorIndex));
          }
          cursor = separatorIndex + separatorWidth;
          if (nextCr >= 0 && nextCr < cursor) {
            nextCr = lineBuffer.indexOf("\r", cursor);
          }
          if (nextLf >= 0 && nextLf < cursor) {
            nextLf = lineBuffer.indexOf("\n", cursor);
          }
        }
      }

      if (cursor > 0) {
        lineBuffer = cursor >= length ? "" : lineBuffer.slice(cursor);
      }

      if (flush && lineBuffer.length > 0) {
        const trailing =
          lineDelimiter === "\0"
            ? lineBuffer
            : lineBuffer.endsWith("\r")
              ? lineBuffer.slice(0, -1)
              : lineBuffer;
        lineBuffer = "";
        if (trailing.length > 0) {
          yield* onLine(trailing);
        }
      }
    });

  yield* Stream.runForEach(stream, (chunk) =>
    Effect.gen(function* () {
      receivedBytes += chunk.byteLength;
      if (receivedBytes > maxOutputBytes) {
        truncated = true;
        if (outputMode === "error") {
          return yield* new GitCommandError({
            operation: input.operation,
            command: commandLabel(input.args),
            cwd: input.cwd,
            detail: `${commandLabel(input.args)} output exceeded ${maxOutputBytes} bytes and was truncated.`,
          });
        }
      }
      const decoded = decoder.decode(chunk, { stream: true });
      appendRetainedPrefix(decoded);
      if (decoded.length > 0) {
        lineBuffer += decoded;
        const hasSeparator =
          lineDelimiter === "\0"
            ? decoded.includes("\0")
            : decoded.includes("\n") || decoded.includes("\r");
        if (hasSeparator) {
          yield* emitCompleteLines(false);
        }
      }
      if (outputMode === "truncate" && lineBuffer.length > maxOutputBytes) {
        lineBuffer = lineBuffer.slice(-maxOutputBytes);
      }
    }),
  ).pipe(Effect.mapError(toGitCommandError(input, "output stream failed.")));

  const remainder = decoder.decode();
  appendRetainedPrefix(remainder);
  lineBuffer += remainder;
  yield* emitCompleteLines(true);
  return { text, truncated };
});

export const spoolGitOutput = (
  input: Pick<ExecuteGitInput, "operation" | "cwd" | "args">,
  stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
  fileSystem: FileSystem.FileSystem,
  file: NonNullable<ExecuteGitInput["stdoutFile"]>,
) =>
  Effect.suspend(() => {
    let bytes = 0;
    return stream.pipe(
      Stream.tap((chunk) => {
        bytes += chunk.byteLength;
        return bytes <= file.maxBytes
          ? Effect.void
          : Effect.fail(new Error(`Git output exceeded ${file.maxBytes} bytes.`));
      }),
      Stream.run(fileSystem.sink(file.path, { flag: "wx", mode: 0o600 })),
      Effect.mapError(toGitCommandError(input, "could not write bounded binary output.")),
      Effect.as({ text: "", truncated: false }),
    );
  });
