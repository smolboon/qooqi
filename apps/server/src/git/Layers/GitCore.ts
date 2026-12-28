import {
  Cache,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import { ChildProcessSpawner } from "effect/unstable/process";
import { makeEffectProcessCommand } from "../../platform/effectProcessRuntime.ts";
import { randomUUID } from "node:crypto";
import * as nodeFs from "node:fs/promises";
import * as nodePath from "node:path";
import { DEFAULT_GIT_RECENT_COMMIT_LIMIT } from "@qooqi/contracts";

import {
  GIT_ENGLISH_MESSAGES_ENV,
  GitCheckoutDirtyWorktreeError,
  GitCommandError,
  isMissingGitCwdError,
  isNotAGitRepositoryResult,
} from "../Errors.ts";
import {
  normalizeConfiguredMergeBranch,
  parseGitStatusPorcelain,
  summarizeGitNumstatOutputs,
} from "../gitStatusParsing.ts";
import {
  GitCore,
  type GitCommitOptions,
  type GitCoreShape,
  type ExecuteGitInput,
  type ExecuteGitResult,
} from "../Services/GitCore.ts";
import { ServerConfig } from "../../config.ts";
import {
  gitSubcommand,
  tryWithGitCommandAdmission,
  withGitCommandAdmission,
} from "./GitCommandAdmission.ts";

import {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_OUTPUT_BYTES,
  GIT_MUTATION_OPTIONS,
  STATUS_UPSTREAM_REFRESH_TIMEOUT,
  STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY,
  type StatusUpstreamRefreshResult,
  makeStatusUpstreamRefreshCacheTimeToLive,
  DEFAULT_BASE_BRANCH_CANDIDATES,
  MAX_QUEUED_REPOSITORY_MUTATIONS,
  MOVE_AWARE_WORKING_TREE_STATUS_TIMEOUT_MS,
  AUTO_DETACHED_WORKTREE_DIRNAME,
  NON_REPOSITORY_STATUS_DETAILS,
  StatusUpstreamRefreshCacheKey,
  type ExecuteGitOptions,
  type WorkingTreeStatSummary,
  resolveGitPath,
  hasNodeErrorCode,
  countUntrackedStatusLines,
  parseBranchLine,
  parseRecentCommitLines,
  parseRemoteNames,
  sanitizeRemoteName,
  normalizeRemoteUrl,
  parseRemoteFetchUrls,
  parseRemoteRefWithRemoteNames,
  upstreamFetchArgs,
  parseTrackingBranchByUpstreamRef,
  deriveLocalBranchNameFromRemoteRef,
  commandLabel,
  parseDefaultBranchFromRemoteHeadRef,
  createGitCommandError,
  parseDirtyWorktreeFiles,
  explainPullBlockedByLocalChanges,
  parseNonEmptyLineList,
  type StashEntry,
  parseStashEntries,
  toGitCommandError,
  createTrace2Monitor,
  collectGitOutput,
  spoolGitOutput,
} from "../gitCoreHelpers.ts";
import { createGitCoreDiffOps } from "../gitCoreDiffOps.ts";
import { createGitCoreWorktreeOps } from "../gitCoreWorktreeOps.ts";

export {
  makeStatusUpstreamRefreshCacheTimeToLive,
  type CollectedGitOutput,
  collectGitOutput,
} from "../gitCoreHelpers.ts";

export const makeGitCore = (options?: { executeOverride?: GitCoreShape["execute"] }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { worktreesDir } = yield* ServerConfig;
    const statusRefreshScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
      Scope.close(scope, Exit.void),
    );

    const buildGeneratedDetachedWorktreePath = () =>
      Effect.gen(function* () {
        for (let attempt = 0; attempt < 8; attempt += 1) {
          const shortId = randomUUID().replace(/-/g, "").slice(0, 4);
          const candidateParent = path.join(worktreesDir, shortId);
          const candidatePath = path.join(candidateParent, AUTO_DETACHED_WORKTREE_DIRNAME);
          if (yield* fileSystem.exists(candidatePath)) {
            continue;
          }
          yield* fileSystem.makeDirectory(candidateParent, { recursive: true });
          return candidatePath;
        }

        const fallbackId = randomUUID().replace(/-/g, "");
        const fallbackParent = path.join(worktreesDir, fallbackId);
        yield* fileSystem.makeDirectory(fallbackParent, { recursive: true });
        return path.join(fallbackParent, AUTO_DETACHED_WORKTREE_DIRNAME);
      });

    let execute: GitCoreShape["execute"];

    if (options?.executeOverride) {
      execute = options.executeOverride;
    } else {
      const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      execute = Effect.fnUntraced(function* (input) {
        const commandInput = {
          ...input,
          args: [...input.args],
        } as const;
        const timeoutMs = input.timeoutMs === null ? null : (input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
        const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
        const outputMode = input.outputMode ?? "error";

        const commandEffect = Effect.gen(function* () {
          const trace2Monitor = yield* createTrace2Monitor(commandInput, input.progress).pipe(
            Effect.provideService(Path.Path, path),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.mapError(toGitCommandError(commandInput, "failed to create trace2 monitor.")),
          );
          const child = yield* commandSpawner
            .spawn(
              makeEffectProcessCommand("git", commandInput.args, {
                cwd: commandInput.cwd,
                env: {
                  ...process.env,
                  ...input.env,
                  ...trace2Monitor.env,
                },
                ...(input.stdin === undefined
                  ? {}
                  : {
                      stdin: {
                        stream:
                          input.stdin instanceof Uint8Array
                            ? Stream.make(input.stdin)
                            : fileSystem.stream(input.stdin.file),
                      },
                    }),
              }),
            )
            .pipe(Effect.mapError(toGitCommandError(commandInput, "failed to spawn.")));
          // Spawn is already Scope-bound, but an explicit finalizer kills the child before execute settles; the second cleanup is harmless.
          yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));

          const [stdoutResult, stderrResult, exitCode] = yield* Effect.all(
            [
              input.stdoutFile
                ? spoolGitOutput(commandInput, child.stdout, fileSystem, input.stdoutFile)
                : collectGitOutput(
                    commandInput,
                    child.stdout,
                    maxOutputBytes,
                    input.progress?.onStdoutLine,
                    outputMode,
                    input.progress?.stdoutLineDelimiter,
                  ),
              collectGitOutput(
                commandInput,
                child.stderr,
                maxOutputBytes,
                input.progress?.onStderrLine,
                outputMode,
              ),
              child.exitCode.pipe(
                Effect.map((value) => Number(value)),
                Effect.mapError(toGitCommandError(commandInput, "failed to report exit code.")),
              ),
            ],
            { concurrency: "unbounded" },
          );
          yield* trace2Monitor.flush;

          if (!input.allowNonZeroExit && exitCode !== 0) {
            const trimmedStderr = stderrResult.text.trim();
            return yield* new GitCommandError({
              operation: commandInput.operation,
              command: commandLabel(commandInput.args),
              cwd: commandInput.cwd,
              detail:
                trimmedStderr.length > 0
                  ? `${commandLabel(commandInput.args)} failed: ${trimmedStderr}`
                  : `${commandLabel(commandInput.args)} failed with code ${exitCode}.`,
            });
          }

          return {
            code: exitCode,
            stdout: stdoutResult.text,
            stderr: stderrResult.text,
            stdoutTruncated: stdoutResult.truncated,
            stderrTruncated: stderrResult.truncated,
          } satisfies ExecuteGitResult;
        });

        if (timeoutMs === null) {
          return yield* commandEffect.pipe(Effect.scoped);
        }
        return yield* commandEffect.pipe(
          Effect.scoped,
          Effect.timeoutOption(timeoutMs),
          Effect.flatMap((result) =>
            Option.match(result, {
              onNone: () =>
                Effect.fail(
                  new GitCommandError({
                    operation: commandInput.operation,
                    command: commandLabel(commandInput.args),
                    cwd: commandInput.cwd,
                    detail: `${commandLabel(commandInput.args)} timed out.`,
                  }),
                ),
              onSome: Effect.succeed,
            }),
          ),
        );
      });
    }

    const executeWithoutAdmission = execute;
    const prepareCommandInput = (input: ExecuteGitInput): ExecuteGitInput => {
      const subcommand = gitSubcommand(input.args);
      return {
        ...input,
        args: [...input.args],
        ...(subcommand === "push" ||
        subcommand === "fetch" ||
        subcommand === "pull" ||
        subcommand === "clone"
          ? { env: { ...input.env, GIT_TERMINAL_PROMPT: "0" } }
          : {}),
      };
    };
    execute = (input) =>
      Effect.suspend(() => {
        const commandInput = prepareCommandInput(input);
        return withGitCommandAdmission(
          commandInput,
          Effect.suspend(() => executeWithoutAdmission(commandInput)),
        );
      });
    const tryExecute = (input: ExecuteGitInput) =>
      Effect.suspend(() => {
        const commandInput = prepareCommandInput(input);
        return tryWithGitCommandAdmission(
          commandInput,
          Effect.suspend(() => executeWithoutAdmission(commandInput)),
        );
      });

    const executeGit = (
      operation: string,
      cwd: string,
      args: readonly string[],
      options: ExecuteGitOptions = {},
    ): Effect.Effect<ExecuteGitResult, GitCommandError> =>
      execute({
        operation,
        cwd,
        args,
        allowNonZeroExit: true,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.env ? { env: options.env } : {}),
        ...(options.progress ? { progress: options.progress } : {}),
        ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
        ...(options.outputMode !== undefined ? { outputMode: options.outputMode } : {}),
      }).pipe(
        Effect.flatMap((result) => {
          if (options.allowNonZeroExit || result.code === 0) {
            return Effect.succeed(result);
          }
          const stderr = result.stderr.trim();
          if (stderr.length > 0) {
            return Effect.fail(createGitCommandError(operation, cwd, args, stderr));
          }
          if (options.fallbackErrorMessage) {
            return Effect.fail(
              createGitCommandError(operation, cwd, args, options.fallbackErrorMessage),
            );
          }
          return Effect.fail(
            createGitCommandError(
              operation,
              cwd,
              args,
              `${commandLabel(args)} failed: code=${result.code ?? "null"}`,
            ),
          );
        }),
      );

    const runGit = (
      operation: string,
      cwd: string,
      args: readonly string[],
      allowNonZeroExit = false,
    ): Effect.Effect<void, GitCommandError> =>
      executeGit(operation, cwd, args, { allowNonZeroExit }).pipe(Effect.asVoid);

    const runGitStdout = (
      operation: string,
      cwd: string,
      args: readonly string[],
      allowNonZeroExit = false,
    ): Effect.Effect<string, GitCommandError> =>
      executeGit(operation, cwd, args, { allowNonZeroExit }).pipe(
        Effect.map((result) => result.stdout),
      );

    const runGitNulMetadata = (
      operation: string,
      cwd: string,
      args: readonly string[],
      options: ExecuteGitOptions = {},
    ) =>
      Effect.gen(function* () {
        const records: string[] = [];
        yield* executeGit(operation, cwd, args, {
          outputMode: "truncate",
          ...options,
          progress: {
            stdoutLineDelimiter: "\0",
            onStdoutLine: (record) =>
              Effect.sync(() => {
                records.push(record);
              }),
          },
        });
        return records.join("\0");
      });

    const repositoryMutationLocks = new Map<string, Semaphore.Semaphore>();
    const repositoryMutationCounts = new Map<string, number>();
    const repositoryMutationMapLock = yield* Semaphore.make(1);
    const resolveRepositoryMutationKey = (cwd: string) =>
      executeGit("GitCore.withMutation.commonDir", cwd, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ]).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((commonDir) =>
          Effect.tryPromise(() => nodeFs.realpath(nodePath.resolve(cwd, commonDir))),
        ),
        Effect.catch(() =>
          Effect.tryPromise(() => nodeFs.realpath(cwd)).pipe(
            Effect.catch(() => Effect.succeed(nodePath.resolve(cwd))),
          ),
        ),
      );
    const withMutation: GitCoreShape["withMutation"] = (cwd, effect) =>
      Effect.gen(function* () {
        const key = yield* resolveRepositoryMutationKey(cwd);
        const lock = yield* repositoryMutationMapLock.withPermit(
          Effect.gen(function* () {
            const count = repositoryMutationCounts.get(key) ?? 0;
            if (count >= MAX_QUEUED_REPOSITORY_MUTATIONS) {
              return yield* new GitCommandError({
                operation: "GitCore.withMutation",
                command: "repository mutation queue",
                cwd,
                detail: "Repository mutation queue is full.",
              });
            }
            let existing = repositoryMutationLocks.get(key);
            if (!existing) {
              existing = yield* Semaphore.make(1);
              repositoryMutationLocks.set(key, existing);
            }
            repositoryMutationCounts.set(key, count + 1);
            return existing;
          }),
        );
        return yield* lock.withPermit(effect).pipe(
          Effect.ensuring(
            repositoryMutationMapLock.withPermit(
              Effect.sync(() => {
                const remaining = (repositoryMutationCounts.get(key) ?? 1) - 1;
                if (remaining <= 0) {
                  repositoryMutationCounts.delete(key);
                  repositoryMutationLocks.delete(key);
                } else {
                  repositoryMutationCounts.set(key, remaining);
                }
              }),
            ),
          ),
        );
      });

    const readMoveAwareWorkingTreeSummary = (
      cwd: string,
    ): Effect.Effect<WorkingTreeStatSummary | null, never> =>
      Effect.scoped(
        Effect.gen(function* () {
          const indexPathRaw = yield* runGitStdout(
            "GitCore.statusDetails.moveAwareIndexPath",
            cwd,
            ["rev-parse", "--git-path", "index"],
          ).pipe(Effect.map((stdout) => stdout.trim()));
          if (indexPathRaw.length === 0) {
            return null;
          }

          const tempIndexDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: `qooqi-git-status-index-${process.pid}-`,
          });
          const tempIndexPath = nodePath.join(tempIndexDir, "index");
          yield* Effect.tryPromise(() =>
            nodeFs.copyFile(resolveGitPath(cwd, indexPathRaw), tempIndexPath),
          ).pipe(
            Effect.catch((cause) =>
              hasNodeErrorCode(cause, "ENOENT") ? Effect.void : Effect.fail(cause),
            ),
          );

          const tempIndexEnv = { GIT_INDEX_FILE: tempIndexPath };
          yield* executeGit(
            "GitCore.statusDetails.moveAwareAddAll",
            cwd,
            ["add", "-A", "--", ":/"],
            {
              env: tempIndexEnv,
              timeoutMs: MOVE_AWARE_WORKING_TREE_STATUS_TIMEOUT_MS,
              fallbackErrorMessage: "git add -A failed while summarizing working tree status",
            },
          );

          const numstatStdout = yield* runGitNulMetadata(
            "GitCore.statusDetails.moveAwareNumstat",
            cwd,
            ["diff", "--cached", "--numstat", "-z", "--find-renames"],
            {
              env: tempIndexEnv,
              allowNonZeroExit: true,
              timeoutMs: MOVE_AWARE_WORKING_TREE_STATUS_TIMEOUT_MS,
            },
          );

          return summarizeGitNumstatOutputs([numstatStdout]);
        }),
      ).pipe(
        Effect.catch((cause) =>
          Effect.logDebug(
            "GitCore.statusDetails: move-aware working tree summary failed",
            cause,
          ).pipe(Effect.as(null)),
        ),
      );

    const listStashEntries = (
      operation: string,
      cwd: string,
    ): Effect.Effect<StashEntry[], GitCommandError> =>
      executeGit(operation, cwd, ["stash", "list", "--format=%gd %H"], {
        timeoutMs: 10_000,
      }).pipe(Effect.map((result) => parseStashEntries(result.stdout)));

    const dropStashByHash = (cwd: string, hash: string): Effect.Effect<void, GitCommandError> =>
      Effect.gen(function* () {
        const entries = yield* listStashEntries("GitCore.dropStashByHash.list", cwd);
        const entry = entries.find((candidate) => candidate.hash === hash);
        if (!entry) return;
        yield* executeGit("GitCore.dropStashByHash.drop", cwd, ["stash", "drop", entry.ref], {
          timeoutMs: 10_000,
          fallbackErrorMessage: "git stash drop failed",
        });
      });

    const branchExists = (cwd: string, branch: string): Effect.Effect<boolean, GitCommandError> =>
      executeGit(
        "GitCore.branchExists",
        cwd,
        ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
        {
          allowNonZeroExit: true,
          timeoutMs: 5_000,
        },
      ).pipe(Effect.map((result) => result.code === 0));

    /**
     * The remote-tracking ref a local branch follows, or null when the branch does not exist.
     * `onlyBehind` means the branch has no commits of its own, so its upstream is the same
     * history further along and is the better base to start from or compare with.
     */
    const readBranchTracking = (cwd: string, branch: string) =>
      executeGit(
        "GitCore.readBranchTracking",
        cwd,
        [
          "for-each-ref",
          "--count=1",
          "--format=%(refname)%09%(upstream)%09%(upstream:remotename)%09%(upstream:remoteref)%09%(upstream:track,nobracket)",
          `refs/heads/${branch}`,
        ],
        { allowNonZeroExit: true, timeoutMs: 5_000 },
      ).pipe(
        Effect.map((result) => {
          const [refName, upstream = "", remoteName = "", remoteRef = "", track = ""] =
            result.stdout.trimEnd().split("\t");
          if (result.code !== 0 || refName !== `refs/heads/${branch}`) return null;
          const followsRemote =
            upstream.startsWith("refs/remotes/") && remoteRef.startsWith("refs/heads/");
          return {
            upstream: followsRemote
              ? {
                  upstreamRef: upstream.slice("refs/remotes/".length),
                  remoteName,
                  upstreamBranch: remoteRef.slice("refs/heads/".length),
                }
              : null,
            onlyBehind: followsRemote && /^behind \d+$/u.test(track),
          };
        }),
      );

    /** The newest ref of a branch's own history: its upstream when the local copy is stale. */
    const resolveNewestBranchRef = (cwd: string, branch: string) =>
      readBranchTracking(cwd, branch).pipe(
        Effect.map((tracking) =>
          tracking === null
            ? null
            : tracking.onlyBehind && tracking.upstream
              ? tracking.upstream.upstreamRef
              : branch,
        ),
      );

    const resolveAvailableBranchName = (
      cwd: string,
      desiredBranch: string,
    ): Effect.Effect<string, GitCommandError> =>
      Effect.gen(function* () {
        const isDesiredTaken = yield* branchExists(cwd, desiredBranch);
        if (!isDesiredTaken) {
          return desiredBranch;
        }

        for (let suffix = 1; suffix <= 100; suffix += 1) {
          const candidate = `${desiredBranch}-${suffix}`;
          const isCandidateTaken = yield* branchExists(cwd, candidate);
          if (!isCandidateTaken) {
            return candidate;
          }
        }

        return yield* createGitCommandError(
          "GitCore.renameBranch",
          cwd,
          ["branch", "-m", "--", desiredBranch],
          `Could not find an available branch name for '${desiredBranch}'.`,
        );
      });

    const resolveCurrentUpstream = (
      cwd: string,
      immediate = false,
    ): Effect.Effect<
      { upstreamRef: string; remoteName: string; upstreamBranch: string } | null,
      GitCommandError
    > =>
      Effect.gen(function* () {
        const args = ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"];
        const upstreamRef = yield* (
          immediate
            ? tryExecute({
                operation: "GitCore.resolveCurrentUpstream",
                cwd,
                args,
                allowNonZeroExit: true,
              }).pipe(Effect.map((result) => (Option.isSome(result) ? result.value.stdout : "")))
            : runGitStdout("GitCore.resolveCurrentUpstream", cwd, args, true)
        ).pipe(Effect.map((stdout) => stdout.trim()));

        if (upstreamRef.length === 0 || upstreamRef === "@{upstream}") {
          return null;
        }

        const separatorIndex = upstreamRef.indexOf("/");
        if (separatorIndex <= 0) {
          return null;
        }
        const remoteName = upstreamRef.slice(0, separatorIndex);
        const upstreamBranch = upstreamRef.slice(separatorIndex + 1);
        if (remoteName.length === 0 || upstreamBranch.length === 0) {
          return null;
        }

        return {
          upstreamRef,
          remoteName,
          upstreamBranch,
        };
      });

    // `git remote get-url` exits 2 only for an unconfigured remote; any other failure proves nothing, so treat unknown as still there.
    const remotePresence = (
      cwd: string,
      remoteName: string,
      operation: string,
      admission: "wait" | "skip-when-busy",
    ): Effect.Effect<"present" | "missing" | "unknown", GitCommandError> => {
      const input = {
        operation,
        cwd,
        args: ["remote", "get-url", "--", remoteName],
        allowNonZeroExit: true,
        timeoutMs: 5_000,
      } satisfies ExecuteGitInput;
      return (
        admission === "wait" ? execute(input).pipe(Effect.map(Option.some)) : tryExecute(input)
      ).pipe(
        Effect.map((result) =>
          Option.isNone(result)
            ? ("unknown" as const)
            : result.value.code === 0
              ? ("present" as const)
              : result.value.code === 2
                ? ("missing" as const)
                : ("unknown" as const),
        ),
      );
    };

    const fetchUpstreamRefForStatus = (
      cwd: string,
      upstream: { upstreamRef: string; remoteName: string; upstreamBranch: string },
    ): Effect.Effect<StatusUpstreamRefreshResult, GitCommandError> => {
      const args = upstreamFetchArgs(upstream);
      return tryExecute({
        operation: "GitCore.fetchUpstreamRefForStatus",
        cwd,
        args,
        allowNonZeroExit: true,
        timeoutMs: Duration.toMillis(STATUS_UPSTREAM_REFRESH_TIMEOUT),
      }).pipe(
        Effect.flatMap((result) => {
          if (Option.isNone(result)) return Effect.succeed("skipped" as const);
          if (result.value.code === 0) return Effect.succeed("refreshed" as const);
          return Effect.fail(
            createGitCommandError(
              "GitCore.fetchUpstreamRefForStatus",
              cwd,
              args,
              result.value.stderr.trim() ||
                `${commandLabel(args)} failed: code=${result.value.code}`,
            ),
          );
        }),
      );
    };

    const upstreamRefreshPolicy = makeStatusUpstreamRefreshCacheTimeToLive();

    const statusUpstreamRefreshCache = yield* Cache.makeWith({
      capacity: STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY,
      lookup: (cacheKey: StatusUpstreamRefreshCacheKey) =>
        Effect.gen(function* () {
          const presence = yield* remotePresence(
            cacheKey.cwd,
            cacheKey.remoteName,
            "GitCore.checkStatusUpstreamRemote",
            "skip-when-busy",
          );
          if (presence === "missing") return "missing-remote" as const;
          return yield* fetchUpstreamRefForStatus(cacheKey.cwd, cacheKey);
        }).pipe(
          Effect.catch((cause) => {
            const failures = upstreamRefreshPolicy.getFailureCount(cacheKey);
            const logFields = {
              cause,
              cwd: cacheKey.cwd,
              remoteName: cacheKey.remoteName,
              upstreamBranch: cacheKey.upstreamBranch,
            };
            const log =
              failures === 0
                ? Effect.logWarning(
                    "Git status upstream refresh failed; retry is temporarily paused",
                    logFields,
                  )
                : Effect.logDebug(
                    "Git status upstream refresh failed again; backing off",
                    logFields,
                  );
            return log.pipe(Effect.as("failed" as const));
          }),
        ),
      timeToLive: upstreamRefreshPolicy.timeToLive,
    });

    const refreshStatusUpstreamIfStale = (cwd: string): Effect.Effect<void, GitCommandError> =>
      Effect.gen(function* () {
        const upstream = yield* resolveCurrentUpstream(cwd, true);
        if (!upstream) return;
        yield* Cache.get(
          statusUpstreamRefreshCache,
          new StatusUpstreamRefreshCacheKey({
            cwd,
            upstreamRef: upstream.upstreamRef,
            remoteName: upstream.remoteName,
            upstreamBranch: upstream.upstreamBranch,
          }),
        );
      });

    const scheduleStatusUpstreamRefresh = (cwd: string) =>
      refreshStatusUpstreamIfStale(cwd).pipe(
        Effect.catchIf(isMissingGitCwdError, () => Effect.void),
        Effect.ignoreCause({ log: true }),
        Effect.forkIn(statusRefreshScope),
        Effect.asVoid,
      );

    const resolveDefaultBranchName = (
      cwd: string,
      remoteName: string,
    ): Effect.Effect<string | null, GitCommandError> =>
      executeGit(
        "GitCore.resolveDefaultBranchName",
        cwd,
        ["symbolic-ref", `refs/remotes/${remoteName}/HEAD`],
        { allowNonZeroExit: true },
      ).pipe(
        Effect.map((result) => {
          if (result.code !== 0) {
            return null;
          }
          return parseDefaultBranchFromRemoteHeadRef(result.stdout, remoteName);
        }),
      );

    const remoteBranchExists = (
      cwd: string,
      remoteName: string,
      branch: string,
    ): Effect.Effect<boolean, GitCommandError> =>
      executeGit(
        "GitCore.remoteBranchExists",
        cwd,
        ["show-ref", "--verify", "--quiet", `refs/remotes/${remoteName}/${branch}`],
        {
          allowNonZeroExit: true,
        },
      ).pipe(Effect.map((result) => result.code === 0));

    // Only a proven absence may read as "no origin": an unanswered probe must never promote another remote that callers then fetch.
    const originRemoteExists = (cwd: string): Effect.Effect<boolean, GitCommandError> =>
      remotePresence(cwd, "origin", "GitCore.originRemoteExists", "wait").pipe(
        Effect.map((presence) => presence !== "missing"),
      );

    const listRemoteNames = (cwd: string): Effect.Effect<ReadonlyArray<string>, GitCommandError> =>
      runGitStdout("GitCore.listRemoteNames", cwd, ["remote"]).pipe(
        Effect.map((stdout) => parseRemoteNames(stdout).toReversed()),
      );

    const resolvePrimaryRemoteName = (cwd: string): Effect.Effect<string, GitCommandError> =>
      Effect.gen(function* () {
        if (yield* originRemoteExists(cwd)) {
          return "origin";
        }
        const remotes = yield* listRemoteNames(cwd);
        const [firstRemote] = remotes;
        if (firstRemote) {
          return firstRemote;
        }
        return yield* createGitCommandError(
          "GitCore.resolvePrimaryRemoteName",
          cwd,
          ["remote"],
          "No git remote is configured for this repository.",
        );
      });

    const resolvePushRemoteName = (
      cwd: string,
      branch: string,
    ): Effect.Effect<string | null, GitCommandError> =>
      Effect.gen(function* () {
        const branchPushRemote = yield* runGitStdout(
          "GitCore.resolvePushRemoteName.branchPushRemote",
          cwd,
          ["config", "--get", `branch.${branch}.pushRemote`],
          true,
        ).pipe(Effect.map((stdout) => stdout.trim()));
        if (branchPushRemote.length > 0) {
          return branchPushRemote;
        }

        const pushDefaultRemote = yield* runGitStdout(
          "GitCore.resolvePushRemoteName.remotePushDefault",
          cwd,
          ["config", "--get", "remote.pushDefault"],
          true,
        ).pipe(Effect.map((stdout) => stdout.trim()));
        if (pushDefaultRemote.length > 0) {
          return pushDefaultRemote;
        }

        return yield* resolvePrimaryRemoteName(cwd).pipe(Effect.catch(() => Effect.succeed(null)));
      });

    const ensureRemote: GitCoreShape["ensureRemote"] = (input) =>
      Effect.gen(function* () {
        const preferredName = sanitizeRemoteName(input.preferredName);
        const normalizedTargetUrl = normalizeRemoteUrl(input.url);
        const remoteFetchUrls = yield* runGitStdout(
          "GitCore.ensureRemote.listRemoteUrls",
          input.cwd,
          ["remote", "-v"],
        ).pipe(Effect.map((stdout) => parseRemoteFetchUrls(stdout)));

        for (const [remoteName, remoteUrl] of remoteFetchUrls.entries()) {
          if (normalizeRemoteUrl(remoteUrl) === normalizedTargetUrl) {
            return remoteName;
          }
        }

        let remoteName = preferredName;
        let suffix = 1;
        while (remoteFetchUrls.has(remoteName)) {
          remoteName = `${preferredName}-${suffix}`;
          suffix += 1;
        }

        yield* runGit("GitCore.ensureRemote.add", input.cwd, [
          "remote",
          "add",
          remoteName,
          input.url,
        ]);
        return remoteName;
      });

    const resolveBaseBranchForNoUpstream = (
      cwd: string,
      branch: string,
    ): Effect.Effect<string | null, GitCommandError> =>
      Effect.gen(function* () {
        const configuredBaseBranch = yield* runGitStdout(
          "GitCore.resolveBaseBranchForNoUpstream.config",
          cwd,
          ["config", "--get", `branch.${branch}.gh-merge-base`],
          true,
        ).pipe(Effect.map((stdout) => stdout.trim()));

        const primaryRemoteName = yield* resolvePrimaryRemoteName(cwd).pipe(
          Effect.catch(() => Effect.succeed(null)),
        );
        const defaultBranch =
          primaryRemoteName === null
            ? null
            : yield* resolveDefaultBranchName(cwd, primaryRemoteName);
        const candidates = [
          configuredBaseBranch.length > 0 ? configuredBaseBranch : null,
          defaultBranch,
          ...DEFAULT_BASE_BRANCH_CANDIDATES,
        ];

        for (const candidate of candidates) {
          if (!candidate) {
            continue;
          }

          const remotePrefix =
            primaryRemoteName && primaryRemoteName !== "origin" ? `${primaryRemoteName}/` : null;
          const normalizedCandidate = candidate.startsWith("origin/")
            ? candidate.slice("origin/".length)
            : remotePrefix && candidate.startsWith(remotePrefix)
              ? candidate.slice(remotePrefix.length)
              : candidate;
          if (normalizedCandidate.length === 0 || normalizedCandidate === branch) {
            continue;
          }

          const localCandidate = yield* resolveNewestBranchRef(cwd, normalizedCandidate);
          if (localCandidate) {
            return localCandidate;
          }

          if (
            primaryRemoteName &&
            (yield* remoteBranchExists(cwd, primaryRemoteName, normalizedCandidate))
          ) {
            return `${primaryRemoteName}/${normalizedCandidate}`;
          }
        }

        return null;
      });

    const computeAheadCountAgainstBase = (
      cwd: string,
      branch: string,
    ): Effect.Effect<number, GitCommandError> =>
      Effect.gen(function* () {
        const baseBranch = yield* resolveBaseBranchForNoUpstream(cwd, branch);
        if (!baseBranch) {
          return 0;
        }

        const result = yield* executeGit(
          "GitCore.computeAheadCountAgainstBase",
          cwd,
          ["rev-list", "--count", `${baseBranch}..HEAD`],
          { allowNonZeroExit: true },
        );
        if (result.code !== 0) {
          return 0;
        }

        const parsed = Number.parseInt(result.stdout.trim(), 10);
        return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
      });

    const readBranchRecency = (cwd: string): Effect.Effect<Map<string, number>, GitCommandError> =>
      Effect.gen(function* () {
        const branchRecency = yield* executeGit(
          "GitCore.readBranchRecency",
          cwd,
          [
            "for-each-ref",
            "--format=%(refname:short)%09%(committerdate:unix)",
            "refs/heads",
            "refs/remotes",
          ],
          {
            timeoutMs: 15_000,
            allowNonZeroExit: true,
          },
        );

        const branchLastCommit = new Map<string, number>();
        if (branchRecency.code !== 0) {
          return branchLastCommit;
        }

        for (const line of branchRecency.stdout.split("\n")) {
          if (line.length === 0) {
            continue;
          }
          const [name, lastCommitRaw] = line.split("\t");
          if (!name) {
            continue;
          }
          const lastCommit = Number.parseInt(lastCommitRaw ?? "0", 10);
          branchLastCommit.set(name, Number.isFinite(lastCommit) ? lastCommit : 0);
        }

        return branchLastCommit;
      });

    const readStatusDetails = (
      cwd: string,
      refreshUpstream: boolean,
      options: {
        readonly includeRepoMetadata?: boolean;
        readonly includeRemoteMetadata?: boolean;
      } = {},
    ) =>
      Effect.gen(function* () {
        const includeRepoMetadata = options.includeRepoMetadata ?? true;
        const includeRemoteMetadata = options.includeRemoteMetadata ?? includeRepoMetadata;
        const operation = "GitCore.statusDetails.isInsideWorkTree";
        const args = ["rev-parse", "--is-inside-work-tree"] as const;
        const isInsideWorkTree = yield* executeGit(operation, cwd, args, {
          allowNonZeroExit: true,
          timeoutMs: 5_000,
          env: GIT_ENGLISH_MESSAGES_ENV,
        }).pipe(
          Effect.flatMap((result) => {
            if (result.code === 0) {
              return Effect.succeed(result.stdout.trim() === "true");
            }
            if (isNotAGitRepositoryResult(result)) {
              return Effect.succeed(false);
            }
            return Effect.fail(
              createGitCommandError(
                operation,
                cwd,
                args,
                result.stderr.trim() || `${commandLabel(args)} failed: code=${result.code}`,
              ),
            );
          }),
          Effect.catchIf(isMissingGitCwdError, () => Effect.succeed(false)),
        );
        if (!isInsideWorkTree) {
          return NON_REPOSITORY_STATUS_DETAILS;
        }

        if (refreshUpstream) {
          yield* scheduleStatusUpstreamRefresh(cwd);
        }

        const statusStdout = yield* runGitNulMetadata("GitCore.statusDetails.status", cwd, [
          "status",
          "--porcelain=2",
          "--branch",
          "-z",
        ]).pipe(Effect.catchIf(isMissingGitCwdError, () => Effect.succeed(null)));
        if (statusStdout === null) {
          return NON_REPOSITORY_STATUS_DETAILS;
        }

        const parsedStatus = parseGitStatusPorcelain(statusStdout);
        const branch = parsedStatus.branch;
        const upstreamRef = parsedStatus.upstreamRef;
        const {
          hasWorkingTreeChanges,
          hasTrackedDeletion,
          hasUntrackedDirectory,
          changedFilesWithoutNumstat,
          untrackedFilesWithoutNumstat,
        } = parsedStatus;

        const needsMoveAwareCheck =
          hasWorkingTreeChanges &&
          untrackedFilesWithoutNumstat.size > 0 &&
          (hasTrackedDeletion || hasUntrackedDirectory);

        const [
          upstreamBranch,
          configuredPrBaseBranch,
          aheadBehind,
          remoteMeta,
          moveAwareWorkingTree,
          preloadedNumstatOutputs,
        ] = yield* Effect.all(
          [
            branch && upstreamRef
              ? runGitStdout(
                  "GitCore.statusDetails.upstreamMergeBranch",
                  cwd,
                  ["config", "--get", `branch.${branch}.merge`],
                  true,
                ).pipe(
                  Effect.map(normalizeConfiguredMergeBranch),
                  Effect.catch(() => Effect.succeed(null)),
                )
              : Effect.succeed(null),
            includeRepoMetadata && branch
              ? runGitStdout(
                  "GitCore.statusDetails.configuredPrBaseBranch",
                  cwd,
                  ["config", "--get", `branch.${branch}.gh-merge-base`],
                  true,
                ).pipe(
                  Effect.map((stdout) => stdout.trim()),
                  Effect.map((trimmed) => (trimmed.length > 0 ? trimmed : null)),
                  Effect.catch(() => Effect.succeed(null)),
                )
              : Effect.succeed(null),
            !upstreamRef && branch
              ? computeAheadCountAgainstBase(cwd, branch).pipe(
                  Effect.map((aheadCount) => ({ aheadCount, behindCount: 0 })),
                  Effect.catch(() => Effect.succeed({ aheadCount: 0, behindCount: 0 })),
                )
              : Effect.succeed({
                  aheadCount: parsedStatus.aheadCount,
                  behindCount: parsedStatus.behindCount,
                }),
            includeRemoteMetadata
              ? resolvePrimaryRemoteName(cwd).pipe(
                  Effect.catch(() => Effect.succeed(null)),
                  Effect.flatMap(
                    (
                      primaryRemoteName,
                    ): Effect.Effect<{
                      readonly primaryRemoteName: string | null;
                      readonly defaultBranchName: string | null;
                    }> =>
                      primaryRemoteName === null
                        ? Effect.succeed({ primaryRemoteName: null, defaultBranchName: null })
                        : resolveDefaultBranchName(cwd, primaryRemoteName).pipe(
                            Effect.catch(() => Effect.succeed(null)),
                            Effect.map((defaultBranchName) => ({
                              primaryRemoteName,
                              defaultBranchName,
                            })),
                          ),
                  ),
                )
              : Effect.succeed({ primaryRemoteName: null, defaultBranchName: null }),
            needsMoveAwareCheck ? readMoveAwareWorkingTreeSummary(cwd) : Effect.succeed(null),
            hasWorkingTreeChanges && !needsMoveAwareCheck
              ? Effect.all(
                  [
                    runGitNulMetadata("GitCore.statusDetails.unstagedNumstat", cwd, [
                      "diff",
                      "--numstat",
                      "-z",
                    ]),
                    runGitNulMetadata("GitCore.statusDetails.stagedNumstat", cwd, [
                      "diff",
                      "--cached",
                      "--numstat",
                      "-z",
                    ]),
                  ],
                  { concurrency: "unbounded" },
                ).pipe(Effect.catchIf(isMissingGitCwdError, () => Effect.succeed(null)))
              : Effect.succeed(undefined),
          ],
          { concurrency: "unbounded" },
        );

        const { aheadCount, behindCount } = aheadBehind;
        const { primaryRemoteName, defaultBranchName } = remoteMeta;
        const repoMetadata = {
          isRepo: true,
          hasOriginRemote: primaryRemoteName === "origin",
          isDefaultBranch:
            branch !== null && defaultBranchName !== null && branch === defaultBranchName,
        } as const;

        if (moveAwareWorkingTree) {
          return {
            ...repoMetadata,
            branch,
            upstreamRef,
            upstreamBranch,
            configuredPrBaseBranch,
            hasWorkingTreeChanges,
            workingTree: moveAwareWorkingTree,
            hasUpstream: upstreamRef !== null,
            aheadCount,
            behindCount,
          };
        }

        if (!hasWorkingTreeChanges) {
          return {
            ...repoMetadata,
            branch,
            upstreamRef,
            upstreamBranch,
            configuredPrBaseBranch,
            hasWorkingTreeChanges: false,
            workingTree: {
              files: [],
              insertions: 0,
              deletions: 0,
            },
            hasUpstream: upstreamRef !== null,
            aheadCount,
            behindCount,
          };
        }

        const numstatOutputs =
          preloadedNumstatOutputs !== undefined
            ? preloadedNumstatOutputs
            : yield* Effect.all(
                [
                  runGitNulMetadata("GitCore.statusDetails.unstagedNumstat", cwd, [
                    "diff",
                    "--numstat",
                    "-z",
                  ]),
                  runGitNulMetadata("GitCore.statusDetails.stagedNumstat", cwd, [
                    "diff",
                    "--cached",
                    "--numstat",
                    "-z",
                  ]),
                ],
                { concurrency: "unbounded" },
              ).pipe(Effect.catchIf(isMissingGitCwdError, () => Effect.succeed(null)));
        if (numstatOutputs === null) {
          return NON_REPOSITORY_STATUS_DETAILS;
        }

        const [unstagedNumstatStdout, stagedNumstatStdout] = numstatOutputs;
        const workingTree = summarizeGitNumstatOutputs([
          stagedNumstatStdout,
          unstagedNumstatStdout,
        ]);
        let files = workingTree.files;
        let insertions = workingTree.insertions;
        const deletions = workingTree.deletions;

        if (changedFilesWithoutNumstat.size > 0) {
          const filePathsWithStats = new Set<string>();
          for (const file of files) {
            filePathsWithStats.add(file.path);
          }
          let expandedFiles: Array<{ path: string; insertions: number; deletions: number }> | null =
            null;

          for (const filePath of changedFilesWithoutNumstat) {
            if (filePathsWithStats.has(filePath)) continue;

            const addedInsertions = untrackedFilesWithoutNumstat.has(filePath)
              ? yield* Effect.tryPromise(() =>
                  countUntrackedStatusLines(nodePath.join(cwd, filePath)),
                ).pipe(Effect.catch(() => Effect.succeed(0)))
              : 0;

            expandedFiles ??= [...files];
            expandedFiles.push({ path: filePath, insertions: addedInsertions, deletions: 0 });
            filePathsWithStats.add(filePath);
            insertions += addedInsertions;
          }

          if (expandedFiles !== null) {
            files = expandedFiles.toSorted((a, b) => a.path.localeCompare(b.path));
          }
        }

        return {
          ...repoMetadata,
          branch,
          upstreamRef,
          upstreamBranch,
          configuredPrBaseBranch,
          hasWorkingTreeChanges,
          workingTree: {
            files,
            insertions,
            deletions,
          },
          hasUpstream: upstreamRef !== null,
          aheadCount,
          behindCount,
        };
      });

    const statusDetails: GitCoreShape["statusDetails"] = (cwd, options) =>
      readStatusDetails(
        cwd,
        true,
        options?.includeRemoteMetadata !== undefined
          ? { includeRemoteMetadata: options.includeRemoteMetadata }
          : undefined,
      );

    const readActionStatus: GitCoreShape["readActionStatus"] = (cwd) =>
      Effect.gen(function* () {
        yield* scheduleStatusUpstreamRefresh(cwd);
        const headers: string[] = [];
        let hasWorkingTreeChanges = false;
        yield* executeGit(
          "GitCore.readActionStatus",
          cwd,
          ["status", "--porcelain=2", "--branch", "-z"],
          {
            outputMode: "truncate",
            progress: {
              stdoutLineDelimiter: "\0",
              onStdoutLine: (record) =>
                Effect.sync(() => {
                  // Headers precede all file records; rename source paths must never be read as headers even if their names match.
                  if (hasWorkingTreeChanges) return;
                  if (record.startsWith("# ")) headers.push(record);
                  else hasWorkingTreeChanges = true;
                }),
            },
          },
        );
        const parsed = parseGitStatusPorcelain(headers.join("\0"));
        const aheadCount =
          !parsed.upstreamRef && parsed.branch
            ? yield* computeAheadCountAgainstBase(cwd, parsed.branch).pipe(
                Effect.catch(() => Effect.succeed(0)),
              )
            : parsed.aheadCount;
        return {
          branch: parsed.branch,
          upstreamRef: parsed.upstreamRef,
          hasUpstream: parsed.upstreamRef !== null,
          aheadCount,
          behindCount: parsed.behindCount,
          hasWorkingTreeChanges,
        };
      });

    const readBranchContext: GitCoreShape["readBranchContext"] = (cwd) =>
      Effect.gen(function* () {
        const branchOperation = "GitCore.readBranchContext.branch";
        const branchArgs = ["symbolic-ref", "--quiet", "--short", "HEAD"] as const;
        const branchResult = yield* executeGit(branchOperation, cwd, branchArgs, {
          allowNonZeroExit: true,
          timeoutMs: 5_000,
          maxOutputBytes: 4_096,
        }).pipe(Effect.catchIf(isMissingGitCwdError, () => Effect.succeed(null)));
        if (branchResult === null || branchResult.code === 128) {
          return { isRepo: false, branch: null, upstreamRef: null };
        }
        if (branchResult.code !== 0 && branchResult.code !== 1) {
          return yield* createGitCommandError(
            branchOperation,
            cwd,
            branchArgs,
            branchResult.stderr.trim() ||
              `${commandLabel(branchArgs)} failed: code=${branchResult.code}`,
          );
        }

        const branch = branchResult.code === 0 ? branchResult.stdout.trim() || null : null;
        if (branch === null) {
          return { isRepo: true, branch: null, upstreamRef: null };
        }

        const upstreamResult = yield* executeGit(
          "GitCore.readBranchContext.upstream",
          cwd,
          ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
          { allowNonZeroExit: true, timeoutMs: 5_000, maxOutputBytes: 4_096 },
        );
        return {
          isRepo: true,
          branch,
          upstreamRef: upstreamResult.code === 0 ? upstreamResult.stdout.trim() || null : null,
        };
      });

    const status: GitCoreShape["status"] = (input) =>
      Effect.gen(function* () {
        const details = yield* readStatusDetails(input.cwd, false, {
          includeRepoMetadata: false,
        });
        if (details.hasUpstream) {
          yield* scheduleStatusUpstreamRefresh(input.cwd);
        }
        return {
          branch: details.branch,
          hasWorkingTreeChanges: details.hasWorkingTreeChanges,
          workingTree: details.workingTree,
          hasUpstream: details.hasUpstream,
          upstreamBranch: details.upstreamBranch,
          aheadCount: details.aheadCount,
          behindCount: details.behindCount,
          pr: null,
        };
      });

    const {
      readUnstagedPatch,
      readStagedPatch,
      readWorkingTreePatch,
      readFileAtRev,
      readBranchPatch,
      blameLine,
      readRefPatch,
      readDiffStats,
    } = createGitCoreDiffOps({
      fileSystem,
      executeGit,
      resolveBaseBranchForNoUpstream,
      statusDetails,
    });

    const prepareCommitContext: GitCoreShape["prepareCommitContext"] = (cwd, filePaths) =>
      Effect.gen(function* () {
        if (filePaths && filePaths.length > 0) {
          if (filePaths.some((filePath) => filePath.includes("\0"))) {
            return yield* createGitCommandError(
              "GitCore.prepareCommitContext.addSelected",
              cwd,
              ["add", "-A"],
              "Selected file paths cannot contain NUL characters.",
            );
          }
          yield* executeGit(
            "GitCore.prepareCommitContext.reset",
            cwd,
            ["reset"],
            GIT_MUTATION_OPTIONS,
          ).pipe(Effect.catch(() => Effect.void));
          // A pathspec file avoids OS argument-size limits for large selections.
          yield* Effect.scoped(
            Effect.gen(function* () {
              const directory = yield* fileSystem.makeTempDirectoryScoped({
                prefix: "qooqi-git-pathspec-",
              });
              const pathspec = nodePath.join(directory, "paths");
              yield* fileSystem.writeFileString(pathspec, `${filePaths.join("\0")}\0`);
              yield* executeGit(
                "GitCore.prepareCommitContext.addSelected",
                cwd,
                ["add", "-A", `--pathspec-from-file=${pathspec}`, "--pathspec-file-nul"],
                GIT_MUTATION_OPTIONS,
              );
            }),
          ).pipe(
            Effect.mapError(
              toGitCommandError(
                {
                  operation: "GitCore.prepareCommitContext.addSelected",
                  cwd,
                  args: ["add", "-A"],
                },
                "failed to stage selected files.",
              ),
            ),
          );
        } else {
          yield* executeGit(
            "GitCore.prepareCommitContext.addAll",
            cwd,
            ["add", "-A"],
            GIT_MUTATION_OPTIONS,
          );
        }

        const stagedSummary = yield* executeGit(
          "GitCore.prepareCommitContext.stagedSummary",
          cwd,
          ["diff", "--cached", "--name-status"],
          GIT_MUTATION_OPTIONS,
        ).pipe(Effect.map((result) => result.stdout.trim()));
        if (stagedSummary.length === 0) {
          return null;
        }

        const stagedPatch = yield* executeGit(
          "GitCore.prepareCommitContext.stagedPatch",
          cwd,
          ["diff", "--cached", "--patch", "--minimal", "--no-ext-diff", "--no-textconv"],
          GIT_MUTATION_OPTIONS,
        ).pipe(Effect.map((result) => result.stdout));

        return {
          stagedSummary,
          stagedPatch,
        };
      });

    const commit: GitCoreShape["commit"] = (cwd, subject, body, options?: GitCommitOptions) =>
      Effect.gen(function* () {
        const args = ["commit", "-m", subject];
        const trimmedBody = body.trim();
        if (trimmedBody.length > 0) {
          args.push("-m", trimmedBody);
        }
        const progress = options?.progress
          ? {
              ...(options.progress.onOutputLine
                ? {
                    onStdoutLine: (line: string) =>
                      options.progress?.onOutputLine?.({ stream: "stdout", text: line }) ??
                      Effect.void,
                    onStderrLine: (line: string) =>
                      options.progress?.onOutputLine?.({ stream: "stderr", text: line }) ??
                      Effect.void,
                  }
                : {}),
              ...(options.progress.onHookStarted
                ? { onHookStarted: options.progress.onHookStarted }
                : {}),
              ...(options.progress.onHookFinished
                ? { onHookFinished: options.progress.onHookFinished }
                : {}),
            }
          : null;
        yield* executeGit("GitCore.commit.commit", cwd, args, {
          ...GIT_MUTATION_OPTIONS,
          ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(progress ? { progress } : {}),
        }).pipe(Effect.asVoid);
        const commitSha = yield* runGitStdout("GitCore.commit.revParseHead", cwd, [
          "rev-parse",
          "HEAD",
        ]).pipe(Effect.map((stdout) => stdout.trim()));

        return { commitSha };
      });

    const pushCurrentBranch: GitCoreShape["pushCurrentBranch"] = (cwd, fallbackBranch) =>
      Effect.gen(function* () {
        const details = yield* readActionStatus(cwd);
        const branch = details.branch ?? fallbackBranch;
        if (!branch) {
          return yield* createGitCommandError(
            "GitCore.pushCurrentBranch",
            cwd,
            ["push"],
            "Cannot push from detached HEAD.",
          );
        }

        const hasNoLocalDelta = details.aheadCount === 0 && details.behindCount === 0;
        if (hasNoLocalDelta) {
          if (details.hasUpstream) {
            return {
              status: "skipped_up_to_date" as const,
              branch,
              ...(details.upstreamRef ? { upstreamBranch: details.upstreamRef } : {}),
            };
          }

          const comparableBaseBranch = yield* resolveBaseBranchForNoUpstream(cwd, branch).pipe(
            Effect.catch(() => Effect.succeed(null)),
          );
          if (comparableBaseBranch) {
            const publishRemoteName = yield* resolvePushRemoteName(cwd, branch).pipe(
              Effect.catch(() => Effect.succeed(null)),
            );
            if (!publishRemoteName) {
              return {
                status: "skipped_up_to_date" as const,
                branch,
              };
            }

            const hasRemoteBranch = yield* remoteBranchExists(cwd, publishRemoteName, branch).pipe(
              Effect.catch(() => Effect.succeed(false)),
            );
            if (hasRemoteBranch) {
              return {
                status: "skipped_up_to_date" as const,
                branch,
              };
            }
          }
        }

        if (!details.hasUpstream) {
          const publishRemoteName = yield* resolvePushRemoteName(cwd, branch);
          if (!publishRemoteName) {
            return yield* createGitCommandError(
              "GitCore.pushCurrentBranch",
              cwd,
              ["push"],
              "Cannot push because no git remote is configured for this repository.",
            );
          }
          yield* executeGit(
            "GitCore.pushCurrentBranch.pushWithUpstream",
            cwd,
            ["push", "-u", publishRemoteName, branch],
            GIT_MUTATION_OPTIONS,
          );
          return {
            status: "pushed" as const,
            branch,
            upstreamBranch: `${publishRemoteName}/${branch}`,
            setUpstream: true,
          };
        }

        const currentUpstream = yield* resolveCurrentUpstream(cwd).pipe(
          Effect.catch(() => Effect.succeed(null)),
        );
        if (currentUpstream) {
          yield* executeGit(
            "GitCore.pushCurrentBranch.pushUpstream",
            cwd,
            ["push", currentUpstream.remoteName, `HEAD:${currentUpstream.upstreamBranch}`],
            GIT_MUTATION_OPTIONS,
          );
          return {
            status: "pushed" as const,
            branch,
            upstreamBranch: currentUpstream.upstreamRef,
            setUpstream: false,
          };
        }

        yield* executeGit("GitCore.pushCurrentBranch.push", cwd, ["push"], GIT_MUTATION_OPTIONS);
        return {
          status: "pushed" as const,
          branch,
          ...(details.upstreamRef ? { upstreamBranch: details.upstreamRef } : {}),
          setUpstream: false,
        };
      });

    const pullCurrentBranch: GitCoreShape["pullCurrentBranch"] = (cwd) =>
      Effect.gen(function* () {
        // Pull already refreshes its upstream; an extra fetch would compete with it to update the same remote-tracking ref.
        const details = yield* readStatusDetails(cwd, false);
        const branch = details.branch;
        if (!branch) {
          return yield* createGitCommandError(
            "GitCore.pullCurrentBranch",
            cwd,
            ["pull", "--ff-only"],
            "Cannot pull from detached HEAD.",
          );
        }
        if (!details.hasUpstream) {
          return yield* createGitCommandError(
            "GitCore.pullCurrentBranch",
            cwd,
            ["pull", "--ff-only"],
            "Current branch has no upstream configured. Push with upstream first.",
          );
        }
        const beforeSha = yield* runGitStdout(
          "GitCore.pullCurrentBranch.beforeSha",
          cwd,
          ["rev-parse", "HEAD"],
          true,
        ).pipe(Effect.map((stdout) => stdout.trim()));
        yield* executeGit("GitCore.pullCurrentBranch.pull", cwd, ["pull", "--ff-only"], {
          timeoutMs: 30_000,
          fallbackErrorMessage: "git pull failed",
        }).pipe(
          Effect.mapError((error) => {
            const friendlyDetail = explainPullBlockedByLocalChanges(error);
            if (!friendlyDetail) return error;
            return createGitCommandError(
              "GitCore.pullCurrentBranch.pull",
              cwd,
              ["pull", "--ff-only"],
              friendlyDetail,
              error,
            );
          }),
        );
        const afterSha = yield* runGitStdout(
          "GitCore.pullCurrentBranch.afterSha",
          cwd,
          ["rev-parse", "HEAD"],
          true,
        ).pipe(Effect.map((stdout) => stdout.trim()));

        const refreshed = yield* readStatusDetails(cwd, false);
        return {
          status: beforeSha.length > 0 && beforeSha === afterSha ? "skipped_up_to_date" : "pulled",
          branch,
          upstreamBranch: refreshed.upstreamRef,
        };
      });

    const readRangeContext: GitCoreShape["readRangeContext"] = (cwd, baseBranch) =>
      Effect.gen(function* () {
        const base = (yield* resolveNewestBranchRef(cwd, baseBranch)) ?? baseBranch;
        const range = `${base}..HEAD`;
        // The base can hold newer commits than this branch started from; comparing with
        // the merge base keeps them out of the diff. Unrelated histories have none.
        const mergeBase = yield* runGitStdout(
          "GitCore.readRangeContext.mergeBase",
          cwd,
          ["merge-base", base, "HEAD"],
          true,
        ).pipe(Effect.map((stdout) => stdout.trim()));
        const diffRange = `${mergeBase || base}..HEAD`;
        const [commitSummary, diffSummary, diffPatchResult] = yield* Effect.all(
          [
            runGitStdout("GitCore.readRangeContext.log", cwd, [
              "log",
              "--no-show-signature",
              "--oneline",
              range,
            ]),
            runGitStdout("GitCore.readRangeContext.diffStat", cwd, ["diff", "--stat", diffRange]),
            execute({
              operation: "GitCore.readRangeContext.diffPatch",
              cwd,
              args: ["diff", "--patch", "--minimal", "--no-ext-diff", "--no-textconv", diffRange],
              maxOutputBytes: 10_000_000,
            }),
          ],
          { concurrency: "unbounded" },
        );
        const diffPatch = diffPatchResult.stdout;

        return {
          commitSummary,
          diffSummary,
          diffPatch,
        };
      });

    const readConfigValue: GitCoreShape["readConfigValue"] = (cwd, key) =>
      runGitStdout("GitCore.readConfigValue", cwd, ["config", "--get", key], true).pipe(
        Effect.map((stdout) => stdout.trim()),
        Effect.map((trimmed) => (trimmed.length > 0 ? trimmed : null)),
      );

    const listBranches: GitCoreShape["listBranches"] = (input) =>
      Effect.gen(function* () {
        const branchRecencyPromise = readBranchRecency(input.cwd).pipe(
          Effect.catch(() => Effect.succeed(new Map<string, number>())),
        );
        const localBranchResult = yield* executeGit(
          "GitCore.listBranches.branchNoColor",
          input.cwd,
          ["branch", "--no-color"],
          {
            timeoutMs: 10_000,
            allowNonZeroExit: true,
            env: GIT_ENGLISH_MESSAGES_ENV,
          },
        ).pipe(
          Effect.catchIf(isMissingGitCwdError, () =>
            Effect.succeed({
              code: 128,
              stdout: "",
              stderr: "fatal: not a git repository",
            }),
          ),
        );

        if (localBranchResult.code !== 0) {
          const stderr = localBranchResult.stderr.trim();
          if (isNotAGitRepositoryResult(localBranchResult)) {
            return { branches: [], isRepo: false, hasOriginRemote: false };
          }
          return yield* createGitCommandError(
            "GitCore.listBranches",
            input.cwd,
            ["branch", "--no-color"],
            stderr || "git branch failed",
          );
        }

        const remoteBranchResultEffect = executeGit(
          "GitCore.listBranches.remoteBranches",
          input.cwd,
          ["branch", "--no-color", "--remotes"],
          {
            timeoutMs: 10_000,
            allowNonZeroExit: true,
          },
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning(
              `GitCore.listBranches: remote branch lookup failed for ${input.cwd}: ${error.message}. Falling back to an empty remote branch list.`,
            ).pipe(Effect.as({ code: 1, stdout: "", stderr: "" })),
          ),
        );

        const remoteNamesResultEffect = executeGit(
          "GitCore.listBranches.remoteNames",
          input.cwd,
          ["remote"],
          {
            timeoutMs: 5_000,
            allowNonZeroExit: true,
          },
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning(
              `GitCore.listBranches: remote name lookup failed for ${input.cwd}: ${error.message}. Falling back to an empty remote name list.`,
            ).pipe(Effect.as({ code: 1, stdout: "", stderr: "" })),
          ),
        );

        const branchMetadata = yield* Effect.all(
          [
            resolvePrimaryRemoteName(input.cwd).pipe(
              Effect.flatMap((primaryRemoteName) =>
                resolveDefaultBranchName(input.cwd, primaryRemoteName),
              ),
              Effect.catch(() => Effect.succeed(null)),
            ),
            executeGit(
              "GitCore.listBranches.worktreeList",
              input.cwd,
              ["worktree", "list", "--porcelain"],
              {
                timeoutMs: 5_000,
                allowNonZeroExit: true,
              },
            ),
            remoteBranchResultEffect,
            remoteNamesResultEffect,
            branchRecencyPromise,
          ],
          { concurrency: "unbounded" },
        ).pipe(Effect.catchIf(isMissingGitCwdError, () => Effect.succeed(null)));
        if (branchMetadata === null) {
          return { branches: [], isRepo: false, hasOriginRemote: false };
        }

        const [
          defaultBranch,
          worktreeList,
          remoteBranchResult,
          remoteNamesResult,
          branchLastCommit,
        ] = branchMetadata;

        const remoteNames =
          remoteNamesResult.code === 0 ? parseRemoteNames(remoteNamesResult.stdout) : [];
        if (remoteBranchResult.code !== 0 && remoteBranchResult.stderr.trim().length > 0) {
          yield* Effect.logWarning(
            `GitCore.listBranches: remote branch lookup returned code ${remoteBranchResult.code} for ${input.cwd}: ${remoteBranchResult.stderr.trim()}. Falling back to an empty remote branch list.`,
          );
        }
        if (remoteNamesResult.code !== 0 && remoteNamesResult.stderr.trim().length > 0) {
          yield* Effect.logWarning(
            `GitCore.listBranches: remote name lookup returned code ${remoteNamesResult.code} for ${input.cwd}: ${remoteNamesResult.stderr.trim()}. Falling back to an empty remote name list.`,
          );
        }

        const worktreeMap = new Map<string, string>();
        if (worktreeList.code === 0) {
          let currentPath: string | null = null;
          for (const line of worktreeList.stdout.split("\n")) {
            if (line.startsWith("worktree ")) {
              const candidatePath = line.slice("worktree ".length);
              const exists = yield* fileSystem.stat(candidatePath).pipe(
                Effect.map(() => true),
                Effect.catch(() => Effect.succeed(false)),
              );
              currentPath = exists ? candidatePath : null;
            } else if (line.startsWith("branch refs/heads/") && currentPath) {
              worktreeMap.set(line.slice("branch refs/heads/".length), currentPath);
            } else if (line === "") {
              currentPath = null;
            }
          }
        }

        const localBranches = localBranchResult.stdout
          .split("\n")
          .map(parseBranchLine)
          .filter((branch): branch is { name: string; current: boolean } => branch !== null)
          .map((branch) => ({
            name: branch.name,
            current: branch.current,
            isRemote: false,
            isDefault: branch.name === defaultBranch,
            worktreePath: worktreeMap.get(branch.name) ?? null,
          }))
          .toSorted((a, b) => {
            const aPriority = a.current ? 0 : a.isDefault ? 1 : 2;
            const bPriority = b.current ? 0 : b.isDefault ? 1 : 2;
            if (aPriority !== bPriority) return aPriority - bPriority;

            const aLastCommit = branchLastCommit.get(a.name) ?? 0;
            const bLastCommit = branchLastCommit.get(b.name) ?? 0;
            if (aLastCommit !== bLastCommit) return bLastCommit - aLastCommit;
            return a.name.localeCompare(b.name);
          });

        const remoteBranches =
          remoteBranchResult.code === 0
            ? remoteBranchResult.stdout
                .split("\n")
                .map(parseBranchLine)
                .filter((branch): branch is { name: string; current: boolean } => branch !== null)
                .map((branch) => {
                  const parsedRemoteRef = parseRemoteRefWithRemoteNames(branch.name, remoteNames);
                  const remoteBranch: {
                    name: string;
                    current: boolean;
                    isRemote: boolean;
                    remoteName?: string;
                    isDefault: boolean;
                    worktreePath: string | null;
                  } = {
                    name: branch.name,
                    current: false,
                    isRemote: true,
                    isDefault: false,
                    worktreePath: null,
                  };
                  if (parsedRemoteRef) {
                    remoteBranch.remoteName = parsedRemoteRef.remoteName;
                  }
                  return remoteBranch;
                })
                .toSorted((a, b) => {
                  const aLastCommit = branchLastCommit.get(a.name) ?? 0;
                  const bLastCommit = branchLastCommit.get(b.name) ?? 0;
                  if (aLastCommit !== bLastCommit) return bLastCommit - aLastCommit;
                  return a.name.localeCompare(b.name);
                })
            : [];

        const branches = [...localBranches, ...remoteBranches];

        return { branches, isRepo: true, hasOriginRemote: remoteNames.includes("origin") };
      });

    const listRecentCommits: GitCoreShape["listRecentCommits"] = (input) =>
      Effect.gen(function* () {
        const limit = input.limit ?? DEFAULT_GIT_RECENT_COMMIT_LIMIT;
        const result = yield* executeGit(
          "GitCore.listRecentCommits",
          input.cwd,
          ["log", "--format=%H%x1f%h%x1f%s%x1f%cI", "-n", String(limit)],
          {
            timeoutMs: 10_000,
            allowNonZeroExit: true,
          },
        ).pipe(
          Effect.catchIf(isMissingGitCwdError, () =>
            Effect.succeed({ code: 128, stdout: "", stderr: "fatal: not a git repository" }),
          ),
        );

        if (result.code !== 0) {
          return { commits: [] };
        }

        return { commits: parseRecentCommitLines(result.stdout) };
      });

    const {
      createWorktree,
      seedWorktreeDependencies,
      snapshotWorktree,
      recordWorktreeOwnership,
      verifyWorktreeOwnership,
      refreshWorktreeBase,
      createDetachedWorktree,
      fetchPullRequestBranch,
      fetchPullRequestCommit,
      fetchRemoteBranch,
      setBranchUpstream,
      removeWorktree,
    } = createGitCoreWorktreeOps({
      path,
      worktreesDir,
      buildGeneratedDetachedWorktreePath,
      executeGit,
      runGit,
      runGitStdout,
      branchExists,
      readBranchTracking,
      listRemoteNames,
      resolvePrimaryRemoteName,
      readConfigValue,
    });

    const deleteBranch: GitCoreShape["deleteBranch"] = (input) =>
      Effect.gen(function* () {
        const args = ["branch", input.force ? "-D" : "-d", "--", input.branch];
        yield* executeGit("GitCore.deleteBranch", input.cwd, args, {
          timeoutMs: 10_000,
          fallbackErrorMessage: "git branch delete failed",
        }).pipe(
          Effect.mapError((error) =>
            createGitCommandError(
              "GitCore.deleteBranch",
              input.cwd,
              args,
              `${commandLabel(args)} failed (cwd: ${input.cwd}): ${error instanceof Error ? error.message : String(error)}`,
              error,
            ),
          ),
        );
      });

    const deleteBranchIfUnchanged: GitCoreShape["deleteBranchIfUnchanged"] = (input) =>
      executeGit("GitCore.deleteBranchIfUnchanged", input.cwd, [
        "update-ref",
        "-d",
        `refs/heads/${input.branch}`,
        input.expectedHead,
      ]).pipe(Effect.asVoid);

    const renameBranch: GitCoreShape["renameBranch"] = (input) =>
      Effect.gen(function* () {
        if (input.oldBranch === input.newBranch) {
          return { branch: input.newBranch };
        }
        const targetBranch = yield* resolveAvailableBranchName(input.cwd, input.newBranch);

        yield* executeGit(
          "GitCore.renameBranch",
          input.cwd,
          ["branch", "-m", "--", input.oldBranch, targetBranch],
          {
            timeoutMs: 10_000,
            fallbackErrorMessage: "git branch rename failed",
          },
        );

        return { branch: targetBranch };
      });

    const publishBranch: GitCoreShape["publishBranch"] = (input) =>
      Effect.gen(function* () {
        const remoteName = yield* resolvePushRemoteName(input.cwd, input.branch);
        if (!remoteName) {
          return yield* createGitCommandError(
            "GitCore.publishBranch",
            input.cwd,
            ["push", "-u", "<remote>", input.branch],
            "Cannot publish branch because no git remote is configured for this repository.",
          );
        }
        yield* executeGit(
          "GitCore.publishBranch",
          input.cwd,
          ["push", "-u", remoteName, input.branch],
          {
            ...GIT_MUTATION_OPTIONS,
            fallbackErrorMessage: "git branch publish failed",
          },
        );
      }).pipe(Effect.asVoid);

    const createBranch: GitCoreShape["createBranch"] = (input) =>
      Effect.gen(function* () {
        yield* executeGit("GitCore.createBranch", input.cwd, ["branch", input.branch], {
          timeoutMs: 10_000,
          fallbackErrorMessage: "git branch create failed",
        });
        if (input.publish === true) {
          yield* publishBranch({ cwd: input.cwd, branch: input.branch });
        }
      }).pipe(Effect.asVoid);

    const resolveCheckoutBranchArgs = (input: {
      cwd: string;
      branch: string;
    }): Effect.Effect<readonly string[], GitCommandError> =>
      Effect.gen(function* () {
        const [localInputExists, remoteExists] = yield* Effect.all(
          [
            executeGit(
              "GitCore.checkoutBranch.localInputExists",
              input.cwd,
              ["show-ref", "--verify", "--quiet", `refs/heads/${input.branch}`],
              {
                timeoutMs: 5_000,
                allowNonZeroExit: true,
              },
            ).pipe(Effect.map((result) => result.code === 0)),
            executeGit(
              "GitCore.checkoutBranch.remoteExists",
              input.cwd,
              ["show-ref", "--verify", "--quiet", `refs/remotes/${input.branch}`],
              {
                timeoutMs: 5_000,
                allowNonZeroExit: true,
              },
            ).pipe(Effect.map((result) => result.code === 0)),
          ],
          { concurrency: "unbounded" },
        );

        const localTrackingBranch = remoteExists
          ? yield* executeGit(
              "GitCore.checkoutBranch.localTrackingBranch",
              input.cwd,
              ["for-each-ref", "--format=%(refname:short)\t%(upstream:short)", "refs/heads"],
              {
                timeoutMs: 5_000,
                allowNonZeroExit: true,
              },
            ).pipe(
              Effect.map((result) =>
                result.code === 0
                  ? parseTrackingBranchByUpstreamRef(result.stdout, input.branch)
                  : null,
              ),
            )
          : null;

        const localTrackedBranchCandidate = deriveLocalBranchNameFromRemoteRef(input.branch);
        const localTrackedBranchTargetExists =
          remoteExists && localTrackedBranchCandidate
            ? yield* executeGit(
                "GitCore.checkoutBranch.localTrackedBranchTargetExists",
                input.cwd,
                ["show-ref", "--verify", "--quiet", `refs/heads/${localTrackedBranchCandidate}`],
                {
                  timeoutMs: 5_000,
                  allowNonZeroExit: true,
                },
              ).pipe(Effect.map((result) => result.code === 0))
            : false;

        const checkoutArgs = localInputExists
          ? ["checkout", input.branch]
          : remoteExists && !localTrackingBranch && localTrackedBranchTargetExists
            ? ["checkout", input.branch]
            : remoteExists && !localTrackingBranch
              ? ["checkout", "--track", input.branch]
              : remoteExists && localTrackingBranch
                ? ["checkout", localTrackingBranch]
                : ["checkout", input.branch];

        return checkoutArgs;
      });

    const checkoutBranch: GitCoreShape["checkoutBranch"] = (input) =>
      Effect.gen(function* () {
        const checkoutArgs = yield* resolveCheckoutBranchArgs(input);
        const result = yield* executeGit(
          "GitCore.checkoutBranch.checkout",
          input.cwd,
          checkoutArgs,
          {
            timeoutMs: 10_000,
            allowNonZeroExit: true,
            fallbackErrorMessage: "git checkout failed",
          },
        );
        if (result.code !== 0) {
          const conflictingFiles = parseDirtyWorktreeFiles(result.stderr);
          if (conflictingFiles) {
            return yield* new GitCheckoutDirtyWorktreeError({
              branch: input.branch,
              cwd: input.cwd,
              conflictingFiles,
            });
          }
          const stderr = result.stderr.trim();
          return yield* createGitCommandError(
            "GitCore.checkoutBranch.checkout",
            input.cwd,
            checkoutArgs,
            stderr.length > 0 ? stderr : "git checkout failed",
          );
        }

        yield* Effect.forkScoped(
          refreshStatusUpstreamIfStale(input.cwd).pipe(Effect.ignoreCause({ log: true })),
        );
      });

    const stashAndCheckout: GitCoreShape["stashAndCheckout"] = (input) =>
      Effect.gen(function* () {
        const stashBefore = yield* listStashEntries(
          "GitCore.stashAndCheckout.stashListBefore",
          input.cwd,
        );

        yield* executeGit(
          "GitCore.stashAndCheckout.stashPush",
          input.cwd,
          ["stash", "push", "-u", "-m", `qooqi: stash before switching to ${input.branch}`],
          {
            timeoutMs: 30_000,
            fallbackErrorMessage: "git stash failed",
          },
        );

        const stashAfter = yield* listStashEntries(
          "GitCore.stashAndCheckout.stashListAfter",
          input.cwd,
        );
        const stashBeforeHashes = new Set(stashBefore.map((entry) => entry.hash));
        const createdStash =
          stashAfter.find((entry) => !stashBeforeHashes.has(entry.hash)) ??
          (stashAfter.length > stashBefore.length ? stashAfter[0] : undefined);

        const checkoutResult = yield* Effect.exit(checkoutBranch(input));
        if (Exit.isFailure(checkoutResult)) {
          if (createdStash) {
            const restoreResult = yield* executeGit(
              "GitCore.stashAndCheckout.restoreAfterCheckoutFailure.apply",
              input.cwd,
              ["stash", "apply", createdStash.hash],
              { timeoutMs: 30_000, allowNonZeroExit: true },
            );
            if (restoreResult.code === 0) {
              yield* dropStashByHash(input.cwd, createdStash.hash).pipe(
                Effect.catchTag("GitCommandError", (error) =>
                  Effect.logWarning(
                    `Could not drop restored stash ${createdStash.hash}: ${error.message}`,
                  ),
                ),
              );
            }
          }
          return yield* Effect.failCause(checkoutResult.cause);
        }

        if (!createdStash) return;

        // Apply first, then drop only after success so failed/conflicted reapplies keep the stash intact.
        const applyResult = yield* executeGit(
          "GitCore.stashAndCheckout.stashApply",
          input.cwd,
          ["stash", "apply", createdStash.hash],
          { timeoutMs: 30_000, allowNonZeroExit: true },
        );
        if (applyResult.code === 0) {
          yield* dropStashByHash(input.cwd, createdStash.hash).pipe(
            Effect.catchTag("GitCommandError", (error) =>
              Effect.logWarning(
                `Could not drop reapplied stash ${createdStash.hash}: ${error.message}`,
              ),
            ),
          );
          return;
        }

        yield* executeGit(
          "GitCore.stashAndCheckout.abortConflictedApply",
          input.cwd,
          ["reset", "--hard"],
          { timeoutMs: 30_000, allowNonZeroExit: true },
        ).pipe(Effect.ignore);
        yield* executeGit(
          "GitCore.stashAndCheckout.cleanConflictedApply",
          input.cwd,
          ["clean", "-fd"],
          { timeoutMs: 30_000, allowNonZeroExit: true },
        ).pipe(Effect.ignore);

        return yield* createGitCommandError(
          "GitCore.stashAndCheckout.stashApply",
          input.cwd,
          ["stash", "apply", createdStash.hash],
          "Stash could not be applied. Your changes are still saved in the stash.",
        );
      });

    const stashDrop: GitCoreShape["stashDrop"] = (input) =>
      executeGit("GitCore.stashDrop", input.cwd, ["stash", "drop", input.stashRef], {
        timeoutMs: 10_000,
        fallbackErrorMessage: "git stash drop failed",
      }).pipe(Effect.asVoid);

    const stashInfo: GitCoreShape["stashInfo"] = (input) =>
      Effect.gen(function* () {
        const stashLine = (yield* runGitStdout("GitCore.stashInfo.list", input.cwd, [
          "stash",
          "list",
          "-n",
          "1",
          "--format=%gd%x09%gs",
        ])).trim();
        const separatorIndex = stashLine.indexOf("\t");
        const stashRef =
          separatorIndex >= 0 ? stashLine.slice(0, separatorIndex).trim() : stashLine.trim();
        const message =
          separatorIndex >= 0 ? stashLine.slice(separatorIndex + 1).trim() : stashLine.trim();
        if (stashRef.length === 0 || message.length === 0) {
          return yield* createGitCommandError(
            "GitCore.stashInfo",
            input.cwd,
            ["stash", "list", "-n", "1", "--format=%gd%x09%gs"],
            "No stash entry is available.",
          );
        }

        const branchOutput = yield* runGitStdout("GitCore.stashInfo.branch", input.cwd, [
          "branch",
          "--show-current",
        ]).pipe(Effect.catch(() => Effect.succeed("")));
        const filesOutput = yield* runGitStdout("GitCore.stashInfo.files", input.cwd, [
          "stash",
          "show",
          "--include-untracked",
          "--name-only",
          stashRef,
        ]).pipe(Effect.catch(() => Effect.succeed("")));

        return {
          cwd: input.cwd,
          branch: branchOutput.trim() || null,
          stashRef,
          message,
          files: parseNonEmptyLineList(filesOutput),
        };
      });

    const removeIndexLock: GitCoreShape["removeIndexLock"] = (input) =>
      Effect.gen(function* () {
        const lockPathOutput = yield* runGitStdout(
          "GitCore.removeIndexLock.resolvePath",
          input.cwd,
          ["rev-parse", "--git-path", "index.lock"],
        );
        const rawLockPath = lockPathOutput.trim();
        if (rawLockPath.length === 0 || nodePath.basename(rawLockPath) !== "index.lock") {
          return yield* createGitCommandError(
            "GitCore.removeIndexLock",
            input.cwd,
            ["rev-parse", "--git-path", "index.lock"],
            "Git did not return a valid index lock path.",
          );
        }

        const lockPath = nodePath.isAbsolute(rawLockPath)
          ? rawLockPath
          : nodePath.resolve(input.cwd, rawLockPath);
        yield* fileSystem
          .remove(lockPath)
          .pipe(
            Effect.mapError((cause) =>
              createGitCommandError(
                "GitCore.removeIndexLock",
                input.cwd,
                ["rm", lockPath],
                cause.message,
                cause,
              ),
            ),
          );
      });

    const initRepo: GitCoreShape["initRepo"] = (input) =>
      executeGit("GitCore.initRepo", input.cwd, ["init"], {
        timeoutMs: 10_000,
        fallbackErrorMessage: "git init failed",
      }).pipe(Effect.asVoid);

    const listLocalBranchNames: GitCoreShape["listLocalBranchNames"] = (cwd) =>
      runGitStdout("GitCore.listLocalBranchNames", cwd, [
        "branch",
        "--list",
        "--format=%(refname:short)",
      ]).pipe(
        Effect.map((stdout) =>
          stdout
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.length > 0),
        ),
      );

    const stageFiles: GitCoreShape["stageFiles"] = (cwd, paths) =>
      runGit("GitCore.stageFiles", cwd, ["add", "--", ...paths]);

    const unstageFiles: GitCoreShape["unstageFiles"] = (cwd, paths) =>
      Effect.gen(function* () {
        // git reset resolves against HEAD, which does not exist before the first commit; fall back to git rm --cached there.
        const headExists = yield* executeGit(
          "GitCore.unstageFiles.headExists",
          cwd,
          ["rev-parse", "--verify", "HEAD"],
          { allowNonZeroExit: true },
        ).pipe(Effect.map((result) => result.code === 0));

        // Match each path literally so a name like `[id].tsx` is not a glob.
        const pathspecs = paths.map((path) => `:(literal)${path}`);
        yield* runGit(
          "GitCore.unstageFiles",
          cwd,
          headExists
            ? ["reset", "-q", "HEAD", "--", ...pathspecs]
            : ["rm", "--cached", "-q", "--", ...pathspecs],
        );
      });

    return {
      withMutation,
      execute,
      status,
      statusDetails,
      readBranchContext,
      readActionStatus,
      readWorkingTreePatch,
      readUnstagedPatch,
      readStagedPatch,
      readBranchPatch,
      blameLine,
      readFileAtRev,
      readRefPatch,
      readDiffStats,
      prepareCommitContext,
      commit,
      pushCurrentBranch,
      pullCurrentBranch,
      readRangeContext,
      readConfigValue,
      listBranches,
      listRecentCommits,
      createWorktree,
      recordWorktreeOwnership,
      verifyWorktreeOwnership,
      snapshotWorktree,
      createDetachedWorktree,
      seedWorktreeDependencies,
      refreshWorktreeBase,
      fetchPullRequestBranch,
      fetchPullRequestCommit,
      ensureRemote,
      fetchRemoteBranch,
      setBranchUpstream,
      removeWorktree,
      deleteBranch,
      deleteBranchIfUnchanged,
      renameBranch,
      createBranch,
      publishBranch,
      checkoutBranch,
      stashAndCheckout,
      stashDrop,
      stashInfo,
      removeIndexLock,
      initRepo,
      listLocalBranchNames,
      stageFiles,
      unstageFiles,
    } satisfies GitCoreShape;
  });

export const GitCoreLive = Layer.effect(GitCore, makeGitCore());
