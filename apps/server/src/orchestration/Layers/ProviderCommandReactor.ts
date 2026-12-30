import { type OrchestrationRegenerateThreadTitleResult, type ThreadId } from "@qooqi/contracts";
import { isUsableGeneratedThreadTitle } from "@qooqi/shared/chatThreads";
import { buildThreadTitleConversationContext } from "@qooqi/shared/chatThreads";
import { providerStartOptionsFromServerSettings } from "@qooqi/shared/serverSettings";
import { Deferred, Duration, Effect, Layer, Option, Stream } from "effect";

import { TextGenerationError } from "../../git/Errors.ts";
import { OrchestrationEventDeliveryRepositoryLive } from "../../persistence/Layers/OrchestrationEventDeliveries.ts";
import { ProjectionPendingInteractionRepositoryLive } from "../../persistence/Layers/ProjectionPendingInteractions.ts";
import { ProjectionThreadActivityRepositoryLive } from "../../persistence/Layers/ProjectionThreadActivities.ts";
import { ProjectionThreadMessageRepositoryLive } from "../../persistence/Layers/ProjectionThreadMessages.ts";
import { ProjectionTurnRepositoryLive } from "../../persistence/Layers/ProjectionTurns.ts";
import { ProviderRuntimeEventRepositoryLive } from "../../persistence/Layers/ProviderRuntimeEvents.ts";
import { QueuedTurnPromotionRepositoryLive } from "../../persistence/Layers/QueuedTurnPromotions.ts";
import { PROVIDER_COMMAND_REACTOR_CONSUMER } from "../../persistence/Services/OrchestrationEventDeliveries.ts";
import {
  ProviderCommandReactor,
  type ProviderCommandReactorShape,
} from "../Services/ProviderCommandReactor.ts";
import {
  GATEWAY_OPERATION_COMPLETION_NEGATIVE_CACHE_TTL,
  GATEWAY_OPERATION_COMPLETION_WAIT_TIMEOUT,
  PROVIDER_CACHE_RESPONSE_TIMEOUT,
  PROVIDER_COMMAND_CLAIM_EXPIRED_DETAIL,
  PROVIDER_COMMAND_EVENT_TIMEOUT,
  PROVIDER_COMMAND_LEASE_ACQUIRE_TIMEOUT,
  ProviderCommandReactorConfig,
  type ProviderCommandClaimSnapshot,
  type ProviderCommandReactorLiveOptions,
  USAGE_LIMIT_BINDING_READ_TIMEOUT,
  awaitInflightClaimSettlement,
  classifyProviderAttemptOutcome,
  hasBoundProviderSession,
  isExpiredInterruptClaimBlocker,
  isExpiredSendClaimBlocker,
  isSafeLegacyProviderBlocker,
  normalizeSkillMentionTextForProvider,
  resolvePreTurnBaselineTimeoutMs,
  serverCommandId,
} from "./providerCommandReactor/classify.ts";
import { createClaudeCache } from "./providerCommandReactor/claudeCache.ts";
import { createReactorContext } from "./providerCommandReactor/context.ts";
import { createContextLifecycle } from "./providerCommandReactor/contextLifecycle.ts";
import { createControlsAndEdits } from "./providerCommandReactor/controlsAndEdits.ts";
import { createIntentSource } from "./providerCommandReactor/intentSource.ts";
import { createQueueAndGoals } from "./providerCommandReactor/queueAndGoals.ts";
import { createSessionEnsure } from "./providerCommandReactor/sessionEnsure.ts";
import { createTurnDispatch } from "./providerCommandReactor/turnDispatch.ts";
import { createTurnDispatchPrompt } from "./providerCommandReactor/turnDispatchPrompt.ts";

export {
  PROVIDER_COMMAND_CLAIM_EXPIRED_DETAIL,
  type ProviderCommandClaimSnapshot,
  type ProviderCommandReactorLiveOptions,
  awaitInflightClaimSettlement,
  classifyProviderAttemptOutcome,
  hasBoundProviderSession,
  isExpiredInterruptClaimBlocker,
  isExpiredSendClaimBlocker,
  isSafeLegacyProviderBlocker,
  normalizeSkillMentionTextForProvider,
  resolvePreTurnBaselineTimeoutMs,
};

const make = Effect.gen(function* () {
  const ctx = yield* createReactorContext;
  const contextLifecycle = createContextLifecycle(ctx);
  const sessionEnsure = createSessionEnsure(ctx, contextLifecycle);
  const claudeCache = createClaudeCache(ctx, sessionEnsure);
  const controlsAndEdits = createControlsAndEdits(ctx, sessionEnsure);
  const turnDispatchPrompt = createTurnDispatchPrompt(ctx, contextLifecycle, sessionEnsure);
  const turnDispatch = yield* createTurnDispatch(ctx, controlsAndEdits, turnDispatchPrompt);
  const queueAndGoals = createQueueAndGoals(
    ctx,
    contextLifecycle,
    claudeCache,
    controlsAndEdits,
    turnDispatch,
  );
  claudeCache.bindTurnAndQueueHandlers({
    drainQueuedTurnsForSession: queueAndGoals.drainQueuedTurnsForSession,
    processTurnStartRequestedWithoutLease: turnDispatch.processTurnStartRequestedWithoutLease,
  });
  turnDispatch.bindQueueHandlers({
    drainQueuedTurnsForSession: queueAndGoals.drainQueuedTurnsForSession,
    scheduleBlockedGoalContinuationRetry: queueAndGoals.scheduleBlockedGoalContinuationRetry,
  });
  const intentSource = createIntentSource(
    ctx,
    claudeCache,
    controlsAndEdits,
    turnDispatch,
    queueAndGoals,
  );

  const start = ctx.seedThreadModelSelections.pipe(
    Effect.andThen(
      Effect.all([
        intentSource.startProviderIntentSource.pipe(
          Effect.andThen(
            claudeCache.recoverClaudeCompactions.pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  claudeCache.finishClaudeCompactionStartupRecovery();
                }),
              ),
            ),
          ),
          Effect.andThen(queueAndGoals.recoverQueuedTurnPromotions),
          Effect.andThen(queueAndGoals.recoverActiveThreadGoals),
        ),
        Stream.runForEach(ctx.providerService.streamEvents, (event) => {
          if (event.type !== "turn.completed" && event.type !== "turn.aborted") {
            return Effect.void;
          }
          return intentSource.processQueueDrainEventSafely(event);
        }).pipe(Effect.forkScoped),
        queueAndGoals.runBlockedGoalContinuationRetries.pipe(Effect.forkScoped),
        contextLifecycle.runProviderContextLifecycleActivityRetries.pipe(Effect.forkScoped),
      ]).pipe(Effect.asVoid),
    ),
    Effect.orDie,
  ) as ProviderCommandReactorShape["start"];

  const drain: ProviderCommandReactorShape["drain"] = Effect.gen(function* () {
    while (true) {
      const targetSequence = yield* ctx.orchestrationEngine.getEventHighWaterSequence;
      const consumerState = yield* ctx.deliveryRepository.getConsumerState(
        PROVIDER_COMMAND_REACTOR_CONSUMER,
      );
      if (
        ctx.pendingClaudeCacheResponses.size === 0 &&
        Option.isSome(consumerState) &&
        consumerState.value.lastAckedSequence >= targetSequence
      ) {
        return;
      }
      yield* Effect.sleep(Duration.millis(5));
    }
  }).pipe(Effect.orDie);

  const listBlockingDeliveries: ProviderCommandReactorShape["listBlockingDeliveries"] = (input) =>
    ctx.deliveryRepository.listBlockingDeliveries({
      consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
      ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
      limit: Math.max(1, Math.min(100, input.limit)),
    });

  const reconcileDelivery: ProviderCommandReactorShape["reconcileDelivery"] = (input) =>
    Effect.suspend(() => {
      const runtime = ctx.getReconcileDeliveryRuntime();
      return runtime === undefined
        ? Effect.fail(new Error("Provider delivery reconciliation is not ready"))
        : runtime(input);
    });

  const generateConversationTitle: ProviderCommandReactorShape["regenerateThreadTitle"] = (input) =>
    Effect.gen(function* () {
      const expectedTitleSequence = yield* ctx.orchestrationEngine.getThreadTitleHighWaterSequence(
        input.threadId,
      );
      const thread = yield* ctx.resolveThread(input.threadId);
      if (!thread || thread.deletedAt != null || thread.archivedAt != null) {
        return yield* Effect.fail(new Error("Thread is unavailable."));
      }
      const context = buildThreadTitleConversationContext(thread.messages);
      if (!context) {
        return { status: "no-context", title: null };
      }

      const expectedTitle =
        (yield* ctx.orchestrationEngine.getReadModel()).threads.find(
          (candidate) => candidate.id === input.threadId,
        )?.title ?? thread.title;
      const cwd = yield* ctx.resolveProjectedThreadWorkspaceCwd(thread);
      const settings = yield* ctx.serverSettings.getSettings;
      const textGenerationInput = yield* ctx.resolveThreadTextGenerationInput({
        threadId: input.threadId,
        providerOptions: providerStartOptionsFromServerSettings(settings),
        useConfiguredFallback: true,
      });
      if (!textGenerationInput) {
        return yield* new TextGenerationError({
          operation: "generateThreadTitle",
          detail: "No enabled text-generation provider is available for this thread.",
        });
      }

      const generated = yield* ctx.textGeneration.generateThreadTitle({
        cwd: cwd ?? process.cwd(),
        message: context,
        context: "conversation",
        maxWords: settings.threadTitleMaxWords,
        modelSelection: textGenerationInput.modelSelection,
        ...(textGenerationInput.providerOptions
          ? { providerOptions: textGenerationInput.providerOptions }
          : {}),
      });
      if (!isUsableGeneratedThreadTitle(generated.title)) {
        return yield* new TextGenerationError({
          operation: "generateThreadTitle",
          detail: "The generated thread title was empty or generic.",
        });
      }
      if (generated.title === expectedTitle) {
        const currentTitleSequence = yield* ctx.orchestrationEngine.getThreadTitleHighWaterSequence(
          input.threadId,
        );
        const currentThread = (yield* ctx.orchestrationEngine.getReadModel()).threads.find(
          (candidate) => candidate.id === input.threadId,
        );
        const titleIsCurrent =
          currentTitleSequence === expectedTitleSequence && currentThread?.title === expectedTitle;
        return titleIsCurrent
          ? { status: "unchanged", title: expectedTitle }
          : { status: "stale", title: null };
      }

      const updated = yield* ctx.orchestrationEngine
        .dispatch({
          type: "thread.meta.update",
          commandId: serverCommandId("thread-title-regenerate"),
          threadId: input.threadId,
          title: generated.title,
          expectedTitleSequence,
        })
        .pipe(
          Effect.as(true),
          Effect.catch((error) => {
            if (
              error._tag === "OrchestrationCommandInvariantError" &&
              error.commandType === "thread.meta.update"
            ) {
              return Effect.succeed(false);
            }
            return Effect.fail(error);
          }),
        );
      return updated
        ? { status: "renamed", title: generated.title }
        : { status: "stale", title: null };
    });

  const pendingTitleGenerations = new Map<
    ThreadId,
    Deferred.Deferred<OrchestrationRegenerateThreadTitleResult, unknown>
  >();
  const regenerateThreadTitle: ProviderCommandReactorShape["regenerateThreadTitle"] = (input) =>
    Effect.suspend(() => {
      const pending = pendingTitleGenerations.get(input.threadId);
      if (pending) return Deferred.await(pending);
      const result = Deferred.makeUnsafe<OrchestrationRegenerateThreadTitleResult, unknown>();
      pendingTitleGenerations.set(input.threadId, result);
      return generateConversationTitle(input).pipe(
        Effect.onExit((exit) => Deferred.done(result, exit)),
        Effect.ensuring(Effect.sync(() => pendingTitleGenerations.delete(input.threadId))),
      );
    });

  return {
    start,
    drain,
    withRestartOrphanedThread: ctx.withRestartOrphanedThread,
    listBlockingDeliveries,
    reconcileDelivery,
    regenerateThreadTitle,
  } satisfies ProviderCommandReactorShape;
});

export const makeProviderCommandReactorLive = (options?: ProviderCommandReactorLiveOptions) => {
  const preTurnBaselineTimeout =
    options?.preTurnBaselineTimeout ?? Duration.millis(resolvePreTurnBaselineTimeoutMs());
  const cacheResponseTimeout = options?.cacheResponseTimeout ?? PROVIDER_CACHE_RESPONSE_TIMEOUT;
  const usageLimitBindingReadTimeout =
    options?.usageLimitBindingReadTimeout ?? USAGE_LIMIT_BINDING_READ_TIMEOUT;
  const gatewayOperationCompletionWaitTimeout =
    options?.gatewayOperationCompletionWaitTimeout ?? GATEWAY_OPERATION_COMPLETION_WAIT_TIMEOUT;
  const gatewayOperationCompletionNegativeCacheTtl =
    options?.gatewayOperationCompletionNegativeCacheTtl ??
    GATEWAY_OPERATION_COMPLETION_NEGATIVE_CACHE_TTL;
  for (const [name, duration] of Object.entries({
    preTurnBaselineTimeout,
    cacheResponseTimeout,
    usageLimitBindingReadTimeout,
    gatewayOperationCompletionWaitTimeout,
    gatewayOperationCompletionNegativeCacheTtl,
  })) {
    const timeoutMs = Duration.toMillis(duration);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError(`${name} must be positive and finite.`);
    }
  }
  return Layer.effect(ProviderCommandReactor, make).pipe(
    Layer.provide(ProjectionThreadActivityRepositoryLive),
    Layer.provide(ProjectionThreadMessageRepositoryLive),
    Layer.provideMerge(ProjectionTurnRepositoryLive),
    Layer.provide(
      Layer.succeed(ProviderCommandReactorConfig, {
        commandEventTimeout: options?.commandEventTimeout ?? PROVIDER_COMMAND_EVENT_TIMEOUT,
        commandLeaseAcquireTimeout:
          options?.commandLeaseAcquireTimeout ?? PROVIDER_COMMAND_LEASE_ACQUIRE_TIMEOUT,
        preTurnBaselineTimeout,
        cacheResponseTimeout,
        usageLimitBindingReadTimeout,
        gatewayOperationCompletionWaitTimeout,
        gatewayOperationCompletionNegativeCacheTtl,
      }),
    ),
    Layer.provideMerge(OrchestrationEventDeliveryRepositoryLive),
    Layer.provideMerge(QueuedTurnPromotionRepositoryLive),
    Layer.provideMerge(ProjectionPendingInteractionRepositoryLive),
    Layer.provideMerge(ProviderRuntimeEventRepositoryLive),
  );
};

export const ProviderCommandReactorLive = makeProviderCommandReactorLive();
