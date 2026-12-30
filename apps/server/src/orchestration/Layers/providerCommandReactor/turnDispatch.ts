import {
  type ChatAttachment,
  CommandId,
  type ModelSelection,
  type PendingClaudeCacheReview,
  type ProviderKind,
  type ProviderStartOptions,
  type ThreadId,
  type TurnId,
} from "@qooqi/contracts";
import { makeKeyedSingleFlightCache } from "@qooqi/shared/KeyedSingleFlightCache";
import {
  buildPromptThreadTitleFallback,
  isGenericChatThreadTitle,
} from "@qooqi/shared/chatThreads";
import { isTemporaryWorktreeBranch } from "@qooqi/shared/git";
import { providerSupportsNativeTurnSteering } from "@qooqi/shared/providerMetadata";
import { Cache, Cause, Deferred, Duration, Effect, Exit, Option, Stream } from "effect";

import { computerActivationMetadata } from "../../../computer/computerActivation.ts";
import type {
  BranchNameGenerationInput,
  ThreadTitleGenerationInput,
} from "../../../git/Services/TextGeneration.ts";
import { isStandaloneGreeting } from "../../../git/textGenerationShared.ts";
import {
  ProviderAdapterValidationError,
  ProviderValidationError,
} from "../../../provider/Errors.ts";
import { buildGoalContinuationInput } from "../../../provider/goalMode.ts";
import { resolveProviderDispatchAttachments } from "../../../provider/providerAttachmentPaths.ts";
import { STEER_TARGET_TURN_NOT_RUNNING } from "../../Errors.ts";
import type { ProviderIntentEvent } from "../../providerIntentClassification.ts";
import { isExpiredSidechat } from "../../sidechatLifecycle.ts";
import { deriveTurnStartSession } from "../../turnStartSession.ts";
import {
  DEFAULT_RUNTIME_MODE,
  HANDLED_TURN_START_KEY_MAX,
  HANDLED_TURN_START_KEY_TTL,
  type PendingQueuedDispatch,
  attachmentTitleSeed,
  buildGeneratedWorktreeBranchName,
  canContinueGoalPursuit,
  classifyProviderAttemptOutcome,
  editResendTurnStartKey,
  serverCommandId,
  turnStartKeyForEvent,
} from "./classify.ts";
import type { ReactorContext } from "./context.ts";
import type { ControlsAndEdits } from "./controlsAndEdits.ts";
import type { TurnDispatchPrompt } from "./turnDispatchPrompt.ts";

export interface TurnDispatchQueueHandlers {
  readonly drainQueuedTurnsForSession: (threadId: ThreadId) => Effect.Effect<void, unknown>;
  readonly scheduleBlockedGoalContinuationRetry: (
    threadId: ThreadId,
  ) => Effect.Effect<void, unknown>;
}

export const createTurnDispatch = Effect.fnUntraced(function* (
  ctx: ReactorContext,
  controlsAndEdits: ControlsAndEdits,
  turnDispatchPrompt: TurnDispatchPrompt,
) {
  let queueHandlers: TurnDispatchQueueHandlers | null = null;
  const bindQueueHandlers = (handlers: TurnDispatchQueueHandlers) => {
    queueHandlers = handlers;
  };
  const requireQueueHandlers = () => {
    if (queueHandlers === null) {
      throw new Error("Turn dispatch queue handlers are not bound.");
    }
    return queueHandlers;
  };

  // A failed wait cannot authorize a rename; a short negative TTL deduplicates a burst but lets later completion authorize new work.
  const gatewayCompletionWaits = yield* makeKeyedSingleFlightCache<boolean, never>({
    maxEntries: 256,
    ttlMs: (completed) =>
      completed
        ? Number.POSITIVE_INFINITY
        : Duration.toMillis(ctx.gatewayOperationCompletionNegativeCacheTtl),
  });
  const readGatewayOperationCompletion = Effect.fnUntraced(function* (operationId: string) {
    const completed = yield* Effect.gen(function* () {
      while (true) {
        const operation = yield* ctx.gatewayOperations
          .getById(operationId)
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                "provider command reactor could not read creating gateway operation; skipping worktree branch rename",
                { operationId, error: error instanceof Error ? error.message : String(error) },
              ).pipe(Effect.as(null)),
            ),
          );
        if (operation === null) {
          return false;
        }
        if (operation.status === "completed") {
          return true;
        }
        if (operation.status === "failed" || operation.status === "compensating") {
          return false;
        }
        yield* Effect.sleep(Duration.millis(100));
      }
    }).pipe(Effect.timeoutOption(ctx.gatewayOperationCompletionWaitTimeout));
    if (Option.isNone(completed)) {
      yield* Effect.logWarning(
        "provider command reactor timed out waiting for creating gateway operation; skipping worktree branch rename",
        { operationId },
      );
      return false;
    }
    return completed.value;
  });
  const waitForGatewayOperationCompletion = (operationId: string) =>
    gatewayCompletionWaits.get(operationId, readGatewayOperationCompletion(operationId));

  const handledTurnStartKeys = yield* Cache.make<string, true>({
    capacity: HANDLED_TURN_START_KEY_MAX,
    timeToLive: HANDLED_TURN_START_KEY_TTL,
    lookup: () => Effect.succeed(true),
  });
  const hasHandledTurnStartRecently = (key: string) =>
    Cache.getOption(handledTurnStartKeys, key).pipe(
      Effect.flatMap((cached) =>
        Cache.set(handledTurnStartKeys, key, true).pipe(Effect.as(Option.isSome(cached))),
      ),
    );

  const renameTemporaryWorktreeBranch = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly cwd: string;
    readonly oldBranch: string;
    readonly targetBranch: string;
    readonly gatewayOperationId: string | null;
  }) {
    if (input.targetBranch === input.oldBranch) {
      return;
    }

    // Renaming before the creating operation is terminal makes recovery reject the worktree as tampered; wait for durable completion.
    if (input.gatewayOperationId !== null) {
      const completed = yield* waitForGatewayOperationCompletion(input.gatewayOperationId);
      if (!completed) {
        return;
      }
    }

    // Only the local rename holds the repository mutation lock; remote publication can wait on network I/O indefinitely.
    const renamed = yield* ctx.git.withMutation(
      input.cwd,
      ctx.git.renameBranch({
        cwd: input.cwd,
        oldBranch: input.oldBranch,
        newBranch: input.targetBranch,
      }),
    );
    yield* ctx.orchestrationEngine.dispatch({
      type: "thread.meta.update",
      commandId: serverCommandId("worktree-branch-rename"),
      threadId: input.threadId,
      branch: renamed.branch,
      worktreePath: input.cwd,
      associatedWorktreePath: input.cwd,
      associatedWorktreeBranch: renamed.branch,
      associatedWorktreeRef: renamed.branch,
    });
    yield* ctx.git.publishBranch({ cwd: input.cwd, branch: renamed.branch }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider command reactor failed to publish renamed branch", {
          threadId: input.threadId,
          cwd: input.cwd,
          branch: renamed.branch,
          cause: Cause.pretty(cause),
        }),
      ),
    );
  });

  const resolveFirstTurnThread = Effect.fnUntraced(function* (
    threadId: ThreadId,
    messageId: string,
    sourceEventSequence: number,
    titleSequence?: number,
  ) {
    const first = yield* ctx.orchestrationEngine
      .readThreadEventsThrough(threadId, 0, sourceEventSequence, ["thread.message-sent"])
      .pipe(
        Stream.filter(
          (event) =>
            event.type === "thread.message-sent" &&
            event.payload.role === "user" &&
            (event.payload.source === "native" || event.payload.source === "async-user-input"),
        ),
        Stream.runHead,
      );
    if (
      Option.isNone(first) ||
      first.value.type !== "thread.message-sent" ||
      first.value.payload.messageId !== messageId ||
      (titleSequence !== undefined && titleSequence > first.value.sequence)
    )
      return null;
    return yield* ctx.resolveThreadShell(threadId);
  });

  const dispatchTurnForThread = Effect.fnUntraced(function* (
    input: Parameters<typeof turnDispatchPrompt.dispatchTurnForThreadCore>[0],
  ) {
    const thread = yield* ctx.resolveThreadShell(input.threadId);
    const provider =
      input.modelSelection?.provider ??
      ctx.threadSessionModelSelections.get(input.threadId)?.provider ??
      thread?.session?.providerName ??
      thread?.modelSelection.provider;
    if (provider !== "claudeAgent" || !/^\/compact(?:\s|$)/.test(input.messageText.trim())) {
      return yield* turnDispatchPrompt.dispatchTurnForThreadCore(input);
    }
    const cancellation = yield* Deferred.make<void>();
    ctx.pendingClaudeCompactionPreparations.set(input.threadId, {
      sourceEventSequence: input.sourceEventSequence,
      cancellation,
    });
    return yield* Effect.gen(function* () {
      yield* ctx.cancelClaudeCompactionFromJournal(
        input.threadId,
        input.sourceEventSequence,
        cancellation,
      );
      yield* ctx.requireClaudeCompactionPreparationActive(cancellation);
      const establishedSession = (yield* ctx.awaitClaudeCompactionPreparation(
        ctx.providerService.listSessions(),
        cancellation,
      )).find(
        (session) => session.threadId === input.threadId && session.provider === "claudeAgent",
      );
      const persistedProfile = establishedSession
        ? undefined
        : yield* ctx.awaitClaudeCompactionPreparation(
            ctx.providerService.getPersistedSessionProfile(input.threadId),
            cancellation,
          );
      if (persistedProfile && persistedProfile.provider !== "claudeAgent") {
        return yield* new ProviderAdapterValidationError({
          provider: "claudeAgent",
          operation: "startClaudeCompaction",
          issue: "This thread has no established Claude session to compact.",
        });
      }
      if (
        persistedProfile?.provider === "claudeAgent" &&
        (!persistedProfile.modelSelection || !persistedProfile.runtimeMode)
      ) {
        return yield* new ProviderAdapterValidationError({
          provider: "claudeAgent",
          operation: "startClaudeCompaction",
          issue:
            "The saved Claude session settings are incomplete. Resume the task with an ordinary message before compacting.",
        });
      }
      const establishedSelection =
        persistedProfile?.provider === "claudeAgent"
          ? persistedProfile.modelSelection
          : (ctx.threadSessionModelSelections.get(input.threadId) ?? thread?.modelSelection);
      const establishedRuntimeMode =
        establishedSession?.runtimeMode ??
        (persistedProfile?.provider === "claudeAgent" ? persistedProfile.runtimeMode : undefined);
      return yield* turnDispatchPrompt.dispatchTurnForThreadCore({
        ...input,
        ...(establishedSelection?.provider === "claudeAgent"
          ? { modelSelection: establishedSelection }
          : {}),
        ...(establishedRuntimeMode !== undefined ? { runtimeMode: establishedRuntimeMode } : {}),
        ...(persistedProfile?.provider === "claudeAgent"
          ? {
              enableComputerControl: persistedProfile.enableComputerControl,
              claudeCompactionUsesPersistedProfile: true,
            }
          : {}),
        claudeCompactionCancellation: cancellation,
      });
    }).pipe(
      Effect.catchIf(
        (error): error is ProviderAdapterValidationError | ProviderValidationError =>
          error instanceof ProviderAdapterValidationError ||
          error instanceof ProviderValidationError,
        (error) =>
          Deferred.isDone(cancellation).pipe(
            Effect.flatMap((cancelled) => {
              if (cancelled)
                ctx.deferredClaudeCompactionQueueDrains.set(
                  input.threadId,
                  input.sourceEventSequence,
                );
              return Effect.fail(
                cancelled
                  ? new ProviderAdapterValidationError({
                      provider: "claudeAgent",
                      operation: "startClaudeCompaction.cancelled",
                      issue: error.issue,
                    })
                  : error,
              );
            }),
          ),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (
            ctx.pendingClaudeCompactionPreparations.get(input.threadId)?.cancellation ===
            cancellation
          ) {
            ctx.pendingClaudeCompactionPreparations.delete(input.threadId);
          }
        }),
      ),
    );
  });

  const maybeGenerateAndRenameWorktreeBranchForFirstTurn = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly sourceEventSequence: number;
    readonly branch: string | null;
    readonly worktreePath: string | null;
    readonly messageId: string;
    readonly messageText: string;
    readonly attachments?: ReadonlyArray<ChatAttachment>;
  }) {
    if (!input.branch || !input.worktreePath) {
      return;
    }
    if (!isTemporaryWorktreeBranch(input.branch)) {
      return;
    }

    const thread = yield* resolveFirstTurnThread(
      input.threadId,
      input.messageId,
      input.sourceEventSequence,
    );
    if (!thread) return;

    const oldBranch = input.branch;
    const cwd = input.worktreePath;
    const attachments = input.attachments ?? [];
    const textGenerationInput = yield* ctx.resolveConfiguredTextGenerationInput();
    if (!textGenerationInput) {
      yield* Effect.logDebug(
        "provider command reactor has no Git-writing model for worktree branch naming; keeping temporary branch",
        {
          threadId: input.threadId,
          cwd,
          branch: oldBranch,
        },
      );
      return;
    }
    const branchNameGenerationInput: BranchNameGenerationInput = {
      cwd,
      message: input.messageText,
      ...(attachments.length > 0 ? { attachments } : {}),
      modelSelection: textGenerationInput.modelSelection,
      ...(textGenerationInput.providerOptions
        ? { providerOptions: textGenerationInput.providerOptions }
        : {}),
    };
    yield* ctx.textGeneration.generateBranchName(branchNameGenerationInput).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          "provider command reactor failed to generate worktree branch name; keeping temporary branch",
          { threadId: input.threadId, cwd, oldBranch, reason: error.message },
        ),
      ),
      Effect.flatMap((generated) => {
        if (!generated) return Effect.void;

        const targetBranch = buildGeneratedWorktreeBranchName(generated.branch);
        return renameTemporaryWorktreeBranch({
          threadId: input.threadId,
          cwd,
          oldBranch,
          targetBranch,
          gatewayOperationId: thread.gatewayOperationId ?? null,
        });
      }),
      Effect.catchCause((cause) =>
        Effect.logWarning("provider command reactor failed to generate or rename worktree branch", {
          threadId: input.threadId,
          cwd,
          oldBranch,
          cause: Cause.pretty(cause),
        }),
      ),
    );
  });

  const maybeGenerateAndRenameThreadTitleForFirstTurn = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly sourceEventSequence: number;
    readonly messageId: string;
    readonly messageText: string;
    readonly attachments?: ReadonlyArray<ChatAttachment>;
    readonly modelSelection?: ModelSelection;
    readonly providerOptions?: ProviderStartOptions;
  }) {
    const expectedTitleSequence = yield* ctx.orchestrationEngine.getThreadTitleHighWaterSequence(
      input.threadId,
    );
    const thread = yield* resolveFirstTurnThread(
      input.threadId,
      input.messageId,
      input.sourceEventSequence,
      expectedTitleSequence,
    );
    if (!thread) return;

    const titleSeed = input.messageText.trim() || attachmentTitleSeed(input.attachments?.[0]) || "";
    const currentTitle = thread.title.trim();
    if (
      !isGenericChatThreadTitle(currentTitle) &&
      currentTitle !== buildPromptThreadTitleFallback(titleSeed)
    ) {
      return;
    }
    const cwd = yield* ctx.resolveProjectedThreadWorkspaceCwd(thread);
    const textGenerationInput = yield* ctx.resolveThreadTextGenerationInput({
      threadId: input.threadId,
      ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
      ...(input.providerOptions ? { providerOptions: input.providerOptions } : {}),
      useConfiguredFallback: true,
    });
    const { threadTitleMaxWords } = yield* ctx.serverSettings.getSettings;
    const fallbackTitle = buildPromptThreadTitleFallback(titleSeed, threadTitleMaxWords);
    const hasAttachments = (input.attachments?.length ?? 0) > 0;
    if (!textGenerationInput || (!hasAttachments && isStandaloneGreeting(titleSeed))) {
      if (fallbackTitle !== currentTitle) {
        yield* ctx.orchestrationEngine
          .dispatch({
            type: "thread.meta.update",
            commandId: serverCommandId("thread-title-fallback-rename"),
            threadId: input.threadId,
            title: fallbackTitle,
            expectedTitleSequence,
          })
          .pipe(Effect.catchTag("OrchestrationCommandInvariantError", () => Effect.void));
      }
      return;
    }
    const textGenerationSelection = textGenerationInput.modelSelection;
    const textGenerationLogContext = {
      threadId: input.threadId,
      cwd,
      threadProvider: thread.modelSelection.provider,
      threadModel: thread.modelSelection.model,
      requestedProvider: input.modelSelection?.provider ?? null,
      requestedModel: input.modelSelection?.model ?? null,
      textGenerationProvider: textGenerationSelection.provider,
      textGenerationModel: textGenerationSelection.model,
      textGenerationOptions: textGenerationSelection.options ?? null,
    };
    yield* Effect.logDebug("provider command reactor generating thread title", {
      ...textGenerationLogContext,
      hasProviderOptions: Boolean(textGenerationInput.providerOptions),
    });
    const titleGenerationInput: ThreadTitleGenerationInput = {
      cwd: cwd ?? process.cwd(),
      message: input.messageText,
      maxWords: threadTitleMaxWords,
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      modelSelection: textGenerationInput.modelSelection,
      ...(textGenerationInput.providerOptions
        ? { providerOptions: textGenerationInput.providerOptions }
        : {}),
    };
    const nextTitle = yield* ctx.textGeneration.generateThreadTitle(titleGenerationInput).pipe(
      Effect.map((generated) => generated.title),
      Effect.catch((error) => {
        if (error.reason === "codex-workspace-config-unverified") {
          const task = titleSeed
            .replace(/^(?:(?:can|could|would)\s+you\s+(?:please\s+)?|please\s+)?help\s+me\s+/iu, "")
            .replace(/^(?:figure\s+out|find\s+out|understand)\s+(?:why|how)\s+/iu, "");
          return Effect.succeed(
            buildPromptThreadTitleFallback(task || titleSeed, threadTitleMaxWords),
          );
        }
        return Effect.logWarning("provider command reactor failed to generate thread title", {
          ...textGenerationLogContext,
          reason: error.message,
        }).pipe(Effect.as(fallbackTitle));
      }),
    );

    if (nextTitle === currentTitle) {
      return;
    }

    yield* ctx.orchestrationEngine
      .dispatch({
        type: "thread.meta.update",
        commandId: serverCommandId("thread-title-rename"),
        threadId: input.threadId,
        title: nextTitle,
        expectedTitleSequence,
      })
      .pipe(Effect.catchTag("OrchestrationCommandInvariantError", () => Effect.void));
  });

  const processTurnStartRequestedWithoutLease = Effect.fnUntraced(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.turn-start-requested" }>,
    acceptedCacheReview?: PendingClaudeCacheReview,
    deliveryEventSequence?: number,
  ) {
    const sessionThreadId =
      (yield* ctx.resolveProviderSessionThread(event.payload.threadId))?.id ??
      event.payload.threadId;
    const matchesEvent = (entry: PendingQueuedDispatch | undefined) =>
      entry?.queuedThreadId === (event.payload.threadId as string) &&
      entry.messageId === event.payload.messageId;
    const reservationAtStart = ctx.pendingQueuedDispatchBySessionThread.get(sessionThreadId);
    const isPendingQueuedDispatch = matchesEvent(reservationAtStart);
    const ownsReservation = (entry: PendingQueuedDispatch | undefined) =>
      isPendingQueuedDispatch && entry === reservationAtStart;
    const clearPendingQueuedDispatch = Effect.sync(() => {
      if (ownsReservation(ctx.pendingQueuedDispatchBySessionThread.get(sessionThreadId))) {
        ctx.pendingQueuedDispatchBySessionThread.delete(sessionThreadId);
      }
    });
    const bindPendingQueuedDispatchToTurn = Effect.fnUntraced(function* (turnId: TurnId) {
      const reservation = ctx.pendingQueuedDispatchBySessionThread.get(sessionThreadId);
      if (reservation === undefined || !ownsReservation(reservation)) {
        return;
      }
      reservation.releaseOnTurnId = turnId;
      const completedBeforeBinding = reservation.pendingTerminalTurnIds?.has(turnId);
      delete reservation.pendingTerminalTurnIds;
      if (completedBeforeBinding) {
        ctx.pendingQueuedDispatchBySessionThread.delete(sessionThreadId);
        yield* requireQueueHandlers().drainQueuedTurnsForSession(event.payload.threadId);
      }
    });
    // A leaked reservation strands queued messages until restart; use Effect.onExit, since fnUntraced generators never run a finally on failure.
    const releaseOrphanedQueuedDispatchReservation = (redrain: boolean) =>
      Effect.gen(function* () {
        const reservation = ctx.pendingQueuedDispatchBySessionThread.get(sessionThreadId);
        if (
          !isPendingQueuedDispatch ||
          reservation === undefined ||
          !ownsReservation(reservation) ||
          reservation.releaseOnTurnId !== undefined
        ) {
          return;
        }
        if (yield* ctx.hasQueuedTurnStart(event.payload.threadId, event.payload.messageId)) {
          return;
        }
        const liveTurnId = yield* ctx.resolveLiveProviderTurnId(event.payload.threadId);
        if (liveTurnId !== undefined) {
          yield* bindPendingQueuedDispatchToTurn(liveTurnId);
          return;
        }
        yield* clearPendingQueuedDispatch;
        if (redrain) {
          yield* requireQueueHandlers().drainQueuedTurnsForSession(event.payload.threadId);
        }
      });
    yield* Effect.gen(function* () {
      const key = turnStartKeyForEvent(event);
      if (!acceptedCacheReview && (yield* hasHandledTurnStartRecently(key))) {
        return;
      }

      const thread = yield* ctx.resolveThreadShell(event.payload.threadId);
      if (!thread || isExpiredSidechat(thread)) {
        return;
      }
      if (
        event.payload.initialGoalStartedAt !== undefined &&
        !canContinueGoalPursuit(thread, event.payload.initialGoalStartedAt)
      ) {
        if (isPendingQueuedDispatch) yield* clearPendingQueuedDispatch;
        return;
      }
      if (event.payload.initialGoalStartedAt !== undefined) {
        const pending = yield* ctx.pendingInteractions.getPendingCountsByThreadId({
          threadId: thread.id,
        });
        if (pending.pendingApprovalCount > 0 || pending.pendingUserInputCount > 0) {
          yield* ctx.enqueueQueuedTurnStart(event);
          if (isPendingQueuedDispatch) yield* clearPendingQueuedDispatch;
          ctx.blockedGoalContinuations.set(thread.id, {
            goalStartedAt: event.payload.initialGoalStartedAt,
            trigger: "goal-updated",
          });
          yield* requireQueueHandlers().scheduleBlockedGoalContinuationRetry(thread.id);
          return;
        }
      }
      if (
        thread.claudeCacheReview &&
        thread.claudeCacheReview.reviewId !== acceptedCacheReview?.reviewId
      ) {
        if (thread.claudeCacheReview.messageId !== event.payload.messageId)
          yield* ctx.enqueueQueuedTurnStart(event);
        return;
      }

      const message = yield* ctx.resolveThreadMessage(
        event.payload.threadId,
        event.payload.messageId,
      );
      if (!message || message.role !== "user") {
        yield* ctx.appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind: "provider.turn.start.failed",
          summary: "Provider turn start failed",
          detail: `User message '${event.payload.messageId}' was not found for turn start request.`,
          turnId: null,
          createdAt: event.payload.createdAt,
        });
        return;
      }

      // The decider routes from a projection that can lag the runtime; recheck live state: steer-capable providers ride the turn, others re-queue.
      const providerName = thread.session?.providerName ?? thread.modelSelection.provider;
      const liveSession = yield* ctx.resolveLiveProviderSession(event.payload.threadId);
      const liveTurnId = liveSession?.status === "running" ? liveSession.activeTurnId : undefined;
      const hasLiveTurn = liveTurnId !== undefined;
      const expectedActiveTurnId = event.payload.expectedActiveTurnId;
      if (expectedActiveTurnId !== undefined && liveTurnId !== expectedActiveTurnId) {
        // The command already committed, so preserve the message and record
        // a retryable failure instead of starting or interrupting a new turn.
        yield* ctx.appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind: "provider.turn.start.failed",
          summary: "Provider turn start failed",
          detail: STEER_TARGET_TURN_NOT_RUNNING,
          turnId: null,
          messageId: message.id,
          createdAt: event.payload.createdAt,
          settlementStatus: "retryable",
        });
        return;
      }
      // Steering is only meaningful against a live turn. The projection can
      // lag the runtime in the other direction too (turn already settled but
      // still projected as running), so recheck live state and dispatch a
      // settled "steer" as a normal queued turn — the native steer path
      // would skip the turn-start checkpoint.
      const activation = computerActivationMetadata(event.payload);
      // Only explicit /computer-use needs tools before the steer; chat-mode default installs at the next boundary, else every steer interrupts.
      const requiresComputerProfile =
        hasLiveTurn &&
        event.payload.dispatchMode === "steer" &&
        activation.enableComputerControl &&
        activation.computerControlMode === "request" &&
        (Option.isNone(ctx.computerService) ||
          ctx.computerService.value.manager.canActivateControl(
            event.payload.threadId,
            activation.computerControlGeneration,
          )) &&
        !(Option.isSome(ctx.gatewaySessions) && ctx.gatewaySessions.value.computerControlProvisioned
          ? ctx.gatewaySessions.value.computerControlProvisioned(
              event.payload.threadId,
              providerName as ProviderKind,
            )
          : (ctx.threadSessionComputerControl.get(event.payload.threadId) ?? false));
      const isNativeSteer =
        event.payload.dispatchMode === "steer" &&
        providerSupportsNativeTurnSteering(
          liveSession?.provider ?? providerName,
          liveSession?.supportsNativeTurnSteering,
        ) &&
        hasLiveTurn &&
        !requiresComputerProfile;
      if (event.payload.dispatchMode === "steer") {
        // The decider records its projected decision, then this runtime check corrects either race direction before delivery.
        yield* ctx.orchestrationEngine.dispatch({
          type: "thread.message.user.set-turn-boundary",
          commandId: CommandId.makeUnsafe(
            `server:message-turn-boundary:${event.eventId}:${isNativeSteer ? "continuation" : "new-turn"}`,
          ),
          threadId: event.payload.threadId,
          messageId: message.id,
          startsNewTurn: !isNativeSteer,
          createdAt: event.payload.createdAt,
        });
      }
      if (!isNativeSteer && hasLiveTurn) {
        yield* ctx.enqueueQueuedTurnStart(event);
        yield* bindPendingQueuedDispatchToTurn(liveTurnId);
        if (event.payload.dispatchMode === "steer") {
          yield* controlsAndEdits.interruptProviderTurn({
            controlRequestId: turnStartKeyForEvent(event),
            preserveQueuedWork: true,
            ...(expectedActiveTurnId !== undefined
              ? { turnId: expectedActiveTurnId, exactSteerTarget: true }
              : {}),
            threadId: event.payload.threadId,
            createdAt: event.payload.createdAt,
          });
        }
        return;
      }

      // Surface upcoming work early since session init takes seconds; never touch a live session; prefer the explicit selection over a placeholder.
      const sessionProviderEstablished =
        thread.session != null && (thread.session.status === "ready" || thread.latestTurn !== null);
      const turnStartSession = deriveTurnStartSession({
        threadId: event.payload.threadId,
        currentSession: thread.session,
        providerName: event.payload.modelSelection?.provider ?? providerName,
        providerInstanceId:
          event.payload.modelSelection?.instanceId ??
          thread.session?.providerInstanceId ??
          thread.modelSelection.instanceId ??
          providerName,
        requestedRuntimeMode: event.payload.runtimeMode ?? DEFAULT_RUNTIME_MODE,
        requestedAt: event.payload.createdAt,
        sessionProviderEstablished,
      });
      if (turnStartSession !== null) {
        yield* ctx.setThreadSession({
          threadId: event.payload.threadId,
          session: turnStartSession,
          createdAt: event.payload.createdAt,
        });
      }

      const resolvedAttachments = yield* resolveProviderDispatchAttachments({
        attachments: message.attachments,
        attachmentsDir: ctx.serverConfig.attachmentsDir,
        repository: ctx.managedAttachments,
        threadId: event.payload.threadId,
        messageId: message.id,
        provider: providerName as ProviderKind,
        operation: "thread.turn.start",
      });

      if (event.payload.reviewTarget === undefined || resolvedAttachments.length === 0) {
        yield* maybeGenerateAndRenameWorktreeBranchForFirstTurn({
          threadId: event.payload.threadId,
          sourceEventSequence: event.sequence,
          branch: thread.branch,
          worktreePath: thread.worktreePath,
          messageId: message.id,
          messageText: message.text,
          ...(message.attachments !== undefined ? { attachments: resolvedAttachments } : {}),
        }).pipe(Effect.forkScoped);
        yield* maybeGenerateAndRenameThreadTitleForFirstTurn({
          threadId: event.payload.threadId,
          sourceEventSequence: event.sequence,
          messageId: message.id,
          messageText: message.text,
          ...(message.attachments !== undefined ? { attachments: resolvedAttachments } : {}),
          ...(event.payload.modelSelection !== undefined
            ? { modelSelection: event.payload.modelSelection }
            : {}),
          ...(event.payload.providerOptions !== undefined
            ? { providerOptions: event.payload.providerOptions }
            : {}),
        }).pipe(Effect.forkScoped);
      }
      const immediateDispatchMode =
        event.payload.dispatchMode === "steer" && !isNativeSteer
          ? "queue"
          : event.payload.dispatchMode;
      const editResendKey = editResendTurnStartKey(event.payload.threadId, event.payload.messageId);

      const startedTurn = yield* dispatchTurnForThread({
        cacheReviewSource: event,
        ...(isNativeSteer && liveSession?.provider === "antigravity"
          ? { antigravitySteeringSession: liveSession }
          : {}),
        sourceEventSequence: event.sequence,
        completionEventSequence: deliveryEventSequence ?? event.sequence,
        ...(acceptedCacheReview ? { acceptedCacheReview } : {}),
        threadId: event.payload.threadId,
        messageId: message.id,
        messageText:
          event.payload.initialGoalStartedAt !== undefined
            ? buildGoalContinuationInput()
            : message.text,
        ...(event.payload.initialGoalStartedAt !== undefined
          ? { turnKind: "goal-continuation" as const }
          : {}),
        dispatchOrigin: event.payload.dispatchOrigin ?? "user",
        ...(message.attachments !== undefined ? { attachments: resolvedAttachments } : {}),
        ...(message.skills !== undefined ? { skills: message.skills } : {}),
        ...(message.mentions !== undefined ? { mentions: message.mentions } : {}),
        ...(event.payload.modelSelection !== undefined
          ? { modelSelection: event.payload.modelSelection }
          : {}),
        ...(event.payload.providerOptions !== undefined
          ? { providerOptions: event.payload.providerOptions }
          : {}),
        ...computerActivationMetadata(event.payload),
        ...(event.payload.runtimeMode !== undefined
          ? { runtimeMode: event.payload.runtimeMode }
          : {}),
        ...(event.payload.reviewTarget !== undefined
          ? { reviewTarget: event.payload.reviewTarget }
          : {}),
        interactionMode: event.payload.interactionMode,
        dispatchMode: immediateDispatchMode,
        ...(isNativeSteer && expectedActiveTurnId !== undefined ? { expectedActiveTurnId } : {}),
        createdAt: event.payload.createdAt,
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.gen(function* () {
                const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
                const cancelledCompaction =
                  failure instanceof ProviderAdapterValidationError &&
                  failure.operation === "startClaudeCompaction.cancelled";
                const detail = Cause.pretty(cause);
                const rejectedNativeSubagentSteer =
                  (thread.creationSource === "provider_native" ||
                    thread.id.startsWith("subagent:")) &&
                  classifyProviderAttemptOutcome(Exit.failCause(cause))._tag === "rejected";
                const failedAntigravitySteer =
                  isNativeSteer && liveSession?.provider === "antigravity";
                const rejectedGuardedSteer =
                  isNativeSteer &&
                  expectedActiveTurnId !== undefined &&
                  classifyProviderAttemptOutcome(Exit.failCause(cause))._tag === "rejected";
                if (event.payload.initialGoalStartedAt !== undefined) {
                  yield* ctx.pauseActiveThreadGoal({
                    threadId: event.payload.threadId,
                    expectedGoalStartedAt: event.payload.initialGoalStartedAt,
                  });
                }
                if (!cancelledCompaction)
                  yield* ctx.appendProviderFailureActivity({
                    threadId: event.payload.threadId,
                    kind: "provider.turn.start.failed",
                    summary: failedAntigravitySteer
                      ? "Antigravity could not deliver the steering message."
                      : "Provider turn start failed",
                    detail: rejectedNativeSubagentSteer
                      ? `Your message was not sent to the subagent. ${failure instanceof Error ? failure.message : detail}`
                      : detail,
                    ...(rejectedNativeSubagentSteer ||
                    failedAntigravitySteer ||
                    rejectedGuardedSteer
                      ? { messageId: message.id }
                      : {}),
                    turnId: null,
                    createdAt: event.payload.createdAt,
                    ...(rejectedGuardedSteer ? { settlementStatus: "retryable" } : {}),
                  });
                // A rejected attempt proves the child steer never reached the provider; keep the child's terminal session and turn outcome intact.
                if (rejectedNativeSubagentSteer) {
                  if (isPendingQueuedDispatch) yield* clearPendingQueuedDispatch;
                  yield* requireQueueHandlers().drainQueuedTurnsForSession(event.payload.threadId);
                  return yield* Effect.failCause(cause);
                }
                if (
                  failedAntigravitySteer ||
                  rejectedGuardedSteer ||
                  (failure instanceof ProviderAdapterValidationError &&
                    failure.operation === "turn/steer.stale")
                ) {
                  return yield* Effect.failCause(cause);
                }
                // Restore the runtime's state after a refused reconfiguration or cancelled control so an optimistic row cannot tear down the runtime.
                if (
                  failure instanceof ProviderAdapterValidationError &&
                  (failure.operation === "session/reconfigure" || cancelledCompaction)
                ) {
                  const optimisticSession = cancelledCompaction
                    ? (yield* ctx.resolveThreadShell(event.payload.threadId))?.session
                    : (turnStartSession ?? thread.session);
                  const runtime = (yield* ctx.providerService.listSessions()).find(
                    (session) => session.threadId === event.payload.threadId,
                  );
                  if (
                    optimisticSession?.status === "starting" &&
                    runtime &&
                    runtime.activeTurnId == null
                  ) {
                    yield* ctx
                      .setThreadSession({
                        threadId: event.payload.threadId,
                        session: {
                          threadId: event.payload.threadId,
                          providerName: runtime.provider,
                          runtimeMode: runtime.runtimeMode,
                          status:
                            runtime.status === "closed"
                              ? "stopped"
                              : runtime.status === "connecting"
                                ? "starting"
                                : runtime.status,
                          activeTurnId: null,
                          lastError: cancelledCompaction
                            ? (runtime.lastError ?? null)
                            : `Your message was not sent. ${failure.issue}`,
                          updatedAt: runtime.updatedAt,
                        },
                        expectedSession: {
                          status: optimisticSession.status,
                          updatedAt: optimisticSession.updatedAt,
                        },
                        createdAt: event.payload.createdAt,
                      })
                      .pipe(
                        Effect.catchTag("OrchestrationCommandInvariantError", (error) =>
                          cancelledCompaction &&
                          error.detail ===
                            `Thread '${event.payload.threadId}' session changed before the conditional update.`
                            ? Effect.void
                            : Effect.fail(error),
                        ),
                      );
                  }
                  if (isPendingQueuedDispatch) yield* clearPendingQueuedDispatch;
                  if (event.payload.initialGoalStartedAt !== undefined) return;
                  return yield* Effect.failCause(cause);
                }
                yield* ctx.setThreadSessionError({
                  threadId: event.payload.threadId,
                  runtimeMode: event.payload.runtimeMode,
                  ...(event.payload.modelSelection !== undefined
                    ? { modelSelection: event.payload.modelSelection }
                    : {}),
                  detail,
                  createdAt: event.payload.createdAt,
                });
                // A direct start emits no terminal event, so recover every queue sharing this provider session or follow-ups stay stranded.
                if (isPendingQueuedDispatch) {
                  yield* clearPendingQueuedDispatch;
                }
                yield* requireQueueHandlers().drainQueuedTurnsForSession(event.payload.threadId);
                if (event.payload.initialGoalStartedAt !== undefined) return;
                return yield* Effect.failCause(cause);
              }),
        ),
        Effect.ensuring(Effect.sync(() => ctx.editResendTurnStartKeys.delete(editResendKey))),
      );
      if (
        startedTurn?.usageLimitAdmissionSequence !== undefined &&
        ctx.orchestrationEngine.hasThreadStopAfter &&
        (yield* ctx.orchestrationEngine.hasThreadStopAfter(
          event.payload.threadId,
          startedTurn.usageLimitAdmissionSequence,
          startedTurn.turnId,
        ))
      ) {
        yield* ctx.orchestrationEngine.dispatch({
          type: "thread.usage-limit.cancel-turn",
          commandId: serverCommandId("usage-limit-cancel-normal-accepted"),
          threadId: event.payload.threadId,
          recoveryId: `normal:${event.sequence}`,
          sourceTurnId: thread.latestTurn?.turnId ?? startedTurn.turnId,
          turnId: startedTurn.turnId,
          createdAt: new Date().toISOString(),
        });
        yield* controlsAndEdits.interruptProviderTurn({
          controlRequestId: turnStartKeyForEvent(event),
          preserveQueuedWork: true,
          threadId: event.payload.threadId,
          turnId: startedTurn.turnId,
          createdAt: new Date().toISOString(),
        });
      }
      if (
        startedTurn &&
        event.payload.initialGoalStartedAt !== undefined &&
        !canContinueGoalPursuit(
          yield* ctx.resolveThreadShell(event.payload.threadId),
          event.payload.initialGoalStartedAt,
        )
      ) {
        yield* controlsAndEdits.interruptProviderTurn({
          controlRequestId: turnStartKeyForEvent(event),
          preserveQueuedWork: true,
          threadId: event.payload.threadId,
          turnId: startedTurn.turnId,
          createdAt: new Date().toISOString(),
        });
      }
      if (startedTurn && event.payload.initialGoalStartedAt !== undefined) {
        ctx.blockedGoalContinuations.delete(event.payload.threadId);
      }
      if (
        startedTurn &&
        (event.payload.initialGoalStartedAt !== undefined ||
          ((event.payload.dispatchMode === "steer" || message.dispatchMode === "steer") &&
            !isNativeSteer))
      ) {
        yield* ctx.orchestrationEngine.dispatch({
          type: "thread.message.user.bind-turn",
          commandId: CommandId.makeUnsafe(
            `server:message-turn-bind:${event.eventId}:${startedTurn.turnId}`,
          ),
          threadId: event.payload.threadId,
          messageId: message.id,
          turnId: startedTurn.turnId,
          createdAt: event.payload.createdAt,
        });
      }
      if (startedTurn && isPendingQueuedDispatch) {
        yield* bindPendingQueuedDispatchToTurn(startedTurn.turnId);
      }
      if (startedTurn && acceptedCacheReview) {
        yield* ctx.setClaudeCacheReview(event.payload.threadId, null, acceptedCacheReview.reviewId);
      }
    }).pipe(
      Effect.onExit((exit) =>
        releaseOrphanedQueuedDispatchReservation(
          Exit.isSuccess(exit) || !Cause.hasInterruptsOnly(exit.cause),
        ),
      ),
    );
  });

  const processTurnStartRequested = (
    event: Extract<ProviderIntentEvent, { type: "thread.turn-start-requested" }>,
  ) =>
    ctx.withProviderSessionLease(
      event.payload.threadId,
      processTurnStartRequestedWithoutLease(event),
      {
        onAcquireTimeout: ({ detail }) =>
          Effect.gen(function* () {
            const createdAt = new Date().toISOString();
            yield* ctx.appendProviderFailureActivity({
              threadId: event.payload.threadId,
              kind: "provider.turn.start.failed",
              summary: "Provider turn start blocked by a checkpoint operation",
              detail,
              turnId: null,
              createdAt,
              settlementStatus: "retryable",
            });
            const thread = yield* ctx.resolveThread(event.payload.threadId);
            if (thread && thread.session?.activeTurnId == null) {
              yield* ctx.setThreadSessionError({
                threadId: event.payload.threadId,
                runtimeMode: event.payload.runtimeMode,
                detail,
                createdAt,
              });
            }
          }),
      },
    );

  const processTurnQueued = Effect.fnUntraced(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.turn-queued" }>,
  ) {
    // Keep the replay-safe claimed delivery limited to this idempotent durable
    // write. The recovery drain can dispatch a later provider intent, so it
    // runs only after this delivery has settled successfully.
    const expectedActiveTurnId = event.payload.expectedActiveTurnId;
    const targetAlreadyEnded =
      expectedActiveTurnId !== undefined &&
      (yield* ctx.resolveLiveProviderTurnId(event.payload.threadId)) !== expectedActiveTurnId;
    yield* ctx.enqueueQueuedTurnStart(
      event,
      targetAlreadyEnded ? "queue" : event.payload.dispatchMode,
    );
  });

  return {
    bindQueueHandlers,
    dispatchTurnForThread,
    processTurnStartRequestedWithoutLease,
    processTurnStartRequested,
    processTurnQueued,
  };
});

export type TurnDispatch = Effect.Success<ReturnType<typeof createTurnDispatch>>;
