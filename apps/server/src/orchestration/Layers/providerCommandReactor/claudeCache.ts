import { CommandId, type PendingClaudeCacheReview, type ThreadId, TurnId } from "@qooqi/contracts";
import { Cause, Deferred, Duration, Effect, Exit, Option, type Scope, Stream } from "effect";

import { PROVIDER_COMMAND_REACTOR_CONSUMER } from "../../../persistence/Services/OrchestrationEventDeliveries.ts";
import { PROVIDER_RUNTIME_INGESTION_CONSUMER } from "../../../persistence/Services/ProviderRuntimeEvents.ts";
import { ProviderAdapterValidationError } from "../../../provider/Errors.ts";
import { OrchestrationCommandInvariantError } from "../../Errors.ts";
import { COMMAND_PRODUCED_NO_EVENTS } from "../../Errors.ts";
import type { ProviderIntentEvent } from "../../providerIntentClassification.ts";
import { isExpiredSidechat } from "../../sidechatLifecycle.ts";
import {
  LOST_CLAUDE_COMPACTION_ERROR,
  type ProviderQueueDrainEvent,
  classifyProviderAttemptOutcome,
  sameClaudeCacheContext,
} from "./classify.ts";
import type { ReactorContext } from "./context.ts";
import type { SessionEnsure } from "./sessionEnsure.ts";

export interface ClaudeCacheTurnAndQueueHandlers {
  readonly drainQueuedTurnsForSession: (threadId: ThreadId) => Effect.Effect<void, unknown>;
  readonly processTurnStartRequestedWithoutLease: (
    event: Extract<ProviderIntentEvent, { type: "thread.turn-start-requested" }>,
    acceptedCacheReview?: PendingClaudeCacheReview,
    deliveryEventSequence?: number,
  ) => Effect.Effect<void, unknown, Scope.Scope>;
}

export function createClaudeCache(ctx: ReactorContext, sessionEnsure: SessionEnsure) {
  let boundHandlers: ClaudeCacheTurnAndQueueHandlers | null = null;
  const bindTurnAndQueueHandlers = (handlers: ClaudeCacheTurnAndQueueHandlers) => {
    boundHandlers = handlers;
  };
  const requireBoundHandlers = () => {
    if (boundHandlers === null) {
      throw new Error("Claude cache turn and queue handlers are not bound.");
    }
    return boundHandlers;
  };

  const readClaudeCompactionTerminal = Effect.fnUntraced(function* (
    threadId: ThreadId,
    turnId: TurnId,
  ) {
    const highWater = yield* ctx.runtimeEventRepository.getHighWaterSequence;
    const events = yield* ctx.runtimeEventRepository.readThreadEvents({
      threadId,
      turnId,
      throughSequenceInclusive: highWater,
      limit: 1,
      eventTypes: ["turn.completed", "turn.aborted"],
    });
    const event = events[0]?.event;
    return event?.type === "turn.completed" || event?.type === "turn.aborted" ? event : undefined;
  });

  const earlyClaudeCompactionTerminals = new Map<ThreadId, ProviderQueueDrainEvent>();
  const pendingClaudeCompactionIngestion = new Set<ThreadId>();
  const startupClaudeCompactionTurns = new Set<TurnId>();
  let isRecoveringClaudeCompactions = true;

  const readClaudeCompactionAttempt = Effect.fnUntraced(function* (
    threadId: ThreadId,
    responseEventSequence: number,
  ) {
    const response = yield* ctx.readOrchestrationEventAtSequence(responseEventSequence);
    if (
      response?.type !== "thread.claude-cache-response-requested" ||
      response.payload.threadId !== threadId ||
      response.payload.decision !== "compact"
    )
      return undefined;
    const highWater = yield* ctx.orchestrationEngine.getEventHighWaterSequence;
    return yield* ctx.orchestrationEngine
      .readThreadEventsThrough(threadId, responseEventSequence, highWater, [
        "thread.claude-cache-set",
      ])
      .pipe(
        Stream.runFold(
          () => undefined as PendingClaudeCacheReview | undefined,
          (attempt, event) => {
            if (event.type !== "thread.claude-cache-set") return attempt;
            const review = event.payload.review;
            return review?.reviewId === response.payload.review.reviewId &&
              review.compactionResponseEventSequence === responseEventSequence &&
              review.compactionTurnId
              ? review
              : attempt;
          },
        ),
      );
  });

  const readBlockedClaudeCompactionAttempt = Effect.fnUntraced(function* (threadId: ThreadId) {
    const blocker = yield* ctx.deliveryRepository.firstBlockingDeliveryForThread({
      consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
      threadId,
    });
    return Option.isSome(blocker)
      ? yield* readClaudeCompactionAttempt(threadId, blocker.value.eventSequence)
      : undefined;
  });

  const processClaudeCompactionTerminal: (
    event: ProviderQueueDrainEvent,
  ) => Effect.Effect<void, unknown, Scope.Scope> = Effect.fnUntraced(function* (
    event: ProviderQueueDrainEvent,
  ) {
    if (event.provider !== "claudeAgent") return;
    const thread = yield* ctx.resolveThreadShell(event.threadId);
    let review = thread?.claudeCacheReview;
    const attempt =
      review?.compactionTurnId === event.turnId
        ? review
        : yield* readBlockedClaudeCompactionAttempt(event.threadId);
    if (!attempt?.compactionTurnId || attempt.compactionTurnId !== event.turnId) return;
    const journalHighWater = yield* ctx.runtimeEventRepository.getHighWaterSequence;
    const journalEvents = yield* ctx.runtimeEventRepository.readThreadEvents({
      threadId: event.threadId,
      turnId: attempt.compactionTurnId,
      throughSequenceInclusive: journalHighWater,
      limit: 1,
      eventTypes: ["turn.completed", "turn.aborted"],
    });
    const terminalSequence = journalEvents[0]?.sequence;
    // Production journals before publishing, so a retained row can be absent after ACK pruning but not while ingestion still needs it.
    if (
      terminalSequence !== undefined &&
      (yield* ctx.runtimeEventRepository.getConsumerCursor(PROVIDER_RUNTIME_INGESTION_CONSUMER)) <
        terminalSequence
    ) {
      // The raw subscriber can run ahead of ingestion; a pending user row must not be restored while old events can consume it.
      if (!pendingClaudeCompactionIngestion.has(event.threadId)) {
        pendingClaudeCompactionIngestion.add(event.threadId);
        yield* Effect.gen(function* () {
          while (
            (yield* ctx.runtimeEventRepository.getConsumerCursor(
              PROVIDER_RUNTIME_INGESTION_CONSUMER,
            )) < terminalSequence
          ) {
            yield* Effect.sleep(Duration.millis(50));
          }
          yield* processClaudeCompactionTerminal(event);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => pendingClaudeCompactionIngestion.delete(event.threadId)),
          ),
          Effect.tapCause((cause) =>
            Effect.gen(function* () {
              if (Cause.hasInterruptsOnly(cause)) return;
              yield* Effect.logError("Could not await Claude compaction ingestion", {
                cause: Cause.pretty(cause),
              });
              const current = (yield* ctx.resolveThreadShell(event.threadId))?.claudeCacheReview;
              if (
                current?.reviewId === attempt.reviewId &&
                current.compactionTurnId === event.turnId &&
                (current.status === "compacting" || current.status === "uncertain")
              ) {
                yield* ctx.setClaudeCacheReview(
                  event.threadId,
                  {
                    ...current,
                    status: "failed",
                    error:
                      "Compaction finished, but its result could not be applied. Review the saved message before continuing.",
                  },
                  current.reviewId,
                );
              }
            }),
          ),
          Effect.forkScoped,
        );
      }
      return;
    }
    const reconcileDeliveryRuntime = ctx.getReconcileDeliveryRuntime();
    if (attempt.compactionResponseEventSequence !== undefined && reconcileDeliveryRuntime) {
      const delivery = yield* ctx.deliveryRepository.getDelivery({
        consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
        eventSequence: attempt.compactionResponseEventSequence,
      });
      if (Option.isSome(delivery) && delivery.value.state === "inflight") {
        earlyClaudeCompactionTerminals.set(event.threadId, event);
        return;
      }
      if (
        Option.isSome(delivery) &&
        (delivery.value.state === "uncertain" || delivery.value.state === "dead")
      ) {
        yield* reconcileDeliveryRuntime({
          threadId: event.threadId,
          eventSequence: attempt.compactionResponseEventSequence,
          expectedState: delivery.value.state,
          outcome: "accepted",
          reconciledBy: "claude-compaction-terminal",
          note: "The matching native compaction terminal event confirms that the operation was accepted.",
        });
      }
    }
    review = (yield* ctx.resolveThreadShell(event.threadId))?.claudeCacheReview;
    if (
      !review ||
      review.reviewId !== attempt.reviewId ||
      review.compactionTurnId !== event.turnId ||
      (review.status !== "compacting" && review.status !== "uncertain")
    )
      return;
    if (
      event.type !== "turn.completed" ||
      event.payload.state !== "completed" ||
      event.payload.contextCompacted !== true ||
      thread?.archivedAt != null
    ) {
      yield* ctx.setClaudeCacheReview(
        event.threadId,
        {
          ...review,
          status: "failed",
          error:
            "Native compaction did not complete with a confirmed context boundary. The saved message was not sent.",
        },
        review.reviewId,
      );
      return;
    }
    yield* ctx.orchestrationEngine
      .dispatch({
        type: "thread.claude-cache.compacted",
        commandId: CommandId.makeUnsafe(
          `server:claude-cache-compacted:${review.reviewId}:${event.turnId}`,
        ),
        threadId: event.threadId,
        reviewId: review.reviewId,
        turnId: attempt.compactionTurnId!,
        createdAt: event.createdAt,
      })
      .pipe(
        Effect.catchTag("OrchestrationCommandInvariantError", (error) =>
          Effect.gen(function* () {
            if (error.detail === COMMAND_PRODUCED_NO_EVENTS) return;
            const current = (yield* ctx.resolveThreadShell(event.threadId))?.claudeCacheReview;
            if (
              current?.reviewId === review.reviewId &&
              current.compactionTurnId === event.turnId &&
              (current.status === "compacting" || current.status === "uncertain")
            ) {
              yield* ctx.setClaudeCacheReview(
                event.threadId,
                { ...current, status: "failed", error: error.detail },
                current.reviewId,
              );
            }
            return yield* Effect.fail(error);
          }),
        ),
      );
  });

  const processClaudeCacheResponse = (
    event: Extract<ProviderIntentEvent, { type: "thread.claude-cache-response-requested" }>,
  ) =>
    Effect.gen(function* () {
      const cancellation =
        event.payload.decision === "compact" ? yield* Deferred.make<void>() : undefined;
      if (cancellation) {
        ctx.pendingClaudeCompactionPreparations.set(event.payload.threadId, {
          sourceEventSequence: event.sequence,
          cancellation,
        });
      }
      const requirePreparationActive = cancellation
        ? ctx.requireClaudeCompactionPreparationActive(cancellation)
        : Effect.void;
      return yield* ctx
        .withCancelableClaudeCompactionLease(
          event.payload.threadId,
          Effect.gen(function* () {
            const { threadId, review, decision } = event.payload;
            const thread = yield* ctx.resolveThreadShell(threadId);
            if (
              !thread ||
              thread.claudeCacheReview?.reviewId !== review.reviewId ||
              thread.claudeCacheReview.status !== "responding"
            )
              return;
            if (thread.archivedAt != null || isExpiredSidechat(thread)) {
              yield* ctx.setClaudeCacheReview(
                threadId,
                {
                  ...review,
                  status: "failed",
                  error: "This task is unavailable. The saved message was not sent.",
                },
                review.reviewId,
              );
              return;
            }
            if (decision === "cancel") {
              yield* ctx.setClaudeCacheReview(threadId, null, review.reviewId);
              yield* requireBoundHandlers().drainQueuedTurnsForSession(threadId);
              return;
            }
            const source = yield* ctx.readOrchestrationEventAtSequence(review.sourceEventSequence);
            if (
              !source ||
              source.type !== "thread.turn-start-requested" ||
              source.payload.threadId !== threadId ||
              source.payload.messageId !== review.messageId ||
              (yield* ctx.hasLiveProviderTurn(threadId))
            ) {
              yield* ctx.setClaudeCacheReview(
                threadId,
                {
                  ...review,
                  status: "failed",
                  error: "The saved message is unavailable or Claude is busy. Nothing was sent.",
                },
                review.reviewId,
              );
              return;
            }
            if (decision === "compact") {
              yield* ctx.cancelClaudeCompactionFromJournal(threadId, event.sequence, cancellation!);
              yield* requirePreparationActive;
              const message = yield* ctx.resolveThreadMessage(threadId, review.messageId);
              const busyTasks = ctx.providerService.hasLiveRuntimeTasks
                ? yield* ctx.providerService.hasLiveRuntimeTasks({ threadId })
                : false;
              const pending = yield* ctx.pendingInteractions.getPendingCountsByThreadId({
                threadId,
              });
              if (
                !ctx.providerService.startClaudeCompaction ||
                !message ||
                /^\/compact(?:\s|$)/.test(message.text.trim()) ||
                busyTasks ||
                pending.pendingApprovalCount > 0 ||
                pending.pendingUserInputCount > 0
              ) {
                yield* ctx.setClaudeCacheReview(
                  threadId,
                  {
                    ...review,
                    status: "failed",
                    error:
                      "Native compaction is unavailable or Claude still has active work. The saved message was not sent.",
                  },
                  review.reviewId,
                );
                return;
              }
              yield* ctx.awaitClaudeCompactionPreparation(
                sessionEnsure.ensureSessionForThread(threadId, event.payload.createdAt, {
                  ...((source.payload.dispatchOrigin ?? "user") === "user"
                    ? { interactiveChat: yield* ctx.interactiveChatForThread(thread) }
                    : {}),
                  ...(source.payload.modelSelection
                    ? { modelSelection: source.payload.modelSelection }
                    : {}),
                  ...(source.payload.providerOptions
                    ? { providerOptions: source.payload.providerOptions }
                    : {}),
                  runtimeMode: source.payload.runtimeMode,
                }),
                cancellation,
              );
              const observation = ctx.providerService.getClaudeCacheObservation
                ? yield* ctx.awaitClaudeCompactionPreparation(
                    ctx.providerService.getClaudeCacheObservation(threadId),
                    cancellation,
                  )
                : undefined;
              yield* requirePreparationActive;
              if (!(yield* ctx.isClaudeReviewAuthorized(threadId, review.reviewId, "responding"))) {
                return yield* new ProviderAdapterValidationError({
                  provider: "claudeAgent",
                  operation: "thread.claude-cache.compact",
                  issue: "The saved message is no longer available for compaction.",
                });
              }
              if (!observation || !sameClaudeCacheContext(review.assessment, observation)) {
                yield* ctx.setClaudeCacheReview(
                  threadId,
                  {
                    ...review,
                    reviewId: `claude-cache:${source.eventId}:${crypto.randomUUID()}`,
                    ...(observation ? { assessment: observation } : {}),
                    status: "pending",
                    error: "Claude's context changed. Review it before compacting.",
                  },
                  review.reviewId,
                );
                return;
              }
              const turnId = TurnId.makeUnsafe(crypto.randomUUID());
              const compactingReview: PendingClaudeCacheReview = {
                ...review,
                status: "compacting",
                compactionTurnId: turnId,
                compactionResponseEventSequence: event.sequence,
                requestedAt: source.payload.createdAt,
                ...(source.payload.sourceProposedPlan
                  ? { sourceProposedPlan: source.payload.sourceProposedPlan }
                  : {}),
              };
              yield* ctx.setClaudeCacheReview(threadId, compactingReview, review.reviewId);
              if (!(yield* ctx.isClaudeReviewAuthorized(threadId, review.reviewId, "compacting"))) {
                return yield* new ProviderAdapterValidationError({
                  provider: "claudeAgent",
                  operation: "thread.claude-cache.compact",
                  issue: "The saved message is no longer available for compaction.",
                });
              }
              yield* ctx.cancelClaudeCompactionFromJournal(threadId, event.sequence, cancellation!);
              yield* requirePreparationActive;
              yield* ctx.providerService
                .startClaudeCompaction({ threadId, turnId, cancellation: cancellation! })
                .pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      if (isRecoveringClaudeCompactions) startupClaudeCompactionTurns.add(turnId);
                    }),
                  ),
                  Effect.catchCause((cause) =>
                    Effect.gen(function* () {
                      const rejected =
                        classifyProviderAttemptOutcome(Exit.failCause(cause))._tag === "rejected";
                      yield* ctx.setClaudeCacheReview(
                        threadId,
                        {
                          ...compactingReview,
                          status: rejected ? "failed" : "uncertain",
                          error: `Compaction could not be confirmed. ${Cause.pretty(cause)}`,
                        },
                        review.reviewId,
                      );
                      if (!rejected) return yield* Effect.die(new Error(Cause.pretty(cause)));
                    }),
                  ),
                );
              return;
            }
            yield* requireBoundHandlers()
              .processTurnStartRequestedWithoutLease(source, review, event.sequence)
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.gen(function* () {
                    const outcome = classifyProviderAttemptOutcome(Exit.failCause(cause));
                    const rejected = outcome._tag === "rejected";
                    yield* ctx.setClaudeCacheReview(
                      threadId,
                      {
                        ...review,
                        status: rejected ? "failed" : "uncertain",
                        error: rejected
                          ? Cause.pretty(cause)
                          : `The send could not be confirmed and was not retried. ${Cause.pretty(cause)}`,
                      },
                      review.reviewId,
                    );
                    if (!rejected) return yield* Effect.die(new Error(Cause.pretty(cause)));
                  }),
                ),
              );
            const remaining = (yield* ctx.resolveThreadShell(threadId))?.claudeCacheReview;
            if (remaining?.reviewId === review.reviewId && remaining.status === "responding") {
              yield* ctx.setClaudeCacheReview(
                threadId,
                {
                  ...review,
                  status: "failed",
                  error: "The saved send could not start. Review the message and try again.",
                },
                review.reviewId,
              );
            }
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                const review = (yield* ctx.resolveThreadShell(event.payload.threadId))
                  ?.claudeCacheReview;
                const rejected =
                  classifyProviderAttemptOutcome(Exit.failCause(cause))._tag === "rejected";
                if (
                  review?.reviewId === event.payload.review.reviewId &&
                  (review.status === "responding" || (review.status === "compacting" && rejected))
                ) {
                  yield* ctx.setClaudeCacheReview(
                    event.payload.threadId,
                    {
                      ...review,
                      status: rejected ? "failed" : "uncertain",
                      error: Cause.pretty(cause),
                    },
                    review.reviewId,
                  );
                }
                return yield* Effect.failCause(cause);
              }),
            ),
          ),
          cancellation,
        )
        .pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              const review = (yield* ctx.resolveThreadShell(event.payload.threadId))
                ?.claudeCacheReview;
              if (
                review?.reviewId === event.payload.review.reviewId &&
                review.status === "responding"
              ) {
                const rejected =
                  classifyProviderAttemptOutcome(Exit.failCause(cause))._tag === "rejected";
                yield* ctx.setClaudeCacheReview(
                  event.payload.threadId,
                  {
                    ...review,
                    status: rejected ? "failed" : "uncertain",
                    error: Cause.pretty(cause),
                  },
                  review.reviewId,
                );
              }
              return yield* Effect.failCause(cause);
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              if (
                cancellation &&
                ctx.pendingClaudeCompactionPreparations.get(event.payload.threadId)
                  ?.cancellation === cancellation
              ) {
                ctx.pendingClaudeCompactionPreparations.delete(event.payload.threadId);
              }
            }),
          ),
        );
    });

  const recoverClaudeCompactions = Effect.gen(function* () {
    const snapshot = yield* ctx.orchestrationEngine.getReadModel();
    const reconcileDeliveryRuntime = ctx.getReconcileDeliveryRuntime();
    for (const thread of snapshot.threads) {
      if (
        Array.from(ctx.pendingClaudeCacheResponses.values()).some(
          (response) => response.threadId === thread.id,
        )
      )
        continue;
      const review =
        thread.claudeCacheReview ?? (yield* readBlockedClaudeCompactionAttempt(thread.id));
      if (
        !review?.compactionTurnId ||
        (review.status !== "compacting" &&
          review.status !== "uncertain" &&
          review.status !== "failed")
      )
        continue;
      // Compaction recovery respects the unavailable-owner boundary: keep the review and journal, never resend the held message.
      if ((yield* ctx.resolveDeliverySessionThread(thread.id)) === null) {
        yield* ctx.settleUnavailableProviderThread(thread.id);
        continue;
      }
      const terminal = yield* readClaudeCompactionTerminal(thread.id, review.compactionTurnId);
      if (terminal && review.status !== "failed") {
        yield* processClaudeCompactionTerminal(terminal).pipe(
          Effect.catchCause((cause) => {
            const failure = Cause.findErrorOption(cause);
            if (
              cause.reasons.length !== 1 ||
              Option.isNone(failure) ||
              !(failure.value instanceof OrchestrationCommandInvariantError)
            )
              return Effect.failCause(cause);
            return Effect.logError("Could not recover Claude compaction for task", {
              threadId: thread.id,
              cause: Cause.pretty(cause),
            });
          }),
        );
        continue;
      }
      // A turn accepted by this startup is not abandoned just because the adapter settled its live state before journaling the terminal.
      if (
        startupClaudeCompactionTurns.has(review.compactionTurnId) ||
        (yield* ctx.resolveLiveProviderTurnId(thread.id)) === review.compactionTurnId
      )
        continue;
      if (review.compactionResponseEventSequence !== undefined && reconcileDeliveryRuntime) {
        const delivery = yield* ctx.deliveryRepository.getDelivery({
          consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
          eventSequence: review.compactionResponseEventSequence,
        });
        if (
          Option.isSome(delivery) &&
          (delivery.value.state === "uncertain" || delivery.value.state === "dead")
        ) {
          const response = yield* ctx.readOrchestrationEventAtSequence(
            review.compactionResponseEventSequence,
          );
          if (
            response?.type === "thread.claude-cache-response-requested" &&
            response.payload.threadId === thread.id &&
            response.payload.review.reviewId === review.reviewId &&
            response.payload.decision === "compact"
          ) {
            yield* reconcileDeliveryRuntime({
              threadId: thread.id,
              eventSequence: review.compactionResponseEventSequence,
              expectedState: delivery.value.state,
              outcome: "abandon",
              reconciledBy: "claude-compaction-recovery",
              note: LOST_CLAUDE_COMPACTION_ERROR,
            });
            continue;
          }
        }
      }
      if (review.status === "compacting") {
        yield* ctx.setClaudeCacheReview(
          thread.id,
          {
            ...review,
            status: "failed",
            error: LOST_CLAUDE_COMPACTION_ERROR,
          },
          review.reviewId,
        );
      }
    }
  });

  return {
    bindTurnAndQueueHandlers,
    readClaudeCompactionTerminal,
    readClaudeCompactionAttempt,
    processClaudeCompactionTerminal,
    processClaudeCacheResponse,
    recoverClaudeCompactions,
    isRecoveringStartupCompactions: () => isRecoveringClaudeCompactions,
    finishClaudeCompactionStartupRecovery: () => {
      isRecoveringClaudeCompactions = false;
      startupClaudeCompactionTurns.clear();
    },
    takeEarlyClaudeCompactionTerminal: (threadId: ThreadId) => {
      const terminal = earlyClaudeCompactionTerminals.get(threadId);
      earlyClaudeCompactionTerminals.delete(threadId);
      return terminal;
    },
  };
}

export type ClaudeCache = ReturnType<typeof createClaudeCache>;
