import { makeGitActionRunner } from "./git/gitActionRunner";
import {
  createDetachedWorktreeForSetup,
  makeDetachedWorktreeSetupStream,
} from "./git/worktreeSetupStream";
import {
  pullRequestFromGitActionResult,
  refreshReopenedThreadPullRequest,
} from "./git/gitActionPullRequest";

import {
  CommandId,
  ThreadId,
  WS_METHODS,
  WsFeatureRpcGroup,
  WsRpcError,
  PullRequestsUnavailableError,
  type GitRemoveWorktreeInput,
  type GitRunStackedActionResult,
  type OrchestrationCommand,
  type OrchestrationThreadPullRequest,
} from "@qooqi/contracts";
import { WsRequestAdmissionMiddleware } from "./wsRequestAdmission";
import { Cause, Effect, Option, Stream } from "effect";
import { ServerConfig } from "./config";
import { GitCore } from "./git/Services/GitCore";
import { GitHubCli } from "./git/Services/GitHubCli";
import { GitManager } from "./git/Services/GitManager";
import { GitHubCliError } from "./git/Errors";
import { GitStatusBroadcaster } from "./git/Services/GitStatusBroadcaster";
import {
  beginGitHandoff,
  completeGitHandoff,
  discardPendingGitHandoff,
  gitHandoffMetadataCommand,
  recordGitHandoffResult,
} from "./gitHandoffOperations";
import {
  archivedWorktreeHasNoOtherOwners,
  discardEmptyManagedWorktreeParent,
  discardManagedWorktreeResidue,
  isManagedWorktreePathCanonical,
  managedWorktreeSnapshotsDir,
} from "./managedWorktrees";
import { makeStorageUsage } from "./storageUsage";
import { OrchestrationEngineService } from "./orchestration/Services/OrchestrationEngine";
import { ProjectionSnapshotQuery } from "./orchestration/Services/ProjectionSnapshotQuery";
import { ServerSettingsService } from "./serverSettings";
import { TerminalManager } from "./terminal/Services/Manager";
import { isLinkedWorktreeOf } from "./workspace/localPreviewWorktrees";
import { makeWorktreeSetupRuns } from "./worktreeSetup";
import { PullRequestService } from "./pullRequests/Services/PullRequestService";
import { PullRequestAutoFixService } from "./pullRequestAutoFix/Services/PullRequestAutoFixService";
import {
  GitHubInboxRateLimitedError,
  GitHubInboxService,
} from "./githubInbox/Services/GitHubInboxService";
import { resolveGitHubRepository } from "./pullRequests/repositoryResolution";

import {
  toWsRpcError,
  resolveTextGenerationRouting,
  MANUAL_WORKTREE_REMOVAL_TIMEOUT_MS,
} from "./wsRpcHelpers.ts";

const AdmittedWsFeatureRpcSubgroup = WsFeatureRpcGroup.middleware(WsRequestAdmissionMiddleware);
type AdmittedWsFeatureRpcHandlers = Parameters<typeof AdmittedWsFeatureRpcSubgroup.of>[0];

export const makeWsGitRpcHandlers = (deps: {
  readonly worktreeSetupRuns: ReturnType<typeof makeWorktreeSetupRuns>;
  readonly dispatchOrchestrationCommand: (
    command: OrchestrationCommand,
  ) => Effect.Effect<unknown, unknown>;
  readonly storageUsage: Effect.Success<ReturnType<typeof makeStorageUsage>>;
}) =>
  Effect.gen(function* () {
    const { worktreeSetupRuns, dispatchOrchestrationCommand, storageUsage } = deps;
    const config = yield* ServerConfig;
    const git = yield* GitCore;
    const github = yield* GitHubCli;
    const gitManager = yield* GitManager;
    const gitStatusBroadcaster = yield* GitStatusBroadcaster;
    const orchestrationEngine = yield* OrchestrationEngineService;
    const pullRequests = yield* PullRequestService;
    const pullRequestAutoFix = yield* PullRequestAutoFixService;
    const githubInbox = yield* GitHubInboxService;
    const projectionReadModelQuery = yield* ProjectionSnapshotQuery;
    const serverSettings = yield* ServerSettingsService;
    const terminalManager = yield* TerminalManager;
    const rpcEffect = <A, E, R>(effect: Effect.Effect<A, E, R>, fallbackMessage: string) =>
      effect.pipe(Effect.mapError((cause) => toWsRpcError(cause, fallbackMessage)));
    const isGlobalGitHubCliError = (error: unknown): error is GitHubCliError =>
      error instanceof GitHubCliError &&
      (error.reason === "not-installed" || error.reason === "not-authenticated");

    const toPullRequestsRpcError = (cause: unknown, fallbackMessage: string) => {
      if (isGlobalGitHubCliError(cause)) {
        return new PullRequestsUnavailableError({
          reason: cause.reason === "not-installed" ? "gh-not-installed" : "gh-not-authenticated",
          message: cause.detail,
        });
      }
      if (cause instanceof GitHubInboxRateLimitedError) {
        return new PullRequestsUnavailableError({
          reason: "rate-limited",
          message: cause.message,
          retryAt: cause.retryAt,
        });
      }
      if (cause instanceof GitHubCliError && cause.reason === "rate-limited") {
        return new PullRequestsUnavailableError({
          reason: "rate-limited",
          message: cause.detail,
        });
      }
      return toWsRpcError(cause, fallbackMessage);
    };

    const pullRequestsEffect = <A, E, R>(effect: Effect.Effect<A, E, R>, fallbackMessage: string) =>
      effect.pipe(Effect.mapError((cause) => toPullRequestsRpcError(cause, fallbackMessage)));
    const refreshGitStatusAfter = <A, E, R>(cwd: string, effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.tap(() =>
          gitStatusBroadcaster.refreshStatus(cwd).pipe(Effect.catchCause(() => Effect.void)),
        ),
      );

    const refreshGitStatusInBackground = (cwd: string) =>
      gitStatusBroadcaster.refreshStatus(cwd).pipe(
        Effect.catchCause(() => Effect.void),
        Effect.forkDetach,
        Effect.asVoid,
      );

    const linkGitActionPullRequestInBackground = (
      threadId: ThreadId,
      cwd: string,
      result: GitRunStackedActionResult,
    ) => {
      const dispatchLink = (
        pullRequest: OrchestrationThreadPullRequest,
        source: "created" | "user",
      ) =>
        orchestrationEngine.dispatch({
          type: "thread.pull-request.link",
          commandId: CommandId.makeUnsafe(`server:git-action-pr:${crypto.randomUUID()}`),
          threadId,
          pullRequest,
          source,
        });
      return Effect.gen(function* () {
        const created = pullRequestFromGitActionResult(result);
        if (created) yield* dispatchLink(created, "created");
        const status = yield* gitStatusBroadcaster.refreshStatus(cwd);
        if (!created && result.push.status === "pushed" && status.pr?.state === "open") {
          yield* dispatchLink(status.pr, "user");
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("git action pull request link failed", {
            threadId,
            cause: Cause.pretty(cause),
          }),
        ),
        Effect.forkDetach,
        Effect.asVoid,
      );
    };

    const validateArchiveWorktreeRemoval = (input: GitRemoveWorktreeInput) =>
      Effect.gen(function* () {
        if (!input.archiveCleanup) return;
        const { threadId, archiveSequence } = input.archiveCleanup;
        const events = yield* Stream.runCollect(
          orchestrationEngine.readThreadEventsThrough(
            threadId,
            Math.max(0, archiveSequence - 1),
            archiveSequence,
            ["thread.archived"],
          ),
        );
        const archiveEvent = [...events].find((event) => event.sequence === archiveSequence);
        const shell = Option.getOrUndefined(
          yield* projectionReadModelQuery.getThreadShellById(threadId),
        );
        if (
          archiveEvent?.type !== "thread.archived" ||
          !archiveEvent.payload.archivedAt ||
          !shell ||
          shell.archivedAt !== archiveEvent.payload.archivedAt ||
          (shell.session !== null && shell.session.status !== "stopped")
        ) {
          return yield* Effect.fail(
            new WsRpcError({ message: "Archive cleanup is no longer safe for this task." }),
          );
        }
        if (
          !(yield* isManagedWorktreePathCanonical({
            worktreesDir: config.worktreesDir,
            worktreePath: input.path,
          }))
        ) {
          return yield* Effect.fail(
            new WsRpcError({ message: "Archive cleanup only removes managed worktrees." }),
          );
        }
        // A detached HEAD may hold commits with no branch reference; auto-cleanup would silently make them unreachable.
        const branchContext = yield* git.readBranchContext(input.path);
        if (!branchContext.isRepo || branchContext.branch === null) {
          return yield* Effect.fail(
            new WsRpcError({ message: "Archive cleanup kept a worktree without a branch." }),
          );
        }
        const owners = yield* projectionReadModelQuery.listManagedWorktreeThreads();
        if (
          !(yield* archivedWorktreeHasNoOtherOwners({
            worktreePath: input.path,
            threadId,
            threads: owners,
          }))
        ) {
          return yield* Effect.fail(
            new WsRpcError({ message: "Another task still refers to this worktree." }),
          );
        }
        // Archive's terminal reactor is asynchronous; close only sessions opened before this archive event to preserve a newer restored one.
        yield* terminalManager.closeSessionsOpenedAtOrBefore({
          threadId,
          openedAtOrBefore: archiveEvent.payload.archivedAt,
        });
        const afterTerminalCleanup = Option.getOrUndefined(
          yield* projectionReadModelQuery.getThreadShellById(threadId),
        );
        if (afterTerminalCleanup?.archivedAt !== archiveEvent.payload.archivedAt) {
          return yield* Effect.fail(
            new WsRpcError({ message: "The task was restored during archive cleanup." }),
          );
        }
      });

    const runGitAction = yield* makeGitActionRunner((input, publish) =>
      Effect.gen(function* () {
        const settings = yield* serverSettings.getSettings;
        const routing = resolveTextGenerationRouting(settings, input);
        const result = yield* gitManager.runStackedAction(
          {
            ...input,
            ...(routing.modelSelection
              ? { textGenerationModelSelection: routing.modelSelection }
              : {}),
            ...(routing.providerOptions ? { providerOptions: routing.providerOptions } : {}),
          },
          { actionId: input.actionId, progressReporter: { publish } },
        );
        yield* input.threadId !== undefined
          ? linkGitActionPullRequestInBackground(input.threadId, input.cwd, result)
          : refreshGitStatusInBackground(input.cwd);
      }).pipe(Effect.catchCause((cause) => Effect.fail(toWsRpcError(cause, "Git action failed")))),
    );

    return {
      [WS_METHODS.gitGithubRepository]: (input) =>
        rpcEffect(resolveGitHubRepository(git, input.cwd), "Failed to resolve GitHub repository"),
      [WS_METHODS.gitStatus]: (input) =>
        rpcEffect(gitStatusBroadcaster.getStatus(input), "Failed to read git status"),
      [WS_METHODS.gitReadWorkingTreeDiff]: (input) =>
        rpcEffect(gitManager.readWorkingTreeDiff(input), "Failed to read working tree diff"),
      [WS_METHODS.gitBlameLine]: (input) =>
        rpcEffect(gitManager.blameLine(input), "Failed to read git blame"),
      [WS_METHODS.gitReadFileAtRev]: (input) =>
        rpcEffect(gitManager.readFileAtRev(input), "Failed to read file at revision"),
      [WS_METHODS.gitWorkingTreeDiffStats]: (input) =>
        rpcEffect(
          gitManager.readWorkingTreeDiffStats(input),
          "Failed to read working tree diff stats",
        ),
      [WS_METHODS.gitSummarizeDiff]: (input) =>
        rpcEffect(
          Effect.gen(function* () {
            const settings = yield* serverSettings.getSettings;
            const routing = resolveTextGenerationRouting(settings, input);
            return yield* gitManager.summarizeDiff({
              ...input,
              ...(routing.modelSelection
                ? { textGenerationModelSelection: routing.modelSelection }
                : {}),
              ...(routing.providerOptions ? { providerOptions: routing.providerOptions } : {}),
            });
          }),
          "Failed to summarize diff",
        ),
      [WS_METHODS.gitPull]: (input) =>
        rpcEffect(
          refreshGitStatusAfter(
            input.cwd,
            git.withMutation(input.cwd, git.pullCurrentBranch(input.cwd)),
          ),
          "Failed to pull branch",
        ),
      [WS_METHODS.gitRunStackedAction]: runGitAction,
      [WS_METHODS.gitResolvePullRequest]: (input) =>
        rpcEffect(
          gitManager.resolvePullRequest(input, { background: true }),
          "Failed to resolve pull request",
        ),
      [WS_METHODS.gitPullRequestSnapshot]: (input) =>
        rpcEffect(
          github.withRead(gitManager.pullRequestSnapshot(input)),
          "Failed to load pull request checks and comments",
        ),
      [WS_METHODS.gitPreparePullRequestThread]: (input) =>
        rpcEffect(
          refreshGitStatusAfter(input.cwd, gitManager.preparePullRequestThread(input)),
          "Failed to prepare pull request thread",
        ),
      [WS_METHODS.githubInboxList]: (input) =>
        pullRequestsEffect(
          githubInbox.list(input),
          "Failed to load GitHub pull requests and issues",
        ),
      [WS_METHODS.githubInboxIssueDetail]: (input) =>
        pullRequestsEffect(githubInbox.issueDetail(input), "Failed to load issue"),
      [WS_METHODS.githubInboxIssueComment]: (input) =>
        pullRequestsEffect(githubInbox.issueComment(input), "Could not post the comment"),
      [WS_METHODS.pullRequestsDetail]: (input) =>
        pullRequestsEffect(pullRequests.detail(input), "Failed to load pull request"),
      [WS_METHODS.pullRequestsDiff]: (input) =>
        pullRequestsEffect(pullRequests.diff(input), "Failed to load pull request diff"),
      [WS_METHODS.pullRequestsAction]: (input) =>
        pullRequestsEffect(
          pullRequests.action(input).pipe(
            Effect.tap((result) => {
              const threadId = input.threadId;
              if (input.action !== "reopen" || !threadId) return Effect.void;
              return Effect.gen(function* () {
                const thread = Option.getOrUndefined(
                  yield* projectionReadModelQuery.getThreadShellById(threadId),
                );
                if (!thread || thread.projectId !== result.projectId) return;
                yield* refreshReopenedThreadPullRequest({
                  thread,
                  repository: result.repository,
                  number: result.number,
                  dispatch: orchestrationEngine.dispatch,
                });
              }).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("reopened pull request link refresh failed", {
                    threadId,
                    cause: Cause.pretty(cause),
                  }),
                ),
                Effect.uninterruptible,
              );
            }),
          ),
          "Pull request action failed",
        ),
      [WS_METHODS.pullRequestsComment]: (input) =>
        pullRequestsEffect(pullRequests.comment(input), "Could not post the comment"),
      [WS_METHODS.pullRequestsEditTitle]: (input) =>
        pullRequestsEffect(pullRequests.editTitle(input), "Could not rename the pull request"),
      [WS_METHODS.pullRequestsSetPinned]: (input) =>
        rpcEffect(pullRequests.setPinned(input), "Failed to update pull request pin"),
      [WS_METHODS.pullRequestsGetAutoFix]: (input) =>
        rpcEffect(pullRequestAutoFix.get(input), "Failed to read Auto-fix CI"),
      [WS_METHODS.pullRequestsSetAutoFix]: (input) =>
        rpcEffect(pullRequestAutoFix.set(input), "Failed to update Auto-fix CI"),
      [WS_METHODS.gitListBranches]: (input) =>
        rpcEffect(git.listBranches(input), "Failed to list branches"),
      [WS_METHODS.gitListRecentCommits]: (input) =>
        rpcEffect(git.listRecentCommits(input), "Failed to list recent commits"),
      [WS_METHODS.gitCreateWorktree]: (input) =>
        rpcEffect(
          git
            .withMutation(input.cwd, git.createWorktree(input))
            .pipe(Effect.tap(() => refreshGitStatusInBackground(input.cwd))),
          "Failed to create worktree",
        ),
      [WS_METHODS.gitCreateDetachedWorktree]: (input) =>
        makeDetachedWorktreeSetupStream({
          progressId: input.progressId ?? null,
          create: (onPhase, armRollback) =>
            createDetachedWorktreeForSetup(git, input, onPhase, armRollback),
          refreshStatusInBackground: refreshGitStatusInBackground(input.cwd),
          toError: (cause) => toWsRpcError(cause, "Failed to create detached worktree"),
        }),
      [WS_METHODS.gitRemoveWorktree]: (input) =>
        rpcEffect(
          refreshGitStatusAfter(
            input.cwd,
            git.withMutation(
              input.cwd,
              validateArchiveWorktreeRemoval(input).pipe(
                Effect.andThen(Effect.promise(() => worktreeSetupRuns.stop(input.path))),
                Effect.andThen(
                  git.removeWorktree(
                    input.archiveCleanup
                      ? { ...input, force: false, reclaimTemporaryBranch: false }
                      : { ...input, timeoutMs: MANUAL_WORKTREE_REMOVAL_TIMEOUT_MS },
                  ),
                ),
                Effect.tap(() => Effect.sync(() => storageUsage.forgetWorktree(input.path))),
                Effect.tap(() =>
                  isManagedWorktreePathCanonical({
                    worktreesDir: config.worktreesDir,
                    worktreePath: input.path,
                  }).pipe(
                    Effect.flatMap((managed) =>
                      !managed
                        ? Effect.void
                        : input.archiveCleanup
                          ? discardEmptyManagedWorktreeParent({
                              worktreesDir: config.worktreesDir,
                              worktreePath: input.path,
                            })
                          : discardManagedWorktreeResidue({
                              worktreesDir: config.worktreesDir,
                              snapshotsDir: managedWorktreeSnapshotsDir(config.homeDir),
                              worktreePath: input.path,
                            }),
                    ),
                    Effect.catch(() => Effect.void),
                  ),
                ),
              ),
            ),
          ),
          "Failed to remove worktree",
        ),
      [WS_METHODS.gitRunWorktreeSetup]: (input) =>
        rpcEffect(
          Effect.gen(function* () {
            const project = yield* projectionReadModelQuery.getProjectShellById(input.projectId);
            if (Option.isNone(project)) {
              return yield* new WsRpcError({ message: "Project was not found." });
            }
            const { workspaceRoot, scripts } = project.value;
            const isLinkedWorktree = yield* isLinkedWorktreeOf(
              workspaceRoot,
              input.worktreePath,
            ).pipe(Effect.provideService(GitCore, git));
            if (!isLinkedWorktree) {
              return yield* new WsRpcError({
                message: "Setup actions only run in the project's own worktrees.",
              });
            }
            // No abort signal: the run outlives a caller that disconnects. Removing the worktree stops it.
            return yield* Effect.promise(() =>
              worktreeSetupRuns.run({
                scripts,
                projectRoot: workspaceRoot,
                worktreePath: input.worktreePath,
              }),
            );
          }),
          "Failed to run the worktree setup action",
        ),
      [WS_METHODS.gitCreateBranch]: (input) =>
        rpcEffect(
          refreshGitStatusAfter(input.cwd, git.withMutation(input.cwd, git.createBranch(input))),
          "Failed to create branch",
        ),
      [WS_METHODS.gitCheckout]: (input) =>
        rpcEffect(
          refreshGitStatusAfter(
            input.cwd,
            git.withMutation(input.cwd, Effect.scoped(git.checkoutBranch(input))),
          ),
          "Failed to checkout branch",
        ),
      [WS_METHODS.gitStashAndCheckout]: (input) =>
        rpcEffect(
          refreshGitStatusAfter(
            input.cwd,
            git.withMutation(input.cwd, Effect.scoped(git.stashAndCheckout(input))),
          ),
          "Failed to stash and checkout",
        ),
      [WS_METHODS.gitStashDrop]: (input) =>
        rpcEffect(
          refreshGitStatusAfter(input.cwd, git.withMutation(input.cwd, git.stashDrop(input))),
          "Failed to drop stash",
        ),
      [WS_METHODS.gitStashInfo]: (input) => rpcEffect(git.stashInfo(input), "Failed to read stash"),
      [WS_METHODS.gitRemoveIndexLock]: (input) =>
        rpcEffect(
          git.withMutation(input.cwd, git.removeIndexLock(input)),
          "Failed to remove Git index lock",
        ),
      [WS_METHODS.gitInit]: (input) =>
        rpcEffect(
          refreshGitStatusAfter(input.cwd, git.withMutation(input.cwd, git.initRepo(input))),
          "Failed to initialize repository",
        ),
      [WS_METHODS.gitStageFiles]: (input) =>
        rpcEffect(
          refreshGitStatusAfter(
            input.cwd,
            git.withMutation(input.cwd, git.stageFiles(input.cwd, input.paths)),
          ).pipe(Effect.as({ ok: true })),
          "Failed to stage files",
        ),
      [WS_METHODS.gitUnstageFiles]: (input) =>
        rpcEffect(
          refreshGitStatusAfter(
            input.cwd,
            git.withMutation(input.cwd, git.unstageFiles(input.cwd, input.paths)),
          ).pipe(Effect.as({ ok: true })),
          "Failed to unstage files",
        ),
      [WS_METHODS.gitHandoffThread]: (input) =>
        rpcEffect(
          Effect.gen(function* () {
            const { commandId, threadId, ...gitInput } = input;
            const operation = yield* beginGitHandoff(input);
            if (operation.phase === "pending" || operation.phase === "uncertain") {
              return yield* new WsRpcError({
                message:
                  operation.phase === "pending"
                    ? "This Git handoff is already running."
                    : "This Git handoff was interrupted before its filesystem result became durable; inspect the repository before retrying.",
              });
            }
            if (operation.phase === "completed") return operation.result;

            const result =
              operation.phase === "git_applied"
                ? operation.result
                : yield* refreshGitStatusAfter(
                    input.cwd,
                    gitManager.handoffThread(gitInput).pipe(
                      Effect.catch((error) =>
                        discardPendingGitHandoff(commandId).pipe(
                          Effect.catch(() => Effect.void),
                          Effect.andThen(Effect.fail(error)),
                        ),
                      ),
                    ),
                  ).pipe(Effect.tap((gitResult) => recordGitHandoffResult(commandId, gitResult)));
            yield* dispatchOrchestrationCommand(
              gitHandoffMetadataCommand({ commandId, threadId }, result),
            );
            yield* completeGitHandoff(commandId);
            return result;
          }),
          "Failed to hand off thread",
        ),
    } satisfies Partial<AdmittedWsFeatureRpcHandlers>;
  });
