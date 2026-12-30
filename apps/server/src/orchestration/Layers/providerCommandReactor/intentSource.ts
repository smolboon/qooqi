import {
  CHECKPOINT_REVERT_FAILED_ACTIVITY_KIND,
  CommandId,
  type OrchestrationEvent,
  ThreadId,
} from "@qooqi/contracts";
import { makeKeyedDrainableWorker } from "@qooqi/shared/KeyedDrainableWorker";
import {
  mergeProviderStartOptions,
  providerStartOptionsFromInstance,
  resolveProviderInstance,
} from "@qooqi/shared/providerInstances";
import { providerStartOptionsFromServerSettings } from "@qooqi/shared/serverSettings";
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Option,
  Queue,
  type Scope,
  Semaphore,
  Stream,
} from "effect";

import {
  PROVIDER_COMMAND_REACTOR_CONSUMER,
  providerThreadProcessedConsumerName,
} from "../../../persistence/Services/OrchestrationEventDeliveries.ts";
import { activeThreadGoal } from "../../../provider/goalMode.ts";
import {
  isClaimedProviderIntent,
  isProviderIntentEvent,
  isProviderSideEffectIntent,
  isQuarantineExemptProviderIntent,
  type ProviderIntentEvent,
} from "../../providerIntentClassification.ts";
import { isExpiredSidechat } from "../../sidechatLifecycle.ts";
import type { ClaudeCache } from "./claudeCache.ts";
import {
  type ProviderQueueDrainEvent,
  isClaudeCompactionCancellationEvent,
  providerIntentEventTypes,
  readProviderHandoff,
} from "./classify.ts";
import type { ReactorContext } from "./context.ts";
import type { ControlsAndEdits } from "./controlsAndEdits.ts";
import { type DeliveryLaneHost, createDeliveryRecoveryRuntime } from "./deliveryRecovery.ts";
import type { QueueAndGoals } from "./queueAndGoals.ts";
import type { TurnDispatch } from "./turnDispatch.ts";

interface ProviderSourceRange {
  readonly threadId: string;
  readonly providerOwnerThreadId: string;
  firstUnsettledSequence: number;
  latestFence: number;
  head: { readonly sequence: number; readonly priority: number } | undefined;
}

interface ProviderSourceLane {
  readonly ownerThreadId: string;
  readonly ranges: Map<string, ProviderSourceRange>;
  priority: number;
  reschedule: boolean;
}

function intentPriority(event: OrchestrationEvent) {
  return isProviderIntentEvent(event) && isQuarantineExemptProviderIntent(event)
    ? 0
    : event.type === "thread.turn-start-requested"
      ? 1
      : 2;
}

function withOwnerLocks<A, E, R>(
  ctx: ReactorContext,
  owners: readonly string[],
  effect: Effect.Effect<A, E, R>,
) {
  return [...new Set(owners)]
    .toSorted()
    .reduceRight((work, owner) => ctx.deliveryThreadLock.withLock(owner, work), effect);
}

export function createIntentSource(
  ctx: ReactorContext,
  claudeCache: ClaudeCache,
  controlsAndEdits: ControlsAndEdits,
  turnDispatch: TurnDispatch,
  queueAndGoals: QueueAndGoals,
) {
  const processDomainEvent = (event: ProviderIntentEvent) =>
    Effect.gen(function* () {
      switch (event.type) {
        case "thread.session-set": {
          const thread = yield* ctx.resolveThreadShell(event.payload.threadId);
          if (thread && event.payload.session.status !== "stopped") {
            if (!ctx.threadSessionModelSelections.has(event.payload.threadId)) {
              ctx.threadSessionModelSelections.set(event.payload.threadId, thread.modelSelection);
            }
            if (!ctx.threadProviderOptions.has(event.payload.threadId)) {
              const settings = yield* ctx.serverSettings.getSettings;
              const instanceId =
                event.payload.session.providerInstanceId ??
                thread.modelSelection.instanceId ??
                event.payload.session.providerName ??
                thread.modelSelection.provider;
              const instance = resolveProviderInstance(settings, { instanceId });
              if (
                instance &&
                (event.payload.session.providerName === null ||
                  event.payload.session.providerName === instance.driver)
              ) {
                ctx.setThreadProviderOptions(
                  event.payload.threadId,
                  mergeProviderStartOptions(
                    providerStartOptionsFromServerSettings(settings),
                    providerStartOptionsFromInstance(instance),
                  ),
                );
              }
            }
          }
          if (
            thread &&
            event.payload.session.status === "error" &&
            thread.usageLimitRecovery == null &&
            (thread.usageLimitRecoverySource != null ||
              (yield* ctx.serverSettings.getSettings).autoResumeAfterUsageLimits) &&
            !(yield* ctx.hasLiveProviderTurn(thread.id))
          ) {
            yield* queueAndGoals.drainQueuedTurnsForSession(thread.id);
          }
          return;
        }
        case "thread.created":
          ctx.threadSessionModelSelections.set(
            event.payload.threadId,
            event.payload.modelSelection,
          );
          return;
        case "thread.deleted": {
          // Cancel queued turns before clearing runtime caches so a concurrent drain cannot resurrect them; best-effort.
          yield* ctx.queuedTurnPromotions.cancelThread({
            threadId: event.payload.threadId,
            updatedAt: event.payload.deletedAt,
          });
          yield* ctx.clearThreadRuntimeCaches(event.payload.threadId);
          const computerService = Option.getOrUndefined(ctx.computerService);
          if (computerService)
            yield* Effect.promise(() =>
              computerService.manager.handleThreadRemoved(event.payload.threadId),
            );
          return;
        }
        case "thread.archived": {
          const computerService = Option.getOrUndefined(ctx.computerService);
          if (computerService)
            yield* Effect.promise(() =>
              computerService.manager.handleThreadRemoved(event.payload.threadId),
            );
          // Archive cleanup shares the ordered provider source with turn starts, so an immediate unarchive and send cannot race an older archive stop.
          yield* controlsAndEdits.processThreadSessionStop({
            threadId: event.payload.threadId,
            // Legacy thread.archived events may omit archivedAt; fall back like the projector.
            createdAt: event.payload.archivedAt ?? event.payload.updatedAt ?? event.occurredAt,
          });
          return;
        }
        case "thread.unarchived": {
          const computerService = Option.getOrUndefined(ctx.computerService);
          if (computerService)
            yield* Effect.promise(() =>
              computerService.manager.handleThreadRestored(event.payload.threadId),
            );
          return;
        }
        case "thread.meta-updated": {
          const thread = yield* ctx.resolveThreadShell(event.payload.threadId);
          const startsOrResumesGoal =
            event.payload.goalPausedAt == null && event.payload.goalStartedAt != null;
          if (
            thread &&
            !isExpiredSidechat(thread) &&
            event.payload.goalStartBehavior !== "defer" &&
            startsOrResumesGoal &&
            event.payload.usageLimitRecovery == null
          ) {
            yield* ctx.orchestrationEngine.dispatch({
              type: "thread.goal.continue",
              commandId: CommandId.makeUnsafe(`server:goal-continue:${event.eventId}`),
              threadId: event.payload.threadId,
              goalStartedAt: event.payload.goalStartedAt,
              trigger: "goal-updated",
              createdAt: event.payload.updatedAt,
            });
          }
          const handoff = readProviderHandoff(event);
          if (handoff) yield* controlsAndEdits.applyProviderHandoff(handoff);
          // Selection changes apply at the next turn: applying on every composer pick would restart an idle session.
          return;
        }
        case "thread.runtime-mode-set":
          // Apply the desired mode at the next turn; an eager restart publishes `starting` without a turn.
          return;
        case "thread.interaction-mode-set": {
          if (
            event.payload.previousInteractionMode !== "plan" ||
            event.payload.interactionMode === "plan"
          ) {
            return;
          }
          const thread = yield* ctx.resolveThreadShell(event.payload.threadId);
          if (
            thread &&
            !isExpiredSidechat(thread) &&
            thread.parentThreadId == null &&
            activeThreadGoal(thread)?.trim() &&
            thread.goalPausedAt == null
          ) {
            yield* ctx.orchestrationEngine.dispatch({
              type: "thread.goal.continue",
              commandId: CommandId.makeUnsafe(`server:goal-continue:${event.eventId}`),
              threadId: thread.id,
              goalStartedAt: thread.goalStartedAt ?? null,
              trigger: "interaction-mode-updated",
              createdAt: event.payload.updatedAt,
            });
          }
          return;
        }
        case "thread.turn-queued":
          yield* turnDispatch.processTurnQueued(event);
          return;
        case "thread.turn-start-requested":
          yield* turnDispatch.processTurnStartRequested(event);
          return;
        case "thread.claude-cache-response-requested":
          yield* claudeCache.processClaudeCacheResponse(event);
          return;
        case "thread.goal-continuation-requested":
          yield* queueAndGoals.processGoalContinuationRequested(event);
          return;
        case "thread.turn-interrupt-requested":
          yield* controlsAndEdits.processTurnInterruptRequested(event);
          return;
        case "thread.task-stop-requested":
          yield* controlsAndEdits.processTaskStopRequested(event);
          return;
        case "thread.task-background-requested":
          yield* controlsAndEdits.processTaskBackgroundRequested(event);
          return;
        case "thread.approval-response-requested":
          yield* controlsAndEdits.processApprovalResponseRequested(event);
          return;
        case "thread.user-input-response-requested":
          yield* controlsAndEdits.processUserInputResponseRequested(event);
          return;
        case "thread.conversation-rollback-requested":
          yield* controlsAndEdits.processConversationRollbackRequested(event);
          return;
        case "thread.message-edit-resend-requested":
          yield* controlsAndEdits.processMessageEditResendRequested(event).pipe(
            Effect.catchCause((cause) =>
              ctx
                .setThreadSessionError({
                  threadId: event.payload.threadId,
                  runtimeMode: event.payload.runtimeMode,
                  ...(event.payload.modelSelection !== undefined
                    ? { modelSelection: event.payload.modelSelection }
                    : {}),
                  detail: Cause.pretty(cause),
                  createdAt: event.payload.createdAt,
                })
                .pipe(Effect.andThen(Effect.failCause(cause))),
            ),
          );
          return;
        case "thread.session-stop-requested":
          yield* controlsAndEdits.processSessionStopRequested(event);
          return;
      }
    }).pipe(
      Effect.tap(() =>
        Effect.gen(function* () {
          if (!isClaudeCompactionCancellationEvent(event)) return;
          const sourceSequence = ctx.deferredClaudeCompactionQueueDrains.get(
            event.payload.threadId,
          );
          if (sourceSequence === undefined || event.sequence <= sourceSequence) return;
          ctx.deferredClaudeCompactionQueueDrains.delete(event.payload.threadId);
          if (
            event.type !== "thread.conversation-rollback-requested" &&
            !(yield* ctx.hasLiveProviderTurn(event.payload.threadId))
          ) {
            yield* queueAndGoals.drainQueuedTurnsForSession(event.payload.threadId);
          }
        }),
      ),
    );

  const processDomainEventSafely = (event: ProviderIntentEvent) =>
    processDomainEvent(event).pipe(
      Effect.timeoutOption(ctx.commandEventTimeout),
      Effect.flatMap((completed) =>
        Option.isSome(completed)
          ? Effect.void
          : Effect.logError("provider command reactor timed out processing event", {
              eventType: event.type,
              eventSequence: event.sequence,
              threadId: event.payload.threadId,
              timeoutMs: Duration.toMillis(ctx.commandEventTimeout),
            }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause);
        }
        return Effect.logWarning("provider command reactor failed to process event", {
          eventType: event.type,
          cause: Cause.pretty(cause),
        });
      }),
    );

  const processQueueDrainEventSafely = (event: ProviderQueueDrainEvent) =>
    queueAndGoals.processQueueDrainEvent(event).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause);
        }
        return Effect.logWarning("provider command reactor failed to drain queued turn", {
          eventType: event.type,
          threadId: event.threadId,
          cause: Cause.pretty(cause),
        });
      }),
    );

  const startProviderIntentSource = Effect.gen(function* () {
    const providerIntentScope = yield* Effect.scope;
    {
      // Observe cancellation on a separate subscription: the ordered lock and bounded handoff queue can delay it behind unrelated events.
      const cancellationEvents = yield* ctx.orchestrationEngine.subscribeDomainEvents;
      yield* Stream.runForEach(cancellationEvents, (event) => {
        if (!isClaudeCompactionCancellationEvent(event)) {
          return Effect.void;
        }
        return Effect.gen(function* () {
          const preparation = ctx.pendingClaudeCompactionPreparations.get(event.payload.threadId);
          if (preparation) {
            if (event.sequence <= preparation.sourceEventSequence) return;
            yield* Deferred.succeed(preparation.cancellation, undefined);
          }
          for (const [sequence, response] of ctx.pendingClaudeCacheResponses) {
            if (response.threadId === event.payload.threadId && sequence < event.sequence) {
              yield* Deferred.succeed(response.cancelled, undefined);
            }
          }
          yield* (
            ctx.providerService.cancelClaudeCompactionDiscovery?.(event.payload.threadId) ??
              Effect.void
          );
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.logWarning("provider compaction discovery cancellation failed", {
                  eventType: event.type,
                  threadId: event.payload.threadId,
                  cause: Cause.pretty(cause),
                }),
          ),
        );
      }).pipe(Effect.forkScoped);
    }
    const liveEventSource = yield* ctx.orchestrationEngine.subscribeDomainEvents;
    const liveEventQueue = yield* Queue.bounded<OrchestrationEvent, Cause.Done>(1);
    yield* Stream.runIntoQueue(liveEventSource, liveEventQueue).pipe(Effect.forkScoped);
    const liveEvents = Stream.fromQueue(liveEventQueue);
    const consumerState = yield* ctx.deliveryRepository.getConsumerState(
      PROVIDER_COMMAND_REACTOR_CONSUMER,
    );
    if (Option.isNone(consumerState)) {
      return yield* Effect.die(
        new Error(`Missing durable consumer state for ${PROVIDER_COMMAND_REACTOR_CONSUMER}`),
      );
    }

    const processOwner = `provider-command-reactor:${crypto.randomUUID()}`;
    let cursor = consumerState.value.lastAckedSequence;
    const sourceLanes = new Map<string, ProviderSourceRange>();
    const ownerLanes = new Map<string, ProviderSourceLane>();
    const ownerAliases = new Map<string, { readonly ownerThreadId: string; users: number }>();
    const quarantinedProcessedThrough = new Map<string, number>();

    const withDeliveryOwnerLock = <A, E, R>(threadId: string, effect: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const providerThread = yield* ctx.resolveDeliverySessionThread(
          ThreadId.makeUnsafe(threadId),
        );
        const providerOwner = providerThread?.id ?? threadId;
        const operationOwner =
          providerThread === null
            ? threadId
            : (ownerAliases.get(providerOwner)?.ownerThreadId ??
              (yield* ctx.resolveProviderOperationOwner(threadId)));
        return yield* withOwnerLocks(ctx, [providerOwner, operationOwner], effect);
      });

    const readQuarantinedProcessedThrough = Effect.fnUntraced(function* (threadId: string) {
      const cached = quarantinedProcessedThrough.get(threadId);
      if (cached !== undefined) return Math.max(cursor, cached);
      const state = yield* ctx.deliveryRepository.getConsumerState(
        providerThreadProcessedConsumerName(threadId),
      );
      const through = Option.isSome(state) ? state.value.lastAckedSequence : 0;
      quarantinedProcessedThrough.set(threadId, through);
      return Math.max(cursor, through);
    });

    const recordQuarantinedProcessed = Effect.fnUntraced(function* (event: OrchestrationEvent) {
      if (!quarantinedProcessedThrough.has(event.aggregateId))
        yield* readQuarantinedProcessedThrough(event.aggregateId);
      if (
        event.type !== "thread.deleted" &&
        event.sequence <= (quarantinedProcessedThrough.get(event.aggregateId) ?? 0)
      )
        return;
      if (
        !(yield* ctx.deliveryRepository.recordThreadProcessedSequence({
          threadId: event.aggregateId,
          eventSequence: event.sequence,
          updatedAt: new Date().toISOString(),
        }))
      )
        return yield* Effect.die(
          new Error(`Provider quarantine fence has no journal owner for event ${event.sequence}`),
        );
      if (event.type === "thread.deleted") quarantinedProcessedThrough.delete(event.aggregateId);
      else quarantinedProcessedThrough.set(event.aggregateId, event.sequence);
    });

    const sourceLaneSlots = yield* Semaphore.make(256);
    let admittedThroughSequence = cursor;
    const cursorLock = yield* Semaphore.make(1);
    const refreshCursor = Effect.gen(function* () {
      const state = yield* ctx.deliveryRepository.getConsumerState(
        PROVIDER_COMMAND_REACTOR_CONSUMER,
      );
      if (Option.isSome(state)) cursor = Math.max(cursor, state.value.lastAckedSequence);
    });

    const advanceCursor = Effect.fnUntraced(function* (
      event: Pick<OrchestrationEvent, "sequence">,
    ) {
      const advanced = yield* ctx.deliveryRepository.advanceCursor({
        consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
        eventSequence: event.sequence,
        updatedAt: new Date().toISOString(),
      });
      if (advanced) cursor = Math.max(cursor, event.sequence);
      return advanced;
    });

    const acknowledgementWake = yield* Queue.sliding<void>(1);
    yield* Effect.addFinalizer(() => Queue.shutdown(acknowledgementWake));
    let requestedAcknowledgement = 0;
    let settledAcknowledgement = 0;
    let acknowledgementIdle = yield* Deferred.make<void>();
    yield* Deferred.succeed(acknowledgementIdle, undefined);
    const requireCursorAdvance = Effect.fnUntraced(function* (
      event: Pick<OrchestrationEvent, "sequence">,
    ) {
      if (event.sequence > admittedThroughSequence) {
        yield* cursorLock.withPermits(1)(
          Effect.gen(function* () {
            yield* refreshCursor;
            if (cursor >= event.sequence) return;
            return yield* Effect.die(new Error(`Unadmitted provider event ${event.sequence}`));
          }),
        );
      }
      const nextIdle = yield* Deferred.make<void>();
      yield* Effect.sync(() => {
        if (requestedAcknowledgement === settledAcknowledgement) acknowledgementIdle = nextIdle;
        requestedAcknowledgement += 1;
        Queue.offerUnsafe(acknowledgementWake, undefined);
      });
    });

    const drainAcknowledgements: Effect.Effect<void> = Effect.suspend(
      function awaitAcknowledgements(): Effect.Effect<void> {
        return Deferred.await(acknowledgementIdle).pipe(
          Effect.andThen(
            Effect.suspend(() =>
              settledAcknowledgement >= requestedAcknowledgement
                ? Effect.void
                : awaitAcknowledgements(),
            ),
          ),
        );
      },
    );

    const advanceEligiblePrefix = Effect.gen(function* () {
      while (true) {
        const fullChunk = yield* cursorLock.withPermits(1)(
          Effect.gen(function* () {
            let through = admittedThroughSequence;
            for (const lane of sourceLanes.values()) {
              through = Math.min(through, lane.firstUnsettledSequence - 1);
            }
            if (through <= cursor) return false;
            const rows = yield* ctx.deliveryRepository.readEventSequencePage({
              sequenceExclusive: cursor,
              throughSequenceInclusive: through,
              limit: 32,
            });
            for (const next of rows) {
              if (yield* advanceCursor(next)) continue;
              yield* refreshCursor;
              if (cursor >= next.sequence) continue;
              return yield* Effect.die(
                new Error(
                  `Provider command cursor could not advance through event ${next.sequence}`,
                ),
              );
            }
            return rows.length === 32;
          }),
        );
        if (!fullChunk) return;
        yield* Effect.yieldNow;
      }
    });

    const runClaudeCacheResponseDelivery = (
      event: Extract<ProviderIntentEvent, { type: "thread.claude-cache-response-requested" }>,
      work: Effect.Effect<void, unknown, Scope.Scope>,
    ) =>
      Effect.gen(function* () {
        if (ctx.pendingClaudeCacheResponses.has(event.sequence)) return;
        const existing = yield* ctx.deliveryRepository.getDelivery({
          consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
          eventSequence: event.sequence,
        });
        const response = {
          threadId: event.payload.threadId,
          admitted: yield* Deferred.make<void, unknown>(),
          cancelled: yield* Deferred.make<void>(),
          settled: yield* Deferred.make<void, unknown>(),
        };
        ctx.pendingClaudeCacheResponses.set(event.sequence, response);
        const delivery = work.pipe(
          Effect.onExit((exit) => Deferred.done(response.admitted, exit)),
          Effect.ensuring(
            Effect.sync(() => ctx.pendingClaudeCacheResponses.delete(event.sequence)),
          ),
          Effect.onExit((exit) => Deferred.done(response.settled, exit)),
        );
        // Register cancellation state during recovery: another owner's inflight claim can become retryable and reach dispatch.
        if (Option.isSome(existing) && existing.value.state !== "retry") {
          return yield* delivery;
        }
        yield* delivery.pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.logError("Claude cache response delivery failed", {
                  eventSequence: event.sequence,
                  threadId: event.payload.threadId,
                  cause: Cause.pretty(cause),
                }),
          ),
          Effect.forkScoped,
        );
        // Advance only once ownership is durable; the inflight claim survives a crash and is recovered separately, never counted as acceptance.
        yield* Deferred.await(response.admitted);
        yield* requireCursorAdvance(event);
      });

    const laneHost: DeliveryLaneHost = {
      processOwner,
      providerIntentScope,
      readQuarantinedProcessedThrough,
      recordQuarantinedProcessed,
      clearQuarantinedProcessedThrough: (threadId: string) => {
        quarantinedProcessedThrough.delete(threadId);
      },
      withDeliveryOwnerLock,
      requireCursorAdvance,
      refreshCursor,
      runClaudeCacheResponseDelivery,
      processDomainEvent,
      processDomainEventSafely,
    };

    const deliveryRecovery = createDeliveryRecoveryRuntime({
      ctx,
      claudeCache,
      controlsAndEdits,
      queueAndGoals,
      laneHost,
    });

    ctx.setReconcileDeliveryRuntime(deliveryRecovery.reconcileDeliveryRuntime);

    yield* deliveryRecovery.runStartupBlockerAutoHeal;

    const retryableDeliveries = yield* ctx.deliveryRepository.listRetryableDeliveries(
      PROVIDER_COMMAND_REACTOR_CONSUMER,
    );
    yield* Effect.forEach(
      retryableDeliveries,
      (delivery) =>
        Effect.gen(function* () {
          const event = yield* deliveryRecovery.readProviderIntentEvent(delivery.eventSequence);
          if (yield* deliveryRecovery.skipUnavailableProviderOwner(event)) return;
          return yield* withDeliveryOwnerLock(
            delivery.threadId,
            event.type === "thread.claude-cache-response-requested"
              ? runClaudeCacheResponseDelivery(
                  event,
                  deliveryRecovery.resumeRetryableDelivery(delivery),
                )
              : deliveryRecovery.resumeRetryableDelivery(delivery),
          );
        }),
      { discard: true, concurrency: 4 },
    );

    const processOrderedEvent = Effect.fnUntraced(function* (event: OrchestrationEvent) {
      if (event.sequence <= cursor) return;
      if (
        isProviderIntentEvent(event) &&
        !isClaimedProviderIntent(event) &&
        (yield* deliveryRecovery.skipUnavailableProviderOwner(event))
      )
        return;
      if (
        isProviderIntentEvent(event) &&
        isProviderSideEffectIntent(event) &&
        !isQuarantineExemptProviderIntent(event) &&
        event.sequence <= (yield* readQuarantinedProcessedThrough(event.aggregateId)) &&
        Option.isNone(
          yield* ctx.deliveryRepository.getDelivery({
            consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
            eventSequence: event.sequence,
          }),
        )
      ) {
        // A fence proves this lane processed the row, not that an async cache response completed; existing deliveries must still cross recovery.
        yield* requireCursorAdvance(event);
        return;
      }
      if (!isProviderIntentEvent(event)) {
        yield* requireCursorAdvance(event);
        return;
      }
      if (isClaimedProviderIntent(event)) {
        yield* deliveryRecovery.processClaimedProviderIntentWithRecovery(event);
        return;
      }
      yield* deliveryRecovery.processUnclaimedProviderIntent(event);
    });

    const processLaneEvent = (
      event: OrchestrationEvent,
      ownerThreadId: string,
      providerOwnerThreadId: string,
    ) =>
      withOwnerLocks(
        ctx,
        [ownerThreadId, providerOwnerThreadId],
        Effect.suspend(() =>
          event.sequence > cursor && event.type === "thread.claude-cache-response-requested"
            ? runClaudeCacheResponseDelivery(event, processOrderedEvent(event))
            : processOrderedEvent(event),
        ).pipe(
          Effect.tap(() =>
            event.type === "thread.deleted" || ctx.quarantinedThreads.has(event.aggregateId)
              ? recordQuarantinedProcessed(event)
              : Effect.void,
          ),
          Effect.andThen(requireCursorAdvance(event)),
        ),
      );
    const sourceFailure = yield* Deferred.make<never, Cause.Cause<unknown>>();
    const stoppingLanes = yield* Deferred.make<void>();
    let lanesStopping = false;
    const stopProviderLanes = Effect.sync(() => {
      lanesStopping = true;
    }).pipe(Effect.andThen(Deferred.succeed(stoppingLanes, undefined)));
    yield* Effect.forever(
      Queue.take(acknowledgementWake).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const requested = requestedAcknowledgement;
            yield* advanceEligiblePrefix;
            const idle = yield* Effect.sync(() => {
              settledAcknowledgement = Math.max(settledAcknowledgement, requested);
              return settledAcknowledgement >= requestedAcknowledgement
                ? acknowledgementIdle
                : undefined;
            });
            if (idle !== undefined) yield* Deferred.succeed(idle, undefined);
          }),
        ),
      ),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          if (Cause.hasInterruptsOnly(cause) && lanesStopping) return;
          yield* Deferred.fail(sourceFailure, cause);
          return yield* Effect.failCause(cause);
        }),
      ),
      Effect.forkScoped,
    );
    const intentWorker = yield* makeKeyedDrainableWorker(
      (lane: ProviderSourceLane) =>
        Effect.gen(function* () {
          lane.reschedule = false;
          if (yield* Deferred.isDone(stoppingLanes)) return;
          const processThreadRange = Effect.gen(function* () {
            const pages = new Map<ProviderSourceRange, OrchestrationEvent[]>();
            let retained = 0;
            let processed = 0;
            const loadPage = Effect.fnUntraced(function* (
              range: ProviderSourceRange,
              headOnly = false,
            ) {
              const present = pages.get(range);
              if (present && present.length > 0) return present;
              if (retained >= 32) {
                for (const [other, page] of pages) {
                  if (other === range || page.length === 0) continue;
                  retained -= page.length;
                  pages.delete(other);
                  break;
                }
              }
              const through = range.latestFence;
              const limit = headOnly
                ? 1
                : Math.min(32 - retained, Math.max(1, Math.floor(32 / lane.ranges.size)));
              const page = Array.from(
                yield* ctx.orchestrationEngine
                  .readThreadEventsThrough(
                    range.threadId,
                    range.firstUnsettledSequence - 1,
                    through,
                    providerIntentEventTypes,
                    limit,
                  )
                  .pipe(Stream.runCollect),
              );
              retained += page.length;
              pages.set(range, page);
              range.head = page[0]
                ? { sequence: page[0].sequence, priority: intentPriority(page[0]) }
                : undefined;
              if (page.length === 0) {
                const removed = yield* Effect.sync(() => {
                  range.firstUnsettledSequence = Math.max(
                    range.firstUnsettledSequence,
                    through + 1,
                  );
                  if (range.firstUnsettledSequence <= range.latestFence) return false;
                  lane.ranges.delete(range.threadId);
                  sourceLanes.delete(range.threadId);
                  const alias = ownerAliases.get(range.providerOwnerThreadId);
                  if (alias !== undefined && --alias.users === 0)
                    ownerAliases.delete(range.providerOwnerThreadId);
                  return true;
                });
                if (removed) yield* sourceLaneSlots.release(1);
              }
              return page;
            });
            const resolveHead = Effect.fnUntraced(function* (headOnly = false) {
              for (const range of lane.ranges.values()) {
                if (range.head === undefined) yield* loadPage(range, headOnly);
              }
              let selected: ProviderSourceRange | undefined;
              for (const range of lane.ranges.values()) {
                if (
                  range.head !== undefined &&
                  (selected?.head === undefined || range.head.sequence < selected.head.sequence)
                )
                  selected = range;
              }
              return selected;
            });
            while (processed < 32) {
              const range = yield* resolveHead();
              if (range === undefined) break;
              const page = yield* loadPage(range);
              const event = page.shift();
              if (event === undefined) continue;
              retained -= 1;
              yield* processLaneEvent(event, lane.ownerThreadId, range.providerOwnerThreadId);
              yield* Effect.sync(() => {
                range.firstUnsettledSequence = Math.max(
                  range.firstUnsettledSequence,
                  event.sequence + 1,
                );
                range.head = page[0]
                  ? { sequence: page[0].sequence, priority: intentPriority(page[0]) }
                  : undefined;
              });
              processed += 1;
              yield* requireCursorAdvance(event);
            }
            const next = yield* resolveHead(true);
            const finished = yield* Effect.sync(() => {
              if (lane.ranges.size > 0) return false;
              ownerLanes.delete(lane.ownerThreadId);
              return true;
            });
            yield* requireCursorAdvance({ sequence: admittedThroughSequence });
            if (finished) return;
            lane.priority = next?.head?.priority ?? 2;
            lane.reschedule = true;
          });
          yield* processThreadRange.pipe(
            Effect.raceFirst(Deferred.await(stoppingLanes).pipe(Effect.andThen(Effect.interrupt))),
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                if (Cause.hasInterruptsOnly(cause) && (yield* Deferred.isDone(stoppingLanes)))
                  return;
                yield* Deferred.fail(sourceFailure, cause);
                return yield* Effect.failCause(cause);
              }),
            ),
          );
        }),
      {
        key: (lane) => lane.ownerThreadId,
        concurrency: 4,
        capacity: 256,
        priority: (lane) => lane.priority,
        shouldContinue: (lane) => lane.reschedule && !lanesStopping,
      },
    );
    yield* Effect.addFinalizer(() =>
      stopProviderLanes.pipe(
        Effect.andThen(intentWorker.stop),
        Effect.andThen(
          Effect.sync(() => {
            sourceLanes.clear();
            ownerLanes.clear();
            ownerAliases.clear();
            quarantinedProcessedThrough.clear();
          }),
        ),
      ),
    );
    const failOnSourceError = Deferred.await(sourceFailure).pipe(
      Effect.catch((cause) => Effect.failCause(cause)),
    );
    const stopAfterSourceFailure = Effect.onExit((exit) =>
      exit._tag === "Failure"
        ? stopProviderLanes.pipe(Effect.andThen(intentWorker.stop))
        : Effect.void,
    );
    const admitOrderedEvent = (event: OrchestrationEvent) =>
      Effect.gen(function* () {
        if (event.sequence <= admittedThroughSequence) return;
        if (!isProviderIntentEvent(event)) {
          admittedThroughSequence = event.sequence;
          yield* requireCursorAdvance(event);
          return;
        }
        const existing = sourceLanes.get(event.aggregateId);
        if (existing !== undefined) {
          existing.latestFence = event.sequence;
          admittedThroughSequence = event.sequence;
          return;
        }
        const providerThread = yield* ctx.resolveDeliverySessionThread(
          ThreadId.makeUnsafe(event.aggregateId),
        );
        const providerOwnerThreadId = providerThread?.id ?? event.aggregateId;
        const resolvedOperationOwner =
          providerThread === null
            ? event.aggregateId
            : (ownerAliases.get(providerOwnerThreadId)?.ownerThreadId ??
              (yield* ctx.resolveProviderOperationOwner(event.aggregateId)));
        yield* sourceLaneSlots.take(1);
        const alias = ownerAliases.get(providerOwnerThreadId);
        const ownerThreadId = alias?.ownerThreadId ?? resolvedOperationOwner;
        if (alias !== undefined) alias.users += 1;
        else ownerAliases.set(providerOwnerThreadId, { ownerThreadId, users: 1 });
        const range: ProviderSourceRange = {
          threadId: event.aggregateId,
          providerOwnerThreadId,
          firstUnsettledSequence: event.sequence,
          latestFence: event.sequence,
          head: { sequence: event.sequence, priority: intentPriority(event) },
        };
        sourceLanes.set(range.threadId, range);
        admittedThroughSequence = event.sequence;
        const activeOwner = ownerLanes.get(ownerThreadId);
        if (activeOwner !== undefined) {
          activeOwner.ranges.set(range.threadId, range);
          return;
        }
        const lane: ProviderSourceLane = {
          ownerThreadId,
          ranges: new Map([[range.threadId, range]]),
          priority: intentPriority(event),
          reschedule: false,
        };
        ownerLanes.set(ownerThreadId, lane);
        if (!(yield* intentWorker.enqueue(lane))) {
          return yield* Effect.die(new Error("Provider command lanes closed during admission"));
        }
      });

    const replayThrough = yield* ctx.orchestrationEngine.getEventHighWaterSequence;
    // Startup recovery expects replay to settle before scanning compactions; a failed lane must fail startup, not leave a dead source.
    yield* Effect.gen(function* () {
      let replayCursor = cursor;
      while (replayCursor < replayThrough) {
        let count = 0;
        let lastReadSequence = replayCursor;
        yield* Stream.runForEach(
          ctx.orchestrationEngine.readEventsThrough(replayCursor, replayThrough, 64),
          (event) =>
            Effect.gen(function* () {
              yield* admitOrderedEvent(event);
              count += 1;
              lastReadSequence = event.sequence;
            }),
        );
        replayCursor = lastReadSequence;
        if (count < 64) break;
        yield* Effect.yieldNow;
      }
    }).pipe(
      Effect.andThen(intentWorker.drain),
      Effect.andThen(drainAcknowledgements),
      Effect.raceFirst(failOnSourceError),
      Effect.andThen(
        Effect.gen(function* () {
          if (yield* Deferred.isDone(sourceFailure)) yield* failOnSourceError;
        }),
      ),
      stopAfterSourceFailure,
    );
    yield* Stream.runForEach(liveEvents, (event) => {
      if (
        event.type !== "thread.activity-appended" ||
        event.payload.activity.kind !== CHECKPOINT_REVERT_FAILED_ACTIVITY_KIND
      )
        return admitOrderedEvent(event);
      return admitOrderedEvent(event).pipe(
        Effect.andThen(
          deliveryRecovery.recoverQueuedTurnSafely(event).pipe(Effect.forkIn(providerIntentScope)),
        ),
      );
    }).pipe(
      Effect.raceFirst(failOnSourceError),
      Effect.catchCause((cause) =>
        Effect.logError("provider command durable source stopped", {
          cause: Cause.pretty(cause),
        }).pipe(Effect.andThen(Effect.failCause(cause))),
      ),
      stopAfterSourceFailure,
      Effect.forkScoped,
    );
  });

  return {
    processQueueDrainEventSafely,
    startProviderIntentSource,
  };
}

export type IntentSource = ReturnType<typeof createIntentSource>;
