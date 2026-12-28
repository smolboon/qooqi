import {
  MateCard,
  CommandId,
  ProjectId,
  ThreadId,
  type Mate,
  type MateCardOutcome,
  type MateCardPullRequest,
  type MateSettings,
  type HubWorkRecord,
  type OrchestrationProjectShell,
  type OrchestrationThreadPullRequest,
  type OrchestrationThreadShell,
  type ProjectAgentConfig,
} from "@qooqi/contracts";
import { Cause, Effect, Option, Semaphore } from "effect";
import { TextGeneration } from "../git/Services/TextGeneration.ts";
import { GitCore } from "../git/Services/GitCore.ts";
import { GitHubCli } from "../git/Services/GitHubCli.ts";
import { GitManager } from "../git/Services/GitManager.ts";
import { pullRequestFromGitActionResult } from "../git/gitActionPullRequest.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import {
  type MateDelegationRecord,
  type MateProfileRecord,
} from "../persistence/Services/MateRepository.ts";
import { HubWorkRepository } from "../persistence/Services/HubWorkRepository.ts";
import { ProjectionTurnRepository } from "../persistence/Services/ProjectionTurns.ts";
import { PullRequestService } from "../pullRequests/Services/PullRequestService.ts";
import { clip, renderOwnTaskReport } from "./matePrompts.ts";
import { OWN_TASK_RECAP_MAX_AGE_MS } from "./ownTaskRecap.ts";
import {
  decideDirectMerge,
  mergeCardDue,
  mergeCardFor,
  mergeCardId,
  pullRequestTextFor,
  SHIP_CARD_WAITING_NOTE,
  shipCandidate,
  shipCardFor,
  shipCardId,
  shipReadiness,
  withinShipWindow,
} from "./taskPullRequest.ts";
import { MateServiceError, type MateServiceShape } from "./Services/MateService.ts";
import { isServerMatesEnabled } from "./matesGate.ts";
import { makeMateMemory } from "./Layers/mateMemory.ts";
import type { makeMateMergeAndApply } from "./Layers/mateMergeAndApply.ts";

import { isoNow, fail, toServiceError, repositoryFromPrUrl } from "./mateServiceHelpers.ts";
import type { createMateOwnRecaps } from "./mateServiceOwnRecaps.ts";

type MateOwnRecapsApi = Effect.Success<ReturnType<typeof createMateOwnRecaps>>;

export const createMateShipping = (deps: {
  readonly listProfilesCached: () => Effect.Effect<readonly MateProfileRecord[]>;
  readonly hasMatesAccess: Effect.Effect<boolean>;
  readonly requireEnabled: Effect.Effect<void, MateServiceError>;
  readonly configOption: (projectId: ProjectId) => Effect.Effect<Option.Option<ProjectAgentConfig>>;
  readonly requireTaskShell: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationThreadShell, MateServiceError>;
  readonly requireProjectShell: (
    projectId: ProjectId,
  ) => Effect.Effect<OrchestrationProjectShell, MateServiceError>;
  readonly listItems: (projectId: ProjectId) => Effect.Effect<readonly HubWorkRecord[]>;
  readonly mateMemory: ReturnType<typeof makeMateMemory>;
  readonly assembleMate: (
    profile: MateProfileRecord,
    sharedActiveDelegations?: readonly MateDelegationRecord[],
  ) => Effect.Effect<Mate | null>;
  readonly requireMate: (projectId: ProjectId) => Effect.Effect<Mate, MateServiceError>;
  readonly getSettings: () => Effect.Effect<MateSettings, MateServiceError>;
  readonly dispatchTurn: (input: {
    readonly threadId: ThreadId;
    readonly commandId: string;
    readonly messageId: string;
    readonly text: string;
  }) => Effect.Effect<void, MateServiceError>;
  readonly postCard: (input: {
    readonly threadId: ThreadId;
    readonly card: MateCard;
    readonly summary: string;
  }) => Effect.Effect<void, MateServiceError>;
  readonly workerShell: MateOwnRecapsApi["workerShell"];
  readonly taskOutcome: MateOwnRecapsApi["taskOutcome"];
  readonly shipNotes: MateOwnRecapsApi["shipNotes"];
  readonly ownTaskRecaps: MateOwnRecapsApi["ownTaskRecaps"];
  readonly declinedTurns: MateOwnRecapsApi["declinedTurns"];
  readonly reportUnansweredDenial: MateOwnRecapsApi["reportUnansweredDenial"];
  readonly writeOwnTaskFallback: MateOwnRecapsApi["writeOwnTaskFallback"];
  readonly findCard: (
    threadId: ThreadId,
    cardId: string,
  ) => Effect.Effect<{ readonly card: MateCard; readonly resolved: boolean }, MateServiceError>;
  readonly nextCardId: (
    threadId: ThreadId,
    baseId: string,
    freshAfter?: "answered" | "dismissed",
    requestedAt?: string,
  ) => Effect.Effect<string>;
  readonly mergeWithProof: ReturnType<typeof makeMateMergeAndApply>["mergeWithProof"];
}) =>
  Effect.gen(function* () {
    const {
      listProfilesCached,
      hasMatesAccess,
      requireEnabled,
      configOption,
      requireTaskShell,
      requireProjectShell,
      listItems,
      mateMemory,
      assembleMate,
      requireMate,
      getSettings,
      dispatchTurn,
      postCard,
      workerShell,
      taskOutcome,
      shipNotes,
      ownTaskRecaps,
      declinedTurns,
      reportUnansweredDenial,
      writeOwnTaskFallback,
      findCard,
      nextCardId,
      mergeWithProof,
    } = deps;
    const hubWorkRepository = yield* HubWorkRepository;
    const projectionTurns = yield* ProjectionTurnRepository;
    const orchestrationEngine = yield* OrchestrationEngineService;
    const git = yield* GitCore;
    const pullRequests = yield* Effect.serviceOption(PullRequestService);
    const gitManager = yield* Effect.serviceOption(GitManager);
    const githubCli = yield* Effect.serviceOption(GitHubCli);
    const textGeneration = yield* Effect.serviceOption(TextGeneration);

    const shipTried = new Set<string>();
    const mergeCardsPosted = new Set<string>();

    const shipGitReadiness = (
      mate: Mate,
      shell: OrchestrationThreadShell,
    ): Effect.Effect<
      { readonly ready: true } | { readonly ready: false; readonly reason: string }
    > =>
      Effect.gen(function* () {
        if (Option.isNone(gitManager))
          return { ready: false, reason: "Git is unavailable" } as const;
        if (!shell.worktreePath || !shell.branch) {
          return { ready: false, reason: "the task has no worktree branch" } as const;
        }
        const cwd = shell.worktreePath;
        const details = yield* git.statusDetails(cwd);
        const hasRemote =
          details.hasOriginRemote ||
          (yield* git
            .execute({
              operation: "mates.ship.remotes",
              cwd,
              args: ["remote"],
              allowNonZeroExit: true,
              timeoutMs: 10_000,
            })
            .pipe(
              Effect.map((result) => result.code === 0 && result.stdout.trim().length > 0),
              Effect.orElseSucceed(() => false),
            ));
        const githubReady =
          Option.isSome(githubCli) &&
          (yield* githubCli.value.getViewerLogin({ cwd }).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          ));
        const readiness = shipReadiness({
          isRepo: details.isRepo,
          branch: details.branch,
          threadBranch: shell.branch,
          isDefaultBranch: details.isDefaultBranch,
          upstreamRef: details.upstreamRef,
          hasRemote,
          hasWorkingTreeChanges: details.hasWorkingTreeChanges,
          aheadCount: details.aheadCount,
          githubReady,
        });
        if (!readiness.ready) {
          if (readiness.notable) shipNotes.set(shell.id, readiness.reason);
          yield* Effect.logInfo("mates.ship.skipped", {
            mateId: mate.id,
            threadId: shell.id,
            reason: readiness.reason,
          });
          return { ready: false, reason: readiness.reason } as const;
        }
        return { ready: true } as const;
      }).pipe(
        Effect.catch((error: unknown) => {
          const message =
            error && typeof error === "object" && "message" in error ? String(error.message) : "";
          const reason = `reading the worktree failed${message ? `: ${message}` : ""}`;
          shipNotes.set(shell.id, reason);
          return Effect.logWarning("mates.ship.read_failed", {
            mateId: mate.id,
            threadId: shell.id,
            error: String(error),
          }).pipe(Effect.as({ ready: false, reason } as const));
        }),
      );

    const shipGitReady = (mate: Mate, shell: OrchestrationThreadShell) =>
      shipGitReadiness(mate, shell).pipe(Effect.map((readiness) => readiness.ready));

    const shipTask = (mate: Mate, item: HubWorkRecord, shell: OrchestrationThreadShell) =>
      Effect.gen(function* () {
        if (Option.isNone(gitManager) || !shell.worktreePath || !shell.branch) return null;
        if (!(yield* shipGitReady(mate, shell))) return null;
        const cwd = shell.worktreePath;
        const text = pullRequestTextFor({
          taskTitle: item.title,
          result: yield* taskOutcome(item),
          mateName: mate.name,
        });
        const result = yield* gitManager.value.runStackedAction({
          actionId: `mates-ship:${shell.id}`,
          cwd,
          action: "create_pr",
          threadId: shell.id,
          prTitle: text.title,
          prBody: text.body,
        });
        const pr = pullRequestFromGitActionResult(result);
        if (!pr) {
          shipNotes.set(shell.id, "GitHub opened no pull request");
          return null;
        }
        yield* orchestrationEngine.dispatch({
          type: "thread.pull-request.link",
          commandId: CommandId.makeUnsafe(`mates:ship:${shell.id}:${pr.number}:link`),
          threadId: shell.id,
          pullRequest: pr,
          source: "created",
        });
        shipNotes.delete(shell.id);
        yield* Effect.logInfo("mates.ship.opened", {
          mateId: mate.id,
          threadId: shell.id,
          number: pr.number,
        });
        return pr;
      }).pipe(
        Effect.catch((error: unknown) => {
          const message =
            error && typeof error === "object" && "message" in error ? String(error.message) : "";
          shipNotes.set(
            shell.id,
            `pushing or opening the pull request failed${message ? `: ${message}` : ""}`,
          );
          return Effect.logWarning("mates.ship.failed", {
            mateId: mate.id,
            threadId: shell.id,
            error: String(error),
          }).pipe(Effect.as(null));
        }),
      );

    const taskShipCandidate = (
      item: HubWorkRecord,
      shell: OrchestrationThreadShell,
      origin: "automatic" | "requested",
    ) =>
      shipCandidate({
        state: item.state,
        updatedAt: item.updatedAt,
        nowMs: Date.now(),
        requested: origin === "requested",
        worktreePath: shell.worktreePath,
        branch: shell.branch,
        hasPullRequest: shell.lastKnownPr != null,
        turnRunning:
          (shell.session?.activeTurnId ?? null) !== null || shell.latestTurn?.state === "running",
        lastTurnCompleted: shell.latestTurn?.state === "completed",
      });

    const shipCardLock = yield* Semaphore.make(1);
    const postShipCard = (
      mate: Mate,
      item: HubWorkRecord,
      shell: OrchestrationThreadShell,
      request?: {
        readonly createdAt: string;
        readonly assertActive: () => Effect.Effect<void, unknown>;
      },
    ) =>
      Effect.gen(function* () {
        const branch = shell.branch;
        if (!branch) return yield* Effect.fail(fail("The task has no branch.", "conflict"));
        const baseId = shipCardId(shell.id);
        const cardId = request
          ? yield* nextCardId(mate.threadId, baseId, "dismissed", request.createdAt)
          : baseId;
        const existing = yield* findCard(mate.threadId, cardId).pipe(
          Effect.catch((error) =>
            error.code === "not-found" ? Effect.succeed(null) : Effect.fail(error),
          ),
        );
        const project = existing
          ? null
          : yield* requireProjectShell(shell.projectId).pipe(Effect.orElseSucceed(() => null));
        // Finish the lookups before rechecking a request from a turn that may have stopped.
        if (request) {
          yield* request
            .assertActive()
            .pipe(Effect.mapError(toServiceError("The turn ended.", "forbidden")));
        }
        if (existing) {
          if (existing.resolved) {
            return yield* Effect.fail(
              fail("The user already answered this PR request.", "conflict"),
            );
          }
          if (existing.card.task?.branch !== branch || existing.card.task.id !== item.id) {
            return yield* Effect.fail(
              fail("The pending PR request is for different work.", "conflict"),
            );
          }
        } else {
          const card = shipCardFor({
            taskId: item.id,
            taskThreadId: shell.id,
            mateId: mate.id,
            branch,
            projectName: project?.title ?? null,
            taskTitle: item.title,
            createdAt: isoNow(),
          });
          yield* postCard({
            threadId: mate.threadId,
            card: { ...card, id: cardId },
            summary: card.title,
          });
        }
        shipNotes.set(shell.id, SHIP_CARD_WAITING_NOTE);
        return { status: "awaiting-approval", mateName: mate.name, branch } as const;
      }).pipe(shipCardLock.withPermits(1));

    const requestTaskPr: MateServiceShape["requestTaskPr"] = ({ caller, threadId, assertActive }) =>
      Effect.gen(function* () {
        yield* requireEnabled;
        if (!caller.humanRooted || !caller.turnId || caller.sourceMessages.length === 0) {
          return yield* Effect.fail(fail("A user request is required for a task PR.", "forbidden"));
        }
        const item = yield* hubWorkRepository
          .findByWorker(threadId)
          .pipe(Effect.mapError(toServiceError("Could not load the task.")));
        if (!item) return yield* Effect.fail(fail("Mate task not found.", "not-found"));
        const scope = caller.mate.scope.projects;
        if (scope !== "all" && !scope.includes(item.targetProjectId)) {
          return yield* Effect.fail(fail("The task is outside your project scope.", "forbidden"));
        }
        if (item.projectId !== caller.mate.id && !(yield* getSettings()).controlWithoutAsking) {
          return yield* Effect.fail(fail("Ask in the task owner's chat.", "forbidden"));
        }
        const owner = yield* requireMate(item.projectId);
        if (owner.status === "paused")
          return yield* Effect.fail(fail("The mate is paused.", "conflict"));
        const shell = yield* requireTaskShell(threadId);
        if (shell.projectId !== item.targetProjectId || item.sourceThreadId !== owner.threadId) {
          return yield* Effect.fail(
            fail("The task no longer matches its project or mate.", "conflict"),
          );
        }
        if (shell.lastKnownPr) {
          return {
            status: "linked",
            url: shell.lastKnownPr.url,
            state: shell.lastKnownPr.state,
          } as const;
        }
        const candidate = taskShipCandidate(item, shell, "requested");
        if (!candidate.ship) return yield* Effect.fail(fail(candidate.reason, "conflict"));
        const readiness = yield* shipGitReadiness(owner, shell);
        if (!readiness.ready) return yield* Effect.fail(fail(readiness.reason, "conflict"));
        return yield* postShipCard(owner, item, shell, {
          createdAt: caller.sourceMessages[0]!.createdAt,
          assertActive,
        });
      });

    const postMergeCard = (
      mate: Mate,
      taskThreadId: ThreadId,
      projectId: ProjectId,
      pr: OrchestrationThreadPullRequest,
    ) =>
      Effect.gen(function* () {
        if (pr.state !== "open" || pr.isDraft === true) return;
        const cardId = mergeCardId(taskThreadId, pr.number);
        if (mergeCardsPosted.has(cardId) || Option.isNone(pullRequests)) return;
        const posted = yield* findCard(mate.threadId, cardId).pipe(
          Effect.as(true),
          Effect.catch((error) =>
            error.code === "not-found" ? Effect.succeed(false) : Effect.fail(error),
          ),
        );
        if (posted) {
          mergeCardsPosted.add(cardId);
          return;
        }
        const repository = repositoryFromPrUrl(pr.url);
        if (!repository) return;
        const detail = yield* pullRequests.value.detail({
          projectId,
          repository,
          number: pr.number,
          forceRefresh: true,
        });
        if (detail.state !== "open" || detail.isDraft) return;
        const card = mergeCardFor({
          taskThreadId,
          mateId: mate.id,
          pr,
          headSha: detail.commits.at(-1)?.oid ?? null,
          createdAt: isoNow(),
        });
        yield* postCard({ threadId: mate.threadId, card, summary: card.title });
        mergeCardsPosted.add(cardId);
      }).pipe(
        Effect.catch((error: unknown) =>
          Effect.logWarning("mates.merge_card.failed", {
            mateId: mate.id,
            threadId: taskThreadId,
            error: String(error),
          }),
        ),
      );

    const hasActiveProfiles: MateServiceShape["hasActiveProfiles"] = () =>
      Effect.gen(function* () {
        if (!isServerMatesEnabled()) return false;
        const profiles = yield* listProfilesCached();
        if (profiles.length === 0) return false;
        return yield* hasMatesAccess;
      });

    const shipFinishedTasks: MateServiceShape["shipFinishedTasks"] = () =>
      Effect.gen(function* () {
        if (!isServerMatesEnabled()) return;
        const profiles = yield* listProfilesCached();
        if (profiles.length === 0 || !(yield* hasMatesAccess)) return;
        const nowMs = Date.now();
        for (const profile of profiles) {
          const items = yield* listItems(profile.projectId).pipe(Effect.orElseSucceed(() => []));
          const candidates = items.filter((item) =>
            withinShipWindow({ state: item.state, updatedAt: item.updatedAt, nowMs }),
          );
          if (candidates.length === 0) continue;
          const mate = yield* assembleMate(profile).pipe(Effect.orElseSucceed(() => null));
          if (!mate || mate.status === "paused") continue;
          for (const item of candidates) {
            const shell = yield* workerShell(item);
            if (!shell) continue;
            const pr = shell.lastKnownPr ?? null;
            const candidate = taskShipCandidate(item, shell, "automatic");
            if (candidate.ship && !shipTried.has(shell.id)) {
              shipTried.add(shell.id);
              if (yield* shipGitReady(mate, shell)) {
                yield* postShipCard(mate, item, shell).pipe(
                  Effect.catch((error) =>
                    Effect.logWarning("mates.ship_card.failed", {
                      mateId: mate.id,
                      threadId: shell.id,
                      error: String(error),
                    }),
                  ),
                );
              }
            }
            if (
              mergeCardDue({ state: item.state, updatedAt: item.updatedAt, nowMs, pr }) &&
              pr !== null
            ) {
              yield* postMergeCard(mate, shell.id, shell.projectId, pr);
            }
          }
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Mates shipping finished tasks failed", { cause: Cause.pretty(cause) }),
        ),
      );

    const mergeFromCard = (pr: MateCardPullRequest) =>
      Effect.gen(function* () {
        const refused = (message: string): MateCardOutcome => ({
          kind: "refused",
          message: clip(message, 400),
        });
        const settings = yield* getSettings();
        if (settings.mergeProofEnabled) {
          if (!pr.headSha)
            return refused("Qooqi did not see the pull request's head. Look at the proof first.");
          const repositorySlug = repositoryFromPrUrl(pr.url);
          if (!repositorySlug) return refused("This is not a GitHub pull request.");
          const result = yield* mergeWithProof(
            { threadId: pr.threadId, headSha: pr.headSha },
            { repository: repositorySlug, number: pr.number, baseBranch: pr.baseBranch },
          );
          return result.outcome === "refused"
            ? refused(result.message ?? "The proof is not green.")
            : ({ kind: result.outcome } satisfies MateCardOutcome);
        }
        if (Option.isNone(pullRequests)) {
          return yield* Effect.fail(fail("Pull requests are unavailable.", "unavailable"));
        }
        const repositorySlug = repositoryFromPrUrl(pr.url);
        if (!repositorySlug) return refused("This is not a GitHub pull request.");
        const shell = yield* requireTaskShell(pr.threadId);
        const prInput = {
          projectId: shell.projectId,
          repository: repositorySlug,
          number: pr.number,
        };
        const detail = yield* pullRequests.value
          .detail({ ...prInput, forceRefresh: true })
          .pipe(Effect.mapError(toServiceError("Could not read the pull request.", "unavailable")));
        const decision = decideDirectMerge({
          cardHeadSha: pr.headSha ?? null,
          cardBaseBranch: pr.baseBranch,
          detail,
        });
        if (!decision.merge) return refused(decision.reason);
        const result = yield* pullRequests.value
          .action({ ...prInput, action: "merge", mergeMethod: decision.method })
          .pipe(Effect.mapError(toServiceError("GitHub refused the merge.", "conflict")));
        return {
          kind: result.mergeOutcome === "enqueued" ? "enqueued" : "merged",
        } satisfies MateCardOutcome;
      });

    const captureMemory: MateServiceShape["captureMemory"] = () =>
      Effect.gen(function* () {
        if (!isServerMatesEnabled() || Option.isNone(textGeneration)) return;
        const profiles = yield* listProfilesCached();
        if (profiles.length === 0 || !(yield* hasMatesAccess)) return;
        for (const profile of profiles) {
          const config = yield* configOption(profile.projectId).pipe(
            Effect.orElseSucceed(() => Option.none()),
          );
          if (
            Option.isNone(config) ||
            config.value.pausedAt ||
            config.value.archivedAt ||
            !config.value.captureEnabled ||
            config.value.autoMemoryEnabled !== true
          ) {
            continue;
          }
          yield* mateMemory.captureFor(
            {
              id: profile.projectId,
              threadId: config.value.coordinatorThreadId,
              status: "idle",
            },
            Date.now(),
          );
        }
      }).pipe(Effect.catch(() => Effect.void));

    const evaluateOwnTasks: MateServiceShape["evaluateOwnTasks"] = () =>
      Effect.gen(function* () {
        if (!isServerMatesEnabled()) return;
        const profiles = yield* listProfilesCached();
        if (profiles.length === 0 || !(yield* hasMatesAccess)) return;
        const nowMs = Date.now();
        for (const profile of profiles) {
          const config = yield* configOption(profile.projectId).pipe(
            Effect.orElseSucceed(() => Option.none()),
          );
          if (Option.isNone(config) || config.value.pausedAt || config.value.archivedAt) continue;
          const hasDeclinedTurn = declinedTurns.has(config.value.coordinatorThreadId);
          const items = yield* listItems(profile.projectId).pipe(Effect.orElseSucceed(() => []));
          const hasRecentOwnItem = items.some(
            (item) =>
              item.sourceThreadId === config.value.coordinatorThreadId &&
              (item.state === "idle" || item.state === "completed" || item.state === "failed") &&
              nowMs - (Date.parse(item.updatedAt) || 0) <= OWN_TASK_RECAP_MAX_AGE_MS,
          );
          if (!hasDeclinedTurn && !hasRecentOwnItem) continue;
          const mate = yield* assembleMate(profile).pipe(Effect.orElseSucceed(() => null));
          if (!mate || mate.status === "paused") continue;
          yield* reportUnansweredDenial(mate);
          const entries = yield* ownTaskRecaps(mate, nowMs, { actionableOnly: true });
          const due = entries.find((entry) => entry.group.due);
          const silent = entries.find((entry) => entry.group.fallbackDue);
          if (!due && silent) {
            yield* writeOwnTaskFallback(mate, silent);
            continue;
          }
          if (!due) continue;
          const pending = yield* projectionTurns
            .getPendingTurnStartByThreadId({ threadId: mate.threadId })
            .pipe(Effect.orElseSucceed(() => Option.none()));
          if (Option.isSome(pending)) continue;
          const messageId = due.group.nextMessageId;
          yield* dispatchTurn({
            threadId: mate.threadId,
            commandId: `${messageId}:start`,
            messageId,
            text: renderOwnTaskReport([due.note]),
          }).pipe(
            Effect.tap(() =>
              Effect.logInfo("mates.own_task_recap.started", {
                mateId: mate.id,
                attempt: due.group.attempt,
              }),
            ),
            Effect.catch((error) =>
              Effect.logWarning("mates.own_task_recap.failed", {
                mateId: mate.id,
                error: error.message,
              }),
            ),
          );
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Mates own-task recap failed", { cause: Cause.pretty(cause) }),
        ),
      );

    return {
      shipGitReadiness,
      shipTask,
      taskShipCandidate,
      requestTaskPr,
      postMergeCard,
      hasActiveProfiles,
      shipFinishedTasks,
      mergeFromCard,
      captureMemory,
      evaluateOwnTasks,
    };
  });
