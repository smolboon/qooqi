import { CommandId, MessageId, type ProviderKind, ThreadId, type TurnId } from "@qooqi/contracts";
import { resolveTurnResumeTarget, TURN_RESUME_MESSAGE_ID_PREFIX } from "@qooqi/shared/turnResume";
import { Cause, Deferred, Duration, Effect, Exit, Option, Queue, Stream } from "effect";

import { ServerConfig } from "../../../config.ts";
import { computerActivationMetadata } from "../../../computer/computerActivation.ts";
import { PersistenceSqlError } from "../../../persistence/Errors.ts";
import { PROVIDER_COMMAND_REACTOR_CONSUMER } from "../../../persistence/Services/OrchestrationEventDeliveries.ts";
import { ProviderAdapterRequestError } from "../../../provider/Errors.ts";
import { activeThreadGoal, buildGoalContinuationInput } from "../../../provider/goalMode.ts";
import { providerUsageRecoveryBindingKey } from "../../../providerUsage/index.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import { OrchestrationCommandInvariantError } from "../../Errors.ts";
import { checkpointRevertInProgressDetail } from "../../commandInvariants.ts";
import type { ProviderIntentEvent } from "../../providerIntentClassification.ts";
import { isExpiredSidechat } from "../../sidechatLifecycle.ts";
import { deriveTurnStartSession } from "../../turnStartSession.ts";
import type { ClaudeCache } from "./claudeCache.ts";
import {
  PROVIDER_COMMAND_CLAIM_LEASE_MS,
  type PendingQueuedDispatch,
  type ProviderQueueDrainEvent,
  TURN_RESUME_INPUT,
  canContinueGoalPursuit,
  classifyProviderAttemptOutcome,
  hasLiveProviderWork,
  isStaleClaudeResumeError,
  serverCommandId,
  turnStartKeyForEvent,
} from "./classify.ts";
import type { ReactorContext } from "./context.ts";
import type { ContextLifecycle } from "./contextLifecycle.ts";
import type { ControlsAndEdits } from "./controlsAndEdits.ts";
import type { TurnDispatch } from "./turnDispatch.ts";

export function createQueueAndGoals(
  ctx: ReactorContext,
  contextLifecycle: ContextLifecycle,
  claudeCache: ClaudeCache,
  controlsAndEdits: ControlsAndEdits,
  turnDispatch: TurnDispatch,
) {
  const drainQueuedTurnsForThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const sessionThreadId = (yield* ctx.resolveProviderSessionThread(threadId))?.id ?? threadId;
    const sessionOwner = yield* ctx.resolveThreadShell(sessionThreadId);
    if (
      sessionOwner?.claudeCacheReview ||
      (sessionOwner?.usageLimitRecovery && sessionOwner.usageLimitRecovery.state !== "resuming")
    )
      return;
    if (
      ctx.deferredClaudeCompactionQueueDrains.has(sessionThreadId) ||
      ctx.drainingQueuedTurns.has(threadId) ||
      ctx.pendingQueuedDispatchBySessionThread.has(sessionThreadId)
    ) {
      return;
    }
    const drained = Deferred.makeUnsafe<void>();
    ctx.drainingQueuedTurns.set(threadId, drained);
    let continueDrain = false;
    // Effect.ensuring, never a JS finally: fnUntraced generators do not resume to run finally on failure, leaking the in-flight guard.
    yield* Effect.gen(function* () {
      continueDrain = false;
      const claimed = yield* ctx.queuedTurnPromotions.claimNext({
        threadId,
        claimOwner: ctx.queuedTurnPromotionOwner,
        claimedAt: new Date().toISOString(),
        claimExpiresAt: new Date(Date.now() + PROVIDER_COMMAND_CLAIM_LEASE_MS).toISOString(),
      });
      if (Option.isNone(claimed)) {
        return;
      }
      const promotion = claimed.value;
      let reservation: PendingQueuedDispatch | undefined;
      yield* Effect.gen(function* () {
        const sourceEvent = yield* ctx.readOrchestrationEventAtSequence(
          promotion.queuedEventSequence,
        );
        if (
          sourceEvent === undefined ||
          (sourceEvent.type !== "thread.turn-queued" &&
            sourceEvent.type !== "thread.turn-start-requested")
        ) {
          return yield* Effect.fail(
            new Error(
              `Queued turn promotion ${promotion.queuedEventSequence} has no valid source event.`,
            ),
          );
        }
        const nextQueuedTurn = sourceEvent.payload;
        reservation = { queuedThreadId: threadId, messageId: nextQueuedTurn.messageId };
        ctx.pendingQueuedDispatchBySessionThread.set(sessionThreadId, reservation);
        const queuedPromotion = {
          queuedEventSequence: promotion.queuedEventSequence,
          claimOwner: ctx.queuedTurnPromotionOwner,
        };
        const baseId = `server:dispatch-queued-turn:${promotion.queuedEventSequence}`;
        const command = {
          type: "thread.turn.dispatch-queued",
          threadId,
          messageId: nextQueuedTurn.messageId,
          ...(nextQueuedTurn.modelSelection !== undefined
            ? { modelSelection: nextQueuedTurn.modelSelection }
            : {}),
          ...(nextQueuedTurn.providerOptions !== undefined
            ? { providerOptions: nextQueuedTurn.providerOptions }
            : {}),
          ...computerActivationMetadata(nextQueuedTurn),
          ...(nextQueuedTurn.reviewTarget !== undefined
            ? { reviewTarget: nextQueuedTurn.reviewTarget }
            : {}),
          ...(nextQueuedTurn.assistantDeliveryMode !== undefined
            ? { assistantDeliveryMode: nextQueuedTurn.assistantDeliveryMode }
            : {}),
          // The exact interrupt already targeted the original live turn.
          // Its follow-up never steers or interrupts a replacement turn.
          dispatchMode:
            nextQueuedTurn.expectedActiveTurnId !== undefined ? "queue" : promotion.dispatchMode,
          ...(nextQueuedTurn.dispatchOrigin !== undefined
            ? { dispatchOrigin: nextQueuedTurn.dispatchOrigin }
            : {}),
          runtimeMode: nextQueuedTurn.runtimeMode,
          ...(nextQueuedTurn.initialGoalStartedAt !== undefined
            ? { initialGoalStartedAt: nextQueuedTurn.initialGoalStartedAt }
            : {}),
          interactionMode: nextQueuedTurn.interactionMode,
          ...(nextQueuedTurn.sourceProposedPlan !== undefined
            ? { sourceProposedPlan: nextQueuedTurn.sourceProposedPlan }
            : {}),
          createdAt: nextQueuedTurn.createdAt,
        } as const;
        const dispatch = (commandId: CommandId) =>
          ctx.orchestrationEngine.dispatch({ ...command, commandId }, { queuedPromotion }).pipe(
            Effect.retry({
              times: 1,
              while: (error) =>
                error instanceof PersistenceSqlError &&
                error.operation === "QueuedTurnPromotion.markPromoted",
            }),
          );
        // A legacy rejection is immutable. Use one stable successor only after the engine verifies that exact receipt.
        const result = yield* dispatch(CommandId.makeUnsafe(baseId)).pipe(
          Effect.catchTag("OrchestrationCommandPreviouslyRejectedError", (error) =>
            error.detail ===
            new OrchestrationCommandInvariantError({
              commandType: "thread.turn.dispatch-queued",
              detail: checkpointRevertInProgressDetail(threadId),
            }).message
              ? dispatch(CommandId.makeUnsafe(`${baseId}:after-revert`))
              : Effect.fail(error),
          ),
        );
        if (!result.replayedPromotion) return;
        // Older builds committed the start before marking the promotion. An already delivered start cannot bind this reservation.
        const delivery = yield* ctx.deliveryRepository.getDelivery({
          consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
          eventSequence: result.sequence,
        });
        const promoted = yield* ctx.queuedTurnPromotions.markPromoted({
          ...queuedPromotion,
          promotedAt: new Date().toISOString(),
        });
        if (!promoted)
          return yield* Effect.fail(
            new Error(
              `Queued turn promotion ${promotion.queuedEventSequence} lost claim ownership.`,
            ),
          );
        if (Option.isSome(delivery) && delivery.value.state === "succeeded") {
          const live = yield* ctx.resolveLiveProviderTurnId(threadId);
          if (ctx.pendingQueuedDispatchBySessionThread.get(sessionThreadId) !== reservation) return;
          if (live !== undefined && !reservation.pendingTerminalTurnIds?.has(live)) {
            reservation.releaseOnTurnId = live;
          } else {
            ctx.pendingQueuedDispatchBySessionThread.delete(sessionThreadId);
            continueDrain = true;
          }
        }
      }).pipe(
        Effect.onError(() =>
          Effect.all([
            Effect.sync(() => {
              if (ctx.pendingQueuedDispatchBySessionThread.get(sessionThreadId) === reservation) {
                ctx.pendingQueuedDispatchBySessionThread.delete(sessionThreadId);
              }
            }),
            ctx.queuedTurnPromotions
              .releaseClaim({
                queuedEventSequence: promotion.queuedEventSequence,
                claimOwner: ctx.queuedTurnPromotionOwner,
                updatedAt: new Date().toISOString(),
              })
              .pipe(Effect.ignore),
          ]).pipe(Effect.asVoid),
        ),
        Effect.catchIf(
          (error) =>
            error instanceof OrchestrationCommandInvariantError &&
            error.detail === checkpointRevertInProgressDetail(threadId),
          () => Effect.void,
        ),
      );
    }).pipe(
      Effect.repeat({ while: () => continueDrain }),
      Effect.ensuring(
        Effect.gen(function* () {
          if (ctx.drainingQueuedTurns.get(threadId) === drained)
            ctx.drainingQueuedTurns.delete(threadId);
          yield* Deferred.succeed(drained, undefined);
        }),
      ),
    );
  });

  const drainQueuedTurnsForSession = Effect.fnUntraced(function* (threadId: ThreadId) {
    const sessionThreadId = (yield* ctx.resolveProviderSessionThread(threadId))?.id ?? threadId;
    const queuedThreadIds = new Set<ThreadId>([threadId]);
    for (const queuedThreadId of yield* ctx.queuedTurnPromotions.listPendingThreadIds) {
      const queuedThread = ThreadId.makeUnsafe(queuedThreadId);
      const providerThread = yield* ctx.resolveProviderSessionThread(queuedThread);
      const queuedSessionThreadId = providerThread?.id ?? queuedThread;
      if (queuedSessionThreadId === sessionThreadId) {
        queuedThreadIds.add(queuedThread);
      }
    }
    for (const queuedThreadId of queuedThreadIds) {
      yield* drainQueuedTurnsForThread(queuedThreadId);
    }
  });

  const hasPendingQueuedTurnForSession = Effect.fnUntraced(function* (threadId: ThreadId) {
    const sessionThreadId = (yield* ctx.resolveProviderSessionThread(threadId))?.id ?? threadId;
    if (ctx.pendingQueuedDispatchBySessionThread.has(sessionThreadId)) {
      return true;
    }
    for (const queuedThreadId of yield* ctx.queuedTurnPromotions.listPendingThreadIds) {
      const queuedThread = ThreadId.makeUnsafe(queuedThreadId);
      const providerThread = yield* ctx.resolveProviderSessionThread(queuedThread);
      if ((providerThread?.id ?? queuedThread) === sessionThreadId) {
        return true;
      }
    }
    return false;
  });

  const scheduleBlockedGoalContinuationRetry = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (ctx.queuedGoalContinuationRetries.has(threadId)) {
      return;
    }
    ctx.queuedGoalContinuationRetries.add(threadId);
    yield* Queue.offer(ctx.goalContinuationRetryQueue, threadId);
  });

  const deferGoalContinuation = Effect.fnUntraced(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.goal-continuation-requested" }>,
  ) {
    ctx.blockedGoalContinuations.set(event.payload.threadId, {
      goalStartedAt: event.payload.goalStartedAt,
      trigger: event.payload.trigger,
      ...(event.payload.sourceTurnId !== undefined
        ? { sourceTurnId: event.payload.sourceTurnId }
        : {}),
    });
    yield* scheduleBlockedGoalContinuationRetry(event.payload.threadId);
  });

  const retryBlockedGoalContinuation = Effect.fnUntraced(function* (threadId: ThreadId) {
    const pending = ctx.blockedGoalContinuations.get(threadId);
    if (!pending) {
      return;
    }

    const thread = yield* ctx.resolveThreadShell(threadId);
    if (!canContinueGoalPursuit(thread, pending.goalStartedAt)) {
      ctx.blockedGoalContinuations.delete(threadId);
      return;
    }

    const pendingInteractionCounts = yield* ctx.pendingInteractions.getPendingCountsByThreadId({
      threadId,
    });
    if (
      pendingInteractionCounts.pendingApprovalCount > 0 ||
      pendingInteractionCounts.pendingUserInputCount > 0 ||
      thread.session?.status === "starting" ||
      thread.session?.status === "running" ||
      (yield* ctx.hasLiveProviderTurn(threadId))
    ) {
      yield* scheduleBlockedGoalContinuationRetry(threadId);
      return;
    }

    yield* drainQueuedTurnsForSession(threadId);
    if (yield* hasPendingQueuedTurnForSession(threadId)) {
      yield* scheduleBlockedGoalContinuationRetry(threadId);
      return;
    }

    if (ctx.blockedGoalContinuations.get(threadId) !== pending) {
      return;
    }
    ctx.blockedGoalContinuations.delete(threadId);
    yield* ctx.orchestrationEngine
      .dispatch({
        type: "thread.goal.continue",
        commandId: serverCommandId("goal-blocker-cleared"),
        threadId,
        goalStartedAt: pending.goalStartedAt,
        trigger: pending.trigger,
        ...(pending.sourceTurnId !== undefined ? { sourceTurnId: pending.sourceTurnId } : {}),
        createdAt: new Date().toISOString(),
      })
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.sync(() => {
                if (!ctx.blockedGoalContinuations.has(threadId)) {
                  ctx.blockedGoalContinuations.set(threadId, pending);
                }
              }).pipe(
                Effect.andThen(scheduleBlockedGoalContinuationRetry(threadId)),
                Effect.andThen(
                  Effect.logWarning("provider command reactor failed to retry goal continuation", {
                    threadId,
                    cause: Cause.pretty(cause),
                  }),
                ),
              ),
        ),
      );
  });

  const runBlockedGoalContinuationRetries = Stream.fromQueue(ctx.goalContinuationRetryQueue).pipe(
    Stream.runForEach((threadId) =>
      Effect.sleep(Duration.millis(500)).pipe(
        Effect.andThen(
          Effect.sync(() => {
            ctx.queuedGoalContinuationRetries.delete(threadId);
          }),
        ),
        Effect.andThen(retryBlockedGoalContinuation(threadId)),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : scheduleBlockedGoalContinuationRetry(threadId).pipe(
                Effect.andThen(
                  Effect.logWarning("provider command reactor goal continuation retry failed", {
                    threadId,
                    cause: Cause.pretty(cause),
                  }),
                ),
              ),
        ),
      ),
    ),
  );

  const processUsageLimitContinuation = Effect.fnUntraced(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.goal-continuation-requested" }>,
  ) {
    const recovery = event.payload.usageLimitRecovery;
    if (!recovery) return;
    const thread = yield* ctx.resolveThreadShell(event.payload.threadId);
    if (
      !thread ||
      thread.usageLimitRecovery?.id !== recovery.id ||
      thread.usageLimitRecovery.state !== "resuming"
    )
      return;
    const cancel = () =>
      ctx.orchestrationEngine.dispatch({
        type: "thread.usage-limit.cancel",
        commandId: serverCommandId("usage-limit-cancel"),
        threadId: thread.id,
        recoveryId: recovery.id,
        createdAt: new Date().toISOString(),
      });
    const workingDirectory = yield* ctx.resolveProjectedThreadWorkspaceCwd(thread);
    const identityProject = yield* ctx.resolveThreadWorkspaceProject(thread);
    const bindingResult = yield* providerUsageRecoveryBindingKey({
      provider: recovery.provider,
      instanceId: recovery.providerInstanceId,
      ...(workingDirectory ? { workingDirectory } : {}),
      ...(identityProject?.workspaceRoot ? { projectRoot: identityProject.workspaceRoot } : {}),
    }).pipe(
      Effect.provideService(ServerConfig, ctx.serverConfig),
      Effect.provideService(ServerSettingsService, ctx.serverSettings),
      Effect.timeoutOption(ctx.usageLimitBindingReadTimeout),
      Effect.catch(() => Effect.succeed(Option.none())),
    );
    const settings = yield* ctx.serverSettings.getSettings;
    if (
      !settings.autoResumeAfterUsageLimits ||
      settings.usageLimitRecoveryEpoch !== recovery.policyEpoch ||
      (Option.isSome(bindingResult) && bindingResult.value !== recovery.bindingKey) ||
      thread.archivedAt != null ||
      thread.settledAt != null ||
      thread.modelSelection.provider !== recovery.provider ||
      (thread.modelSelection.instanceId ?? thread.modelSelection.provider) !==
        recovery.providerInstanceId ||
      thread.modelSelection.model !== recovery.model ||
      thread.interactionMode === "plan"
    ) {
      yield* cancel();
      return;
    }
    if (Option.isNone(bindingResult)) {
      yield* ctx.orchestrationEngine.dispatch({
        type: "thread.usage-limit.defer",
        commandId: serverCommandId("usage-limit-binding-retry"),
        threadId: thread.id,
        recoveryId: recovery.id,
        createdAt: new Date().toISOString(),
      });
      return;
    }
    const pending = yield* ctx.pendingInteractions.getPendingCountsByThreadId({
      threadId: thread.id,
    });
    if (
      pending.pendingApprovalCount > 0 ||
      pending.pendingUserInputCount > 0 ||
      thread.claudeCacheReview != null ||
      (yield* ctx.hasLiveProviderTurn(thread.id))
    ) {
      yield* ctx.orchestrationEngine.dispatch({
        type: "thread.usage-limit.defer",
        commandId: serverCommandId("usage-limit-defer"),
        threadId: thread.id,
        recoveryId: recovery.id,
        createdAt: new Date().toISOString(),
      });
      return;
    }
    yield* drainQueuedTurnsForSession(thread.id);
    if (yield* hasPendingQueuedTurnForSession(thread.id)) {
      yield* ctx.orchestrationEngine.dispatch({
        type: "thread.usage-limit.finish",
        commandId: serverCommandId("usage-limit-user-queue"),
        threadId: thread.id,
        recoveryId: recovery.id,
        turnId: recovery.turnId,
        createdAt: new Date().toISOString(),
      });
      return;
    }
    const latest = (yield* ctx.orchestrationEngine.getReadModel()).threads.find(
      (entry) => entry.id === thread.id,
    );
    if (latest?.usageLimitRecovery?.id !== recovery.id) return;
    // Persist the pending start before native acceptance: an ACK can precede
    // turn.started, and boot must still recognize that accepted recovery as orphaned.
    const startSession = deriveTurnStartSession({
      threadId: thread.id,
      currentSession: thread.session,
      providerName: recovery.provider as ProviderKind,
      providerInstanceId: recovery.providerInstanceId,
      requestedRuntimeMode: thread.runtimeMode,
      requestedAt: event.payload.createdAt,
    });
    const settleOwnedStarting = (status: "error" | "interrupted", detail: string | null) =>
      Effect.gen(function* () {
        if (!startSession) return;
        const current = yield* ctx.resolveThreadShell(thread.id);
        if (
          current?.session?.status !== "starting" ||
          current.session.updatedAt !== startSession.updatedAt
        )
          return;
        yield* ctx.setThreadSession({
          threadId: thread.id,
          expectedSession: { status: "starting", updatedAt: startSession.updatedAt },
          session: {
            ...current.session,
            status,
            activeTurnId: null,
            lastError: detail,
            updatedAt: new Date().toISOString(),
          },
          createdAt: new Date().toISOString(),
        });
      });
    if (startSession)
      yield* ctx.setThreadSession({
        threadId: thread.id,
        session: startSession,
        createdAt: event.payload.createdAt,
      });
    const admitted = (yield* ctx.orchestrationEngine.getReadModel()).threads.find(
      (entry) => entry.id === thread.id,
    );
    if (admitted?.usageLimitRecovery?.id !== recovery.id) {
      if (startSession && thread.session)
        yield* ctx
          .setThreadSession({
            threadId: thread.id,
            expectedSession: { status: startSession.status, updatedAt: startSession.updatedAt },
            session: { ...thread.session, updatedAt: new Date().toISOString() },
            createdAt: new Date().toISOString(),
          })
          .pipe(Effect.ignore);
      return;
    }
    const started = yield* turnDispatch
      .dispatchTurnForThread({
        threadId: thread.id,
        sourceEventSequence: event.sequence,
        messageId: MessageId.makeUnsafe(`usage-limit:${recovery.id}`),
        messageText:
          "I hit my usage limit while you were working, but it has reset now. Please continue from where you left off. " +
          "Check the conversation and current workspace state, verify whether pending operations already completed before repeating them, and preserve pending approvals and user decisions.",
        dispatchOrigin: "automation",
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        dispatchMode: "queue",
        turnKind: "goal-continuation",
        usageLimitRecovery: recovery,
        createdAt: event.payload.createdAt,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            if (
              !Cause.hasInterruptsOnly(cause) &&
              classifyProviderAttemptOutcome(Exit.failCause(cause))._tag !== "safe_retry"
            ) {
              yield* settleOwnedStarting("error", Cause.pretty(cause));
              yield* cancel();
            }
            return yield* Effect.failCause(cause);
          }),
        ),
      );
    if (!started) {
      yield* settleOwnedStarting("interrupted", null);
      yield* cancel();
      return;
    }
    const cancelAcceptedTurn = Effect.gen(function* () {
      yield* ctx.orchestrationEngine.dispatch({
        type: "thread.usage-limit.cancel-turn",
        commandId: serverCommandId("usage-limit-cancel-accepted"),
        threadId: thread.id,
        recoveryId: recovery.id,
        sourceTurnId: recovery.turnId,
        turnId: started.turnId,
        createdAt: new Date().toISOString(),
      });
      yield* controlsAndEdits.interruptProviderTurn({
        controlRequestId: turnStartKeyForEvent(event),
        preserveQueuedWork: true,
        threadId: thread.id,
        turnId: started.turnId,
        createdAt: new Date().toISOString(),
      });
      const remainingRuntime = (yield* ctx.providerService.listSessions()).find(
        (session) => session.threadId === thread.id,
      );
      if (!hasLiveProviderWork(remainingRuntime)) yield* settleOwnedStarting("interrupted", null);
    });
    const after = (yield* ctx.orchestrationEngine.getReadModel()).threads.find(
      (entry) => entry.id === thread.id,
    );
    const currentSettings = yield* ctx.serverSettings.getSettings;
    if (
      after?.usageLimitRecovery?.id !== recovery.id ||
      !currentSettings.autoResumeAfterUsageLimits ||
      currentSettings.usageLimitRecoveryEpoch !== recovery.policyEpoch
    ) {
      yield* cancelAcceptedTurn;
    } else {
      yield* ctx.orchestrationEngine.dispatch({
        type: "thread.usage-limit.started",
        commandId: serverCommandId("usage-limit-started"),
        threadId: thread.id,
        recoveryId: recovery.id,
        turnId: started.turnId,
        createdAt: new Date().toISOString(),
      });
      const recorded = (yield* ctx.orchestrationEngine.getReadModel()).threads.find(
        (entry) => entry.id === thread.id,
      );
      if (recorded?.usageLimitRecovery?.id !== recovery.id) yield* cancelAcceptedTurn;
    }
  });

  // Target is picked here under the session lease since the decider lacks the linked transcript; a stale request does nothing.
  const processManualResume = Effect.fnUntraced(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.goal-continuation-requested" }>,
  ) {
    const threadId = event.payload.threadId;
    const messageId = MessageId.makeUnsafe(`${TURN_RESUME_MESSAGE_ID_PREFIX}${event.eventId}`);
    const thread = yield* ctx.resolveThreadShell(threadId);
    if (
      !thread ||
      thread.archivedAt != null ||
      thread.claudeCacheReview != null ||
      thread.usageLimitRecovery != null ||
      (event.payload.sourceTurnId !== undefined &&
        thread.latestTurn?.turnId !== event.payload.sourceTurnId)
    ) {
      return;
    }
    const pendingInteractionCounts = yield* ctx.pendingInteractions.getPendingCountsByThreadId({
      threadId,
    });
    const pendingStart =
      thread.session?.status === "starting"
        ? yield* ctx.projectionTurns.getPendingTurnStartByThreadId({ threadId })
        : Option.none();
    if (
      pendingInteractionCounts.pendingApprovalCount > 0 ||
      pendingInteractionCounts.pendingUserInputCount > 0 ||
      (thread.session?.status === "starting" &&
        Option.getOrUndefined(pendingStart)?.messageId !== messageId) ||
      thread.session?.status === "running" ||
      (yield* ctx.hasLiveProviderTurn(threadId))
    ) {
      return;
    }
    yield* drainQueuedTurnsForSession(threadId);
    if (yield* hasPendingQueuedTurnForSession(threadId)) {
      return;
    }
    const detail = yield* ctx.projectionSnapshotQuery.getThreadDetailSnapshotById(threadId);
    if (Option.isNone(detail)) {
      return;
    }
    const target = resolveTurnResumeTarget(detail.value.thread);
    if (target === null) {
      return;
    }
    if (target.kind === "resend") {
      // Re-request the turn for the stored message so the normal send path delivers and links it; no resend, no new message.
      const message = detail.value.thread.messages.find(
        (candidate) => candidate.id === target.messageId,
      );
      const original = yield* ctx.orchestrationEngine
        .readThreadEventsThrough(threadId, 0, event.sequence, [
          "thread.turn-start-requested",
          "thread.turn-queued",
        ])
        .pipe(
          Stream.filter(
            (candidate) =>
              (candidate.type === "thread.turn-start-requested" ||
                candidate.type === "thread.turn-queued") &&
              candidate.payload.messageId === target.messageId,
          ),
          Stream.runLast,
          Effect.map((last) =>
            Option.isSome(last) &&
            (last.value.type === "thread.turn-start-requested" ||
              last.value.type === "thread.turn-queued")
              ? last.value.payload
              : undefined,
          ),
        );
      // Computer access needs the resumer's current generation (Stop bumps it) so a stale grant cannot revive control.
      const originalComputerMode = original?.computerControlMode ?? "off";
      const consentGeneration = event.payload.resumeComputerControlGeneration;
      const computerFields =
        originalComputerMode !== "off" && consentGeneration !== undefined
          ? {
              enableComputerControl: true,
              computerControlMode: originalComputerMode,
              computerControlGeneration: consentGeneration,
            }
          : {};
      yield* ctx.orchestrationEngine
        .dispatch({
          type: "thread.turn.dispatch-queued",
          // Keyed by session state so a doubled Resume hits the same command id and is dropped; a later retry gets a new id.
          commandId: CommandId.makeUnsafe(
            `server:turn-resume-resend:${threadId}:${target.messageId}:${thread.session?.updatedAt ?? "none"}`,
          ),
          threadId,
          messageId: target.messageId,
          ...computerFields,
          ...(original?.sourceProposedPlan !== undefined
            ? { sourceProposedPlan: original.sourceProposedPlan }
            : {}),
          ...(original?.reviewTarget !== undefined ? { reviewTarget: original.reviewTarget } : {}),
          ...(original?.assistantDeliveryMode !== undefined
            ? { assistantDeliveryMode: original.assistantDeliveryMode }
            : {}),
          dispatchMode: "queue",
          dispatchOrigin: original?.dispatchOrigin ?? message?.dispatchOrigin ?? "user",
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          createdAt: event.payload.createdAt,
        })
        .pipe(Effect.catchTag("OrchestrationCommandIdentityCollisionError", () => Effect.void));
      return;
    }
    const createdAt = event.payload.createdAt;
    const providerName = thread.session?.providerName ?? thread.modelSelection.provider;
    const turnStartSession = deriveTurnStartSession({
      threadId,
      currentSession: thread.session,
      providerName,
      providerInstanceId:
        thread.session?.providerInstanceId ?? thread.modelSelection.instanceId ?? providerName,
      requestedRuntimeMode: thread.runtimeMode,
      requestedAt: createdAt,
    });
    if (turnStartSession !== null) {
      yield* ctx.setThreadSession({
        threadId,
        session: turnStartSession,
        pendingResumeMessageId: messageId,
        createdAt,
      });
    }
    yield* turnDispatch
      .dispatchTurnForThread({
        threadId,
        sourceEventSequence: event.sequence,
        messageId,
        messageText: event.payload.resumePrompt ?? TURN_RESUME_INPUT,
        dispatchOrigin: "user",
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        dispatchMode: "queue",
        turnKind: "goal-continuation",
        createdAt,
      })
      .pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
          const outcome = classifyProviderAttemptOutcome(Exit.failCause(cause));
          if (outcome._tag === "safe_retry") return Effect.failCause(cause);
          const detail = Cause.pretty(cause);
          const session = turnStartSession ?? thread.session;
          return ctx
            .appendProviderFailureActivity({
              threadId,
              kind: "provider.turn.start.failed",
              summary: "Resume failed",
              detail,
              turnId: null,
              createdAt,
              ...(outcome._tag === "uncertain" ? { settlementStatus: "uncertain" } : {}),
            })
            .pipe(
              Effect.ignore,
              Effect.andThen(
                session?.status === "starting"
                  ? ctx
                      .setThreadSessionError({
                        threadId,
                        runtimeMode: thread.runtimeMode,
                        expectedSession: session,
                        detail,
                        createdAt,
                      })
                      .pipe(Effect.ignore)
                  : Effect.void,
              ),
              Effect.andThen(Effect.failCause(cause)),
            );
        }),
      );
  });

  const processGoalContinuationRequested = (
    event: Extract<ProviderIntentEvent, { type: "thread.goal-continuation-requested" }>,
  ) =>
    ctx.withProviderSessionLease(
      event.payload.threadId,
      Effect.gen(function* () {
        if (event.payload.usageLimitRecovery) {
          yield* processUsageLimitContinuation(event);
          return;
        }
        if (event.payload.trigger === "manual-resume") {
          yield* processManualResume(event);
          return;
        }
        const thread = yield* ctx.resolveThreadShell(event.payload.threadId);
        if (
          !canContinueGoalPursuit(thread, event.payload.goalStartedAt) ||
          thread.claudeCacheReview != null
        ) {
          ctx.blockedGoalContinuations.delete(event.payload.threadId);
          return;
        }

        const pendingInteractionCounts = yield* ctx.pendingInteractions.getPendingCountsByThreadId({
          threadId: thread.id,
        });
        if (
          pendingInteractionCounts.pendingApprovalCount > 0 ||
          pendingInteractionCounts.pendingUserInputCount > 0 ||
          (yield* ctx.hasLiveProviderTurn(thread.id))
        ) {
          yield* deferGoalContinuation(event);
          return;
        }

        yield* drainQueuedTurnsForSession(thread.id);
        if (yield* hasPendingQueuedTurnForSession(thread.id)) {
          yield* deferGoalContinuation(event);
          return;
        }

        ctx.blockedGoalContinuations.delete(thread.id);

        const createdAt = event.payload.createdAt;
        const providerName = thread.session?.providerName ?? thread.modelSelection.provider;
        const turnStartSession = deriveTurnStartSession({
          threadId: thread.id,
          currentSession: thread.session,
          providerName,
          providerInstanceId:
            thread.session?.providerInstanceId ?? thread.modelSelection.instanceId ?? providerName,
          requestedRuntimeMode: thread.runtimeMode,
          requestedAt: createdAt,
        });
        if (turnStartSession !== null) {
          yield* ctx.setThreadSession({
            threadId: thread.id,
            session: turnStartSession,
            createdAt,
          });
        }

        const startedTurn = yield* turnDispatch
          .dispatchTurnForThread({
            threadId: thread.id,
            sourceEventSequence: event.sequence,
            messageId: MessageId.makeUnsafe(`goal-continuation:${event.eventId}`),
            messageText: buildGoalContinuationInput(),
            dispatchOrigin: "automation",
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            dispatchMode: "queue",
            turnKind: "goal-continuation",
            createdAt,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.gen(function* () {
                    const detail = Cause.pretty(cause);
                    yield* ctx.appendProviderFailureActivity({
                      threadId: thread.id,
                      kind: "provider.turn.start.failed",
                      summary: "Goal continuation failed",
                      detail,
                      turnId: null,
                      createdAt,
                    });
                    yield* ctx.setThreadSessionError({
                      threadId: thread.id,
                      runtimeMode: thread.runtimeMode,
                      detail,
                      createdAt,
                    });
                    yield* ctx.pauseActiveThreadGoal({
                      threadId: thread.id,
                      expectedGoalStartedAt: event.payload.goalStartedAt,
                    });
                  }),
            ),
          );
        const latestThread = (yield* ctx.orchestrationEngine.getReadModel()).threads.find(
          (candidate) => candidate.id === thread.id,
        );
        // Stop or pause can commit while dispatch awaits acceptance; fence the accepted turn so it cannot escape the racing interrupt.
        if (startedTurn && !canContinueGoalPursuit(latestThread, event.payload.goalStartedAt)) {
          yield* controlsAndEdits.interruptProviderTurn({
            controlRequestId: turnStartKeyForEvent(event),
            preserveQueuedWork: true,
            threadId: thread.id,
            turnId: startedTurn.turnId,
            createdAt: new Date().toISOString(),
          });
        }
      }),
    );

  const observeStaleClaudeResumeTerminal = Effect.fnUntraced(function* (
    event: ProviderQueueDrainEvent,
  ) {
    if (
      event.type !== "turn.completed" ||
      event.payload.state !== "failed" ||
      event.provider !== "claudeAgent" ||
      !isStaleClaudeResumeError(event.payload.errorMessage)
    ) {
      return;
    }
    // A stale Claude --resume id only fails asynchronously, past sendTurn's retry; drop the cursor and mark the thread for transcript bootstrap.
    yield* ctx
      .clearStaleProviderResumeState({
        threadId: event.threadId,
        cause: new ProviderAdapterRequestError({
          provider: event.provider,
          method: "turn",
          detail: event.payload.errorMessage ?? "",
        }),
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("provider command reactor could not clear stale claude resume state", {
            threadId: event.threadId,
            error: String(error),
          }),
        ),
      );
    ctx.freshSessionContextBootstrapThreadIds.add(event.threadId);
  });

  const processQueueDrainEvent = Effect.fnUntraced(function* (event: ProviderQueueDrainEvent) {
    yield* claudeCache.processClaudeCompactionTerminal(event);
    yield* contextLifecycle.observePendingContextBootstrapTerminalEvent(event);
    yield* observeStaleClaudeResumeTerminal(event);
    const sessionThreadId =
      (yield* ctx.resolveProviderSessionThread(event.threadId))?.id ?? event.threadId;
    const reservation = ctx.pendingQueuedDispatchBySessionThread.get(sessionThreadId);
    if (reservation) {
      if (event.turnId === undefined) {
        // Some adapters abort a stopped turn without an id; their live state is authoritative, so release the reservation unless a turn is live.
        if (yield* ctx.hasLiveProviderTurn(event.threadId)) {
          return;
        }
        ctx.pendingQueuedDispatchBySessionThread.delete(sessionThreadId);
      } else if (reservation.releaseOnTurnId === undefined) {
        const terminalTurnIds = reservation.pendingTerminalTurnIds ?? new Set<TurnId>();
        terminalTurnIds.add(event.turnId);
        reservation.pendingTerminalTurnIds = terminalTurnIds;
        return;
      } else if (reservation.releaseOnTurnId !== event.turnId) {
        return;
      } else {
        ctx.pendingQueuedDispatchBySessionThread.delete(sessionThreadId);
      }
    }
    if (
      event.type === "turn.completed" &&
      event.payload.state === "failed" &&
      event.payload.usageLimit !== undefined
    ) {
      const current = (yield* ctx.orchestrationEngine.getReadModel()).threads.find(
        (entry) => entry.id === event.threadId,
      );
      // Raw subscribers run ahead of ingestion; only the committed terminal projection decides whether a wait is armed.
      if (
        current?.usageLimitRecoverySource != null &&
        !(
          current.latestTurn?.turnId === event.turnId &&
          current.latestTurn?.state === "error" &&
          current.session?.status === "error" &&
          current.session.activeTurnId === null
        )
      )
        return;
    }
    // Child subagent threads share the parent session and terminal events carry the owner id, so drain every bound queue.
    yield* drainQueuedTurnsForSession(event.threadId);
  });

  const recoverQueuedTurnPromotionsForThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const thread = yield* ctx.resolveThreadShell(threadId);
    if (!thread || (yield* ctx.resolveDeliverySessionThread(threadId)) === null) {
      yield* ctx.settleUnavailableProviderThread(threadId);
      return;
    }
    if (yield* ctx.hasLiveProviderTurn(threadId)) {
      return;
    }
    yield* drainQueuedTurnsForThread(threadId);
  });

  const recoverQueuedTurnPromotions = Effect.gen(function* () {
    yield* Effect.forEach(yield* ctx.queuedTurnPromotions.listPendingThreadIds, (rawThreadId) =>
      recoverQueuedTurnPromotionsForThread(ThreadId.makeUnsafe(rawThreadId)),
    );
  });

  const recoverActiveThreadGoals = Effect.gen(function* () {
    const snapshot = yield* ctx.orchestrationEngine.getReadModel();
    yield* Effect.forEach(
      snapshot.threads.filter(
        (thread) =>
          thread.deletedAt == null &&
          thread.archivedAt == null &&
          !isExpiredSidechat(thread) &&
          thread.parentThreadId == null &&
          Boolean(activeThreadGoal(thread)?.trim()) &&
          thread.goalPausedAt == null,
      ),
      (thread) =>
        ctx.orchestrationEngine.dispatch({
          type: "thread.goal.continue",
          commandId: serverCommandId("goal-startup-recovery"),
          threadId: thread.id,
          goalStartedAt: thread.goalStartedAt ?? null,
          trigger: "startup-recovery",
          createdAt: new Date().toISOString(),
        }),
      { discard: true },
    );
  });

  return {
    drainQueuedTurnsForThread,
    drainQueuedTurnsForSession,
    scheduleBlockedGoalContinuationRetry,
    runBlockedGoalContinuationRetries,
    processGoalContinuationRequested,
    processQueueDrainEvent,
    recoverQueuedTurnPromotionsForThread,
    recoverQueuedTurnPromotions,
    recoverActiveThreadGoals,
  };
}

export type QueueAndGoals = ReturnType<typeof createQueueAndGoals>;
