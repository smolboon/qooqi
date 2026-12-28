import { Effect, FileSystem } from "effect";
import * as nodeFs from "node:fs/promises";
import * as nodePath from "node:path";
import { GIT_READ_FILE_AT_REV_MAX_BYTES } from "@qooqi/contracts";
import { isWorkspaceRelativePathSafe } from "@qooqi/shared/path";

import { GitCommandError } from "./Errors.ts";
import { parseGitBlamePorcelain } from "./gitBlameParsing.ts";
import { summarizeGitNumstatOutputs } from "./gitStatusParsing.ts";
import { type GitCoreShape, type ExecuteGitResult } from "./Services/GitCore.ts";

import {
  DEFAULT_MAX_OUTPUT_BYTES,
  EMPTY_TREE_OBJECT_ID,
  UNCOMMITTED_BLAME_RESULT,
  WORKING_TREE_DIFF_TIMEOUT_MS,
  BLAME_LINE_TIMEOUT_MS,
  MAX_UNTRACKED_DIFF_CONCURRENCY,
  CHECK_ATTR_ARGUMENT_BUDGET_BYTES,
  type ExecuteGitOptions,
  isVanishedPathError,
  readUntrackedNumstatLines,
  formatUntrackedNumstatRecord,
  type PatchAccumulator,
  makePatchAccumulator,
  appendPatchSegment,
  toWorkingTreePatch,
  commandLabel,
  createGitCommandError,
  isSuccessfulNoIndexDiff,
} from "./gitCoreHelpers.ts";

export function createGitCoreDiffOps(deps: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly executeGit: (
    operation: string,
    cwd: string,
    args: readonly string[],
    options?: ExecuteGitOptions,
  ) => Effect.Effect<ExecuteGitResult, GitCommandError>;
  readonly resolveBaseBranchForNoUpstream: (
    cwd: string,
    branch: string,
  ) => Effect.Effect<string | null, GitCommandError>;
  readonly statusDetails: GitCoreShape["statusDetails"];
}) {
  const { fileSystem, executeGit, resolveBaseBranchForNoUpstream, statusDetails } = deps;

  const listUntrackedFiles = (
    cwd: string,
    operationPrefix: string,
    env?: NodeJS.ProcessEnv,
    filePath?: string,
  ) =>
    executeGit(
      `${operationPrefix}.untrackedFiles`,
      cwd,
      [
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
        ...(filePath === undefined ? [] : ["--", `:(literal)${filePath}`]),
      ],
      { allowNonZeroExit: true, ...(env ? { env } : {}) },
    ).pipe(
      Effect.map((result) =>
        result.stdout
          .split("\0")
          // An untracked nested repository is listed as one `dir/` entry that `git diff` omits and `diff --no-index` cannot read, so skip it.
          .filter((entry) => entry.length > 0 && !entry.endsWith("/")),
      ),
    );

  const readUntrackedPatches = (
    cwd: string,
    operationPrefix: string,
    accumulator: PatchAccumulator,
    files?: ReadonlyArray<string>,
    maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  ) => {
    if (accumulator.truncated) {
      return Effect.succeed(toWorkingTreePatch(accumulator));
    }
    const resolveFiles: Effect.Effect<ReadonlyArray<string>, GitCommandError> = files
      ? Effect.succeed(files)
      : listUntrackedFiles(cwd, operationPrefix);
    return resolveFiles.pipe(
      Effect.flatMap((untrackedFiles) =>
        Effect.gen(function* () {
          // Sequential capture: parallel children would race for the shared budget and make the retained prefix nondeterministic.
          for (const filePath of untrackedFiles.toSorted()) {
            if (accumulator.truncated) break;
            const separatorBytes = accumulator.bytes > 0 && !accumulator.endsWithNewline ? 1 : 0;
            const remainingBytes = maxOutputBytes - accumulator.bytes - separatorBytes;
            if (remainingBytes <= 0) {
              accumulator.truncated = true;
              break;
            }

            const operation = `${operationPrefix}.untrackedPatch`;
            const args = [
              "diff",
              "--no-index",
              "--patch",
              "--no-color",
              "--no-ext-diff",
              "--no-textconv",
              "--src-prefix=a/",
              "--dst-prefix=b/",
              "--",
              "/dev/null",
              filePath,
            ];
            const result = yield* executeGit(operation, cwd, args, {
              allowNonZeroExit: true,
              timeoutMs: WORKING_TREE_DIFF_TIMEOUT_MS,
              maxOutputBytes: remainingBytes,
              outputMode: "truncate",
            });
            const stderr = result.stderr.trim();
            if (!isSuccessfulNoIndexDiff(result)) {
              return yield* createGitCommandError(
                operation,
                cwd,
                args,
                stderr.length > 0
                  ? stderr
                  : `${commandLabel(args)} failed: code=${result.code ?? "null"}`,
              );
            }
            appendPatchSegment(
              accumulator,
              result.stdout,
              result.stdoutTruncated === true,
              maxOutputBytes,
            );
          }
          return toWorkingTreePatch(accumulator);
        }),
      ),
    );
  };

  const readDiffAttributes = (cwd: string, operationPrefix: string, files: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const batches: string[][] = [];
      let batch: string[] = [];
      let batchBytes = 0;
      for (const filePath of files) {
        const bytes = Buffer.byteLength(filePath) + 1;
        if (batch.length > 0 && batchBytes + bytes > CHECK_ATTR_ARGUMENT_BUDGET_BYTES) {
          batches.push(batch);
          batch = [];
          batchBytes = 0;
        }
        batch.push(filePath);
        batchBytes += bytes;
      }
      if (batch.length > 0) batches.push(batch);
      const attributes = new Map<string, string>();
      for (const paths of batches) {
        const result = yield* executeGit(
          `${operationPrefix}.untrackedAttributes`,
          cwd,
          ["check-attr", "-z", "diff", "--", ...paths],
          { timeoutMs: WORKING_TREE_DIFF_TIMEOUT_MS },
        );
        const fields = result.stdout.split("\0");
        for (let index = 0; index + 2 < fields.length; index += 3) {
          if (fields[index + 2] !== "unspecified") {
            attributes.set(fields[index]!, fields[index + 2]!);
          }
        }
      }
      return attributes;
    });

  // Computed in-process: one Git process per file cost about 1 s of CPU per call with 200 untracked files.
  const readUntrackedNumstats = (
    cwd: string,
    operationPrefix: string,
    files?: ReadonlyArray<string>,
  ) => {
    const resolveFiles: Effect.Effect<ReadonlyArray<string>, GitCommandError> = files
      ? Effect.succeed(files)
      : listUntrackedFiles(cwd, operationPrefix);
    return resolveFiles.pipe(
      Effect.flatMap((untrackedFiles) =>
        Effect.gen(function* () {
          if (untrackedFiles.length === 0) return [];
          const diffAttributes = yield* readDiffAttributes(cwd, operationPrefix, untrackedFiles);
          const threshold = yield* executeGit(
            `${operationPrefix}.untrackedThreshold`,
            cwd,
            ["config", "--get", "core.bigFileThreshold"],
            { allowNonZeroExit: true, timeoutMs: WORKING_TREE_DIFF_TIMEOUT_MS },
          );
          if (threshold.code !== 0 && threshold.code !== 1) {
            return yield* createGitCommandError(
              `${operationPrefix}.untrackedThreshold`,
              cwd,
              ["config", "--get", "core.bigFileThreshold"],
              threshold.stderr.trim() || "Could not read Git's large-file threshold.",
            );
          }
          const records = yield* Effect.forEach(
            untrackedFiles,
            (filePath) => {
              if (threshold.code === 0 || diffAttributes.has(filePath)) {
                const operation = `${operationPrefix}.untrackedNumstat`;
                const args = ["diff", "--no-index", "--numstat", "-z", "--", "/dev/null", filePath];
                return executeGit(operation, cwd, args, {
                  allowNonZeroExit: true,
                  timeoutMs: WORKING_TREE_DIFF_TIMEOUT_MS,
                }).pipe(
                  Effect.flatMap((result) =>
                    Effect.gen(function* () {
                      if (isSuccessfulNoIndexDiff(result)) return result.stdout;
                      // Git exits 1 for unreadable paths too; only a confirmed vanished path may be skipped.
                      if (result.code === 1 && result.stdout.length === 0) {
                        const vanished = yield* Effect.promise(() =>
                          nodeFs.lstat(nodePath.join(cwd, filePath)).then(
                            () => false,
                            (cause: unknown) => isVanishedPathError(cause),
                          ),
                        );
                        if (vanished) return null;
                      }
                      return yield* createGitCommandError(
                        operation,
                        cwd,
                        args,
                        result.stderr.trim() ||
                          `${commandLabel(args)} failed: code=${result.code ?? "null"}`,
                      );
                    }),
                  ),
                );
              }
              return Effect.tryPromise({
                try: () => readUntrackedNumstatLines(nodePath.join(cwd, filePath)),
                catch: (cause) =>
                  createGitCommandError(
                    `${operationPrefix}.untrackedNumstat`,
                    cwd,
                    ["diff", "--no-index", "--numstat", "-z", "--", "/dev/null", filePath],
                    `Could not read untracked file '${filePath}': ${cause instanceof Error ? cause.message : String(cause)}`,
                    cause,
                  ),
              }).pipe(
                Effect.map((lines) =>
                  lines === null ? null : formatUntrackedNumstatRecord(filePath, lines),
                ),
              );
            },
            { concurrency: MAX_UNTRACKED_DIFF_CONCURRENCY },
          );
          return records.filter((record): record is string => record !== null);
        }),
      ),
    );
  };

  const resolveBranchMergeBase = (cwd: string) =>
    Effect.gen(function* () {
      const details = yield* statusDetails(cwd);
      const baseBranch =
        details.upstreamRef ??
        (details.branch
          ? yield* resolveBaseBranchForNoUpstream(cwd, details.branch).pipe(
              Effect.catch(() => Effect.succeed(null)),
            )
          : null);
      if (!baseBranch) {
        return yield* createGitCommandError(
          "GitCore.readBranchPatch.base",
          cwd,
          ["merge-base", "<base>", "HEAD"],
          "Cannot resolve a base branch for the current branch diff.",
        );
      }

      const mergeBase = yield* executeGit(
        "GitCore.readBranchPatch.mergeBase",
        cwd,
        ["merge-base", baseBranch, "HEAD"],
        {
          fallbackErrorMessage: "Cannot resolve the merge base for the current branch diff.",
        },
      ).pipe(Effect.map((result) => result.stdout.trim()));
      if (mergeBase.length === 0) {
        return yield* createGitCommandError(
          "GitCore.readBranchPatch.mergeBase",
          cwd,
          ["merge-base", baseBranch, "HEAD"],
          "Cannot resolve the merge base for the current branch diff.",
        );
      }
      return mergeBase;
    });

  const readUnstagedPatch: GitCoreShape["readUnstagedPatch"] = (cwd) =>
    Effect.gen(function* () {
      const tracked = yield* executeGit(
        "GitCore.readUnstagedPatch.trackedPatch",
        cwd,
        [
          "diff",
          "--patch",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--src-prefix=a/",
          "--dst-prefix=b/",
        ],
        {
          allowNonZeroExit: true,
          timeoutMs: WORKING_TREE_DIFF_TIMEOUT_MS,
          maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
          outputMode: "truncate",
        },
      );
      const accumulator = makePatchAccumulator();
      appendPatchSegment(
        accumulator,
        tracked.stdout,
        tracked.stdoutTruncated === true,
        DEFAULT_MAX_OUTPUT_BYTES,
      );
      return yield* readUntrackedPatches(cwd, "GitCore.readUnstagedPatch", accumulator);
    });

  const readStagedPatch: GitCoreShape["readStagedPatch"] = (cwd) =>
    executeGit(
      "GitCore.readStagedPatch",
      cwd,
      [
        "diff",
        "--cached",
        "--patch",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--src-prefix=a/",
        "--dst-prefix=b/",
      ],
      {
        allowNonZeroExit: true,
        timeoutMs: WORKING_TREE_DIFF_TIMEOUT_MS,
        maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
        outputMode: "truncate",
      },
    ).pipe(
      Effect.map((result) => ({
        patch: result.stdout,
        truncated: result.stdoutTruncated === true,
      })),
    );

  const readWorkingTreePatch: GitCoreShape["readWorkingTreePatch"] = (cwd, filePath) =>
    Effect.gen(function* () {
      if (
        filePath !== undefined &&
        (!isWorkspaceRelativePathSafe(filePath) || filePath.includes("\0"))
      ) {
        return yield* createGitCommandError(
          "GitCore.readWorkingTreePatch.path",
          cwd,
          ["diff"],
          "File path must be a workspace-relative file path.",
        );
      }
      const headExists = yield* executeGit(
        "GitCore.readWorkingTreePatch.headExists",
        cwd,
        ["rev-parse", "--verify", "HEAD"],
        { allowNonZeroExit: true },
      ).pipe(Effect.map((result) => result.code === 0));

      const paths: string[] = filePath === undefined ? [] : [filePath];
      let untrackedFiles: ReadonlyArray<string> | undefined;
      if (filePath !== undefined) {
        const isDirectory = yield* Effect.tryPromise({
          try: () =>
            nodeFs.lstat(nodePath.join(cwd, filePath)).then(
              (stat) => stat.isDirectory(),
              (error: NodeJS.ErrnoException) => {
                if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
                throw error;
              },
            ),
          catch: (cause) =>
            createGitCommandError(
              "GitCore.readWorkingTreePatch.path",
              cwd,
              ["diff"],
              String(cause),
            ),
        });
        const baseType = headExists
          ? yield* executeGit(
              "GitCore.readWorkingTreePatch.baseType",
              cwd,
              ["cat-file", "-t", `HEAD:${filePath}`],
              { allowNonZeroExit: true },
            )
          : null;
        if (isDirectory || baseType?.stdout.trim() === "tree") {
          return yield* createGitCommandError(
            "GitCore.readWorkingTreePatch.path",
            cwd,
            ["diff"],
            "A file diff cannot target a directory.",
          );
        }
        untrackedFiles = yield* listUntrackedFiles(
          cwd,
          "GitCore.readWorkingTreePatch",
          undefined,
          filePath,
        );
        // A destination alone hides its rename from Git; stream rename metadata and include the old name in the bounded patch.
        if (headExists && baseType?.code !== 0 && !untrackedFiles.includes(filePath)) {
          let field = 0;
          let sourcePath = "";
          yield* executeGit(
            "GitCore.readWorkingTreePatch.renamePaths",
            cwd,
            ["diff", "--name-status", "-z", "--diff-filter=R", "--no-ext-diff", "HEAD"],
            {
              timeoutMs: WORKING_TREE_DIFF_TIMEOUT_MS,
              outputMode: "truncate",
              progress: {
                stdoutLineDelimiter: "\0",
                onStdoutLine: (record) =>
                  Effect.sync(() => {
                    if (field === 1) sourcePath = record;
                    if (field === 2 && record === filePath) paths.push(sourcePath);
                    field = (field + 1) % 3;
                  }),
              },
            },
          );
        }
      }

      const tracked = yield* executeGit(
        "GitCore.readWorkingTreePatch.trackedPatch",
        cwd,
        [
          "diff",
          "--patch",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--src-prefix=a/",
          "--dst-prefix=b/",
          headExists ? "HEAD" : EMPTY_TREE_OBJECT_ID,
          ...(filePath === undefined ? [] : ["--", ...paths.map((path) => `:(literal)${path}`)]),
        ],
        {
          allowNonZeroExit: true,
          timeoutMs: WORKING_TREE_DIFF_TIMEOUT_MS,
          maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
          outputMode: "truncate",
        },
      );

      const accumulator = makePatchAccumulator();
      appendPatchSegment(
        accumulator,
        tracked.stdout,
        tracked.stdoutTruncated === true,
        DEFAULT_MAX_OUTPUT_BYTES,
      );
      return yield* readUntrackedPatches(
        cwd,
        "GitCore.readWorkingTreePatch",
        accumulator,
        untrackedFiles,
      );
    });

  const readFileAtRev: GitCoreShape["readFileAtRev"] = (input) =>
    Effect.gen(function* () {
      const filePath = input.filePath.trim();
      if (!isWorkspaceRelativePathSafe(filePath)) {
        return yield* createGitCommandError(
          "GitCore.readFileAtRev",
          input.cwd,
          ["cat-file", "blob", filePath],
          "File path must be a workspace-relative path.",
        );
      }

      const maxBytes = input.maxBytes ?? GIT_READ_FILE_AT_REV_MAX_BYTES;
      const baseRev =
        input.base === "index"
          ? null
          : input.base === "branch"
            ? yield* resolveBranchMergeBase(input.cwd)
            : input.rev?.trim() || "HEAD";

      // missing is reserved for a valid revision lacking the path; a revision that no longer resolves is an error, not an empty base.
      const resolvedRev =
        baseRev === null
          ? "index"
          : yield* resolveCommitObjectId(input.cwd, baseRev, "GitCore.readFileAtRev.revParse");

      const blobRef = baseRev === null ? `:0:${filePath}` : `${resolvedRev}:${filePath}`;
      const sizeResult = yield* executeGit(
        "GitCore.readFileAtRev.size",
        input.cwd,
        ["cat-file", "-s", blobRef],
        { allowNonZeroExit: true },
      );
      if (sizeResult.code !== 0) {
        return { contents: "", resolvedRev, missing: true, truncated: false };
      }
      const blobSize = Number.parseInt(sizeResult.stdout.trim(), 10);
      const truncated = Number.isFinite(blobSize) && blobSize > maxBytes;

      const contents = yield* executeGit(
        "GitCore.readFileAtRev.blob",
        input.cwd,
        ["cat-file", "blob", blobRef],
        { maxOutputBytes: maxBytes, outputMode: "truncate" },
      ).pipe(Effect.map((result) => result.stdout));

      if (contents.includes("\u0000")) {
        return yield* createGitCommandError(
          "GitCore.readFileAtRev",
          input.cwd,
          ["cat-file", "blob", blobRef],
          "File at this revision appears to be binary.",
        );
      }

      return { contents, resolvedRev, missing: false, truncated };
    });

  const readBranchPatch: GitCoreShape["readBranchPatch"] = (cwd) =>
    Effect.gen(function* () {
      const mergeBase = yield* resolveBranchMergeBase(cwd);

      const tracked = yield* executeGit(
        "GitCore.readBranchPatch.trackedPatch",
        cwd,
        [
          "diff",
          "--patch",
          "--minimal",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--src-prefix=a/",
          "--dst-prefix=b/",
          mergeBase,
        ],
        {
          timeoutMs: WORKING_TREE_DIFF_TIMEOUT_MS,
          maxOutputBytes: 10_000_000,
          outputMode: "truncate",
        },
      );
      const accumulator = makePatchAccumulator();
      appendPatchSegment(accumulator, tracked.stdout, tracked.stdoutTruncated === true, 10_000_000);
      return yield* readUntrackedPatches(
        cwd,
        "GitCore.readBranchPatch",
        accumulator,
        undefined,
        10_000_000,
      );
    });

  const resolveCommitObjectId = (cwd: string, rev: string, operation: string) =>
    Effect.gen(function* () {
      if (rev.startsWith("-")) {
        return yield* createGitCommandError(
          operation,
          cwd,
          ["rev-parse", "--verify", "--quiet", rev],
          `"${rev}" is not a valid revision.`,
        );
      }
      const verified = yield* executeGit(
        operation,
        cwd,
        ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`],
        { allowNonZeroExit: true },
      );
      const objectId = verified.stdout.trim();
      if (verified.code !== 0 || objectId.length === 0) {
        return yield* createGitCommandError(
          operation,
          cwd,
          ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`],
          `Cannot resolve "${rev}" to a commit in this repository.`,
        );
      }
      return objectId;
    });

  const blameLine: GitCoreShape["blameLine"] = (input) =>
    Effect.gen(function* () {
      // The revision comes from the client, so resolve it to an object ID first; an option-like value would be parsed as a blame flag.
      const requestedRev = input.rev?.trim() ?? "";
      const resolvedRev =
        input.base === "branch"
          ? yield* resolveBranchMergeBase(input.cwd)
          : requestedRev.length === 0
            ? null
            : yield* resolveCommitObjectId(input.cwd, requestedRev, "GitCore.blameLine.revParse");
      const args = [
        "blame",
        "--porcelain",
        "-L",
        `${input.line},${input.line}`,
        ...(resolvedRev ? [resolvedRev] : []),
        "--",
        input.filePath,
      ];
      const result = yield* executeGit("GitCore.blameLine", input.cwd, args, {
        timeoutMs: BLAME_LINE_TIMEOUT_MS,
        allowNonZeroExit: true,
      });
      if (result.code !== 0) {
        if (resolvedRev === null && /no such (?:path|ref)/i.test(result.stderr)) {
          return UNCOMMITTED_BLAME_RESULT;
        }
        return yield* createGitCommandError(
          "GitCore.blameLine",
          input.cwd,
          args,
          result.stderr.trim() || "git blame failed",
        );
      }

      const parsed = parseGitBlamePorcelain(result.stdout);
      if (!parsed) {
        return yield* createGitCommandError(
          "GitCore.blameLine",
          input.cwd,
          args,
          "git blame returned no attribution for this line.",
        );
      }
      return parsed;
    });

  // `git diff <ref>` visits only index-tracked paths, so a dropped-then-recreated path would appear twice; a temp index from the ref fixes it.
  const withRefIndex = <A>(
    cwd: string,
    resolvedRef: string,
    operationPrefix: string,
    use: (
      env: NodeJS.ProcessEnv,
      seededGitlinks: ReadonlySet<string>,
    ) => Effect.Effect<A, GitCommandError>,
  ): Effect.Effect<A, GitCommandError> =>
    Effect.scoped(
      Effect.gen(function* () {
        const tempIndexDir = yield* fileSystem
          .makeTempDirectoryScoped({ prefix: `qooqi-ref-index-${process.pid}-` })
          .pipe(
            Effect.mapError((cause) =>
              createGitCommandError(
                `${operationPrefix}.readTree`,
                cwd,
                ["read-tree", resolvedRef],
                cause.message,
              ),
            ),
          );
        const env = { GIT_INDEX_FILE: nodePath.join(tempIndexDir, "index") };
        yield* executeGit(`${operationPrefix}.readTree`, cwd, ["read-tree", resolvedRef], {
          env,
          fallbackErrorMessage: "git read-tree failed",
        });
        // Seed changed gitlinks from the real index so Git renders their mode and commit, even if a submodule is uninitialized.
        const additions = yield* executeGit(
          `${operationPrefix}.gitlinkAdditions`,
          cwd,
          [
            "diff",
            "--cached",
            "--raw",
            "--no-abbrev",
            "--no-renames",
            "--diff-filter=AMT",
            "-z",
            resolvedRef,
          ],
          { env: { GIT_OPTIONAL_LOCKS: "0" }, timeoutMs: WORKING_TREE_DIFF_TIMEOUT_MS },
        ).pipe(Effect.map((result) => result.stdout.split("\0")));
        const seededGitlinks = new Set<string>();
        for (let index = 0; index + 1 < additions.length; index += 2) {
          const entry = additions[index]?.split(" ");
          const filePath = additions[index + 1];
          const objectId = entry?.[3];
          if (entry?.[1] !== "160000" || !objectId || !filePath) continue;
          yield* executeGit(
            `${operationPrefix}.seedGitlink`,
            cwd,
            ["update-index", "--add", "--replace", "--cacheinfo", `160000,${objectId},${filePath}`],
            { env, timeoutMs: WORKING_TREE_DIFF_TIMEOUT_MS },
          );
          seededGitlinks.add(filePath);
        }
        return yield* use(env, seededGitlinks);
      }),
    );

  const listWorkingTreeAdditionsAgainstRef = (
    cwd: string,
    resolvedRef: string,
    env: NodeJS.ProcessEnv,
    operationPrefix: string,
    seededGitlinks: ReadonlySet<string>,
  ) =>
    Effect.gen(function* () {
      const others = yield* listUntrackedFiles(cwd, operationPrefix, env);
      const trackedAdditions = yield* executeGit(
        `${operationPrefix}.trackedAdditions`,
        cwd,
        [
          "diff",
          "--name-only",
          "--no-renames",
          "--diff-filter=A",
          "-z",
          "--no-ext-diff",
          resolvedRef,
        ],
        { env: { GIT_OPTIONAL_LOCKS: "0" }, timeoutMs: WORKING_TREE_DIFF_TIMEOUT_MS },
      ).pipe(Effect.map((result) => result.stdout.split("\0").filter((entry) => entry.length > 0)));
      return [...new Set([...others, ...trackedAdditions])].filter(
        (filePath) => !seededGitlinks.has(filePath.replace(/\/$/, "")),
      );
    });

  const readRefPatch: GitCoreShape["readRefPatch"] = (cwd, ref) =>
    Effect.gen(function* () {
      const resolvedRef = yield* resolveCommitObjectId(cwd, ref, "GitCore.readRefPatch.verifyRef");

      return yield* withRefIndex(cwd, resolvedRef, "GitCore.readRefPatch", (env, seededGitlinks) =>
        Effect.gen(function* () {
          const tracked = yield* executeGit(
            "GitCore.readRefPatch.trackedPatch",
            cwd,
            [
              "diff",
              "--patch",
              "--no-color",
              "--no-ext-diff",
              "--no-textconv",
              "--src-prefix=a/",
              "--dst-prefix=b/",
              resolvedRef,
            ],
            {
              env,
              timeoutMs: WORKING_TREE_DIFF_TIMEOUT_MS,
              maxOutputBytes: 10_000_000,
              outputMode: "truncate",
            },
          );
          const untrackedFiles = yield* listWorkingTreeAdditionsAgainstRef(
            cwd,
            resolvedRef,
            env,
            "GitCore.readRefPatch",
            seededGitlinks,
          );
          const accumulator = makePatchAccumulator();
          appendPatchSegment(
            accumulator,
            tracked.stdout,
            tracked.stdoutTruncated === true,
            10_000_000,
          );
          return yield* readUntrackedPatches(
            cwd,
            "GitCore.readRefPatch",
            accumulator,
            untrackedFiles,
            10_000_000,
          );
        }),
      );
    });

  const readDiffStats: GitCoreShape["readDiffStats"] = (cwd, scope, ref) =>
    Effect.gen(function* () {
      let trackedArgs: ReadonlyArray<string>;
      let includeUntracked = false;
      switch (scope) {
        case "staged":
          trackedArgs = ["diff", "--cached", "--numstat", "-z", "--no-ext-diff"];
          break;
        case "unstaged":
          trackedArgs = ["diff", "--numstat", "-z", "--no-ext-diff"];
          includeUntracked = true;
          break;
        case "branch": {
          const mergeBase = yield* resolveBranchMergeBase(cwd);
          trackedArgs = ["diff", "--numstat", "-z", "--minimal", "--no-ext-diff", mergeBase];
          includeUntracked = true;
          break;
        }
        case "ref": {
          const compareRef = (ref ?? "").trim();
          const resolvedRef = yield* resolveCommitObjectId(
            cwd,
            compareRef,
            "GitCore.readDiffStats.verifyRef",
          );
          return yield* withRefIndex(
            cwd,
            resolvedRef,
            "GitCore.readDiffStats",
            (env, seededGitlinks) =>
              Effect.gen(function* () {
                const tracked = yield* executeGit(
                  "GitCore.readDiffStats.tracked",
                  cwd,
                  ["diff", "--numstat", "-z", "--no-ext-diff", resolvedRef],
                  { env, timeoutMs: WORKING_TREE_DIFF_TIMEOUT_MS, maxOutputBytes: 10_000_000 },
                ).pipe(Effect.map((result) => result.stdout));
                const untracked = yield* readUntrackedNumstats(
                  cwd,
                  "GitCore.readDiffStats",
                  yield* listWorkingTreeAdditionsAgainstRef(
                    cwd,
                    resolvedRef,
                    env,
                    "GitCore.readDiffStats",
                    seededGitlinks,
                  ),
                );
                const totals = summarizeGitNumstatOutputs([tracked, ...untracked]);
                return {
                  additions: totals.insertions,
                  deletions: totals.deletions,
                  fileCount: totals.files.length,
                };
              }),
          );
        }
        case "workingTree":
        default: {
          const headExists = yield* executeGit(
            "GitCore.readDiffStats.headExists",
            cwd,
            ["rev-parse", "--verify", "HEAD"],
            { allowNonZeroExit: true },
          ).pipe(Effect.map((result) => result.code === 0));
          trackedArgs = [
            "diff",
            "--numstat",
            "-z",
            "--no-ext-diff",
            headExists ? "HEAD" : EMPTY_TREE_OBJECT_ID,
          ];
          includeUntracked = true;
        }
      }

      const tracked = yield* executeGit("GitCore.readDiffStats.tracked", cwd, trackedArgs, {
        timeoutMs: WORKING_TREE_DIFF_TIMEOUT_MS,
        maxOutputBytes: 10_000_000,
      }).pipe(Effect.map((result) => result.stdout));
      const untracked = includeUntracked
        ? yield* readUntrackedNumstats(cwd, "GitCore.readDiffStats")
        : [];
      const totals = summarizeGitNumstatOutputs([tracked, ...untracked]);
      return {
        additions: totals.insertions,
        deletions: totals.deletions,
        fileCount: totals.files.length,
      };
    });

  return {
    readUnstagedPatch,
    readStagedPatch,
    readWorkingTreePatch,
    readFileAtRev,
    readBranchPatch,
    blameLine,
    readRefPatch,
    readDiffStats,
  };
}
