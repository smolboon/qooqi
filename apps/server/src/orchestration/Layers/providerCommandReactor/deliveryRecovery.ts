import { type OrchestrationEvent, type ThreadId } from "@qooqi/contracts";
import { sanitizeUserFacingErrorMessage } from "@qooqi/shared/errorMessages";
import {
  PROVIDER_DELIVERY_BLOCK_SUMMARY,
  formatProviderDeliveryBlockDetail,
} from "@qooqi/shared/providerDeliveryBlock";
import { QUIT_RESUME_INTERRUPT_COMMAND_PREFIX } from "@qooqi/shared/turnResume";
import { Cause, Deferred, Effect, Option, Scope, Stream } from "effect";

import {
  PROVIDER_COMMAND_REACTOR_CONSUMER,
  type ProviderBlockingDeliveryEvidence,
} from "../../../persistence/Services/OrchestrationEventDeliveries.ts";
import { ProviderAdapterValidationError } from "../../../provider/Errors.ts";
import type { ProviderRuntimeSessionStopTarget } from "../../../provider/Services/ProviderService.ts";
import { isLegacyClaudeBypassRejection } from "../../../provider/claudePermissionMode.ts";
import { ProviderDeliveryRecoveryError } from "../../Errors.ts";
import type { ProviderCommandReactorShape } from "../../Services/ProviderCommandReactor.ts";
import {
  isClaimedProviderIntent,
  isProviderIntentEvent,
  isProviderSideEffectIntent,
  isQuarantineExemptProviderIntent,
  isReplaySafeClaimedProviderIntent,
  type ProviderIntentEvent,
} from "../../providerIntentClassification.ts";
import type { ClaudeCache } from "./claudeCache.ts";
import {
  EXPIRED_INTERRUPT_CLAIM_NOTE,
  EXPIRED_SEND_CLAIM_NOTE,
  EXPIRED_SEND_RECOVERY_DETAIL,
  LOST_CLAUDE_COMPACTION_ERROR,
  PROVIDER_COMMAND_CLAIM_EXPIRED_DETAIL,
  PROVIDER_COMMAND_CLAIM_LEASE_MS,
  PROVIDER_COMMAND_INTERRUPT_TIMEOUT,
  PROVIDER_COMMAND_SAFE_RETRY_DELAY,
  PROVIDER_COMMAND_SAFE_RETRY_LIMIT,
  type ProviderAttemptOutcome,
  awaitInflightClaimSettlement,
  hasProjectedProviderWork,
  isExpiredInterruptClaimBlocker,
  isExpiredSendClaimBlocker,
  isRecoverySendEvent,
  isSafeLegacyProviderBlocker,
  isSendIntentEvent,
  providerIntentEventTypes,
  readProviderHandoff,
  reduceProviderCallExit,
  runBoundedProviderCall,
  serverCommandId,
  turnStartKeyForEvent,
} from "./classify.ts";
import type { ReactorContext } from "./context.ts";
import type { ControlsAndEdits } from "./controlsAndEdits.ts";
import type { QueueAndGoals } from "./queueAndGoals.ts";

export interface DeliveryLaneHost {
  readonly processOwner: string;
  readonly providerIntentScope: Scope.Scope;
  readonly readQuarantinedProcessedThrough: (threadId: string) => Effect.Effect<number, unknown>;
  readonly recordQuarantinedProcessed: (event: OrchestrationEvent) => Effect.Effect<void, unknown>;
  readonly clearQuarantinedProcessedThrough: (threadId: string) => void;
  readonly withDeliveryOwnerLock: <A, E, R>(
    threadId: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, unknown, R>;
  readonly requireCursorAdvance: (
    event: Pick<OrchestrationEvent, "sequence">,
  ) => Effect.Effect<void, unknown>;
  readonly refreshCursor: Effect.Effect<void, unknown>;
  readonly runClaudeCacheResponseDelivery: (
    event: Extract<ProviderIntentEvent, { type: "thread.claude-cache-response-requested" }>,
    work: Effect.Effect<void, unknown, Scope.Scope>,
  ) => Effect.Effect<void, unknown, Scope.Scope>;
  readonly processDomainEvent: (
    event: ProviderIntentEvent,
  ) => Effect.Effect<void, unknown, Scope.Scope>;
  readonly processDomainEventSafely: (
    event: ProviderIntentEvent,
  ) => Effect.Effect<void, unknown, Scope.Scope>;
}

export function createDeliveryRecoveryRuntime(input: {
  readonly ctx: ReactorContext;
  readonly claudeCache: ClaudeCache;
  readonly controlsAndEdits: ControlsAndEdits;
  readonly queueAndGoals: QueueAndGoals;
  readonly laneHost: DeliveryLaneHost;
}) {
  const { ctx, claudeCache, controlsAndEdits, queueAndGoals, laneHost } = input;

  const surfaceTimedOutTurnStart = Effect.fnUntraced(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.turn-start-requested" }>,
    detail: string,
  ) {
    const session = (yield* ctx.resolveThreadShell(event.payload.threadId))?.session;
    if (session?.status !== "starting" || session.activeTurnId !== null) {
      return;
    }

    const createdAt = new Date().toISOString();
    if (event.payload.initialGoalStartedAt !== undefined) {
      yield* ctx.pauseActiveThreadGoal({
        threadId: event.payload.threadId,
        expectedGoalStartedAt: event.payload.initialGoalStartedAt,
      });
    }
    yield* ctx.setThreadSessionError({
      threadId: event.payload.threadId,
      runtimeMode: event.payload.runtimeMode,
      detail,
      expectedSession: {
        status: session.status,
        updatedAt: session.updatedAt,
      },
      createdAt,
    });
    yield* ctx.appendProviderFailureActivity({
      threadId: event.payload.threadId,
      kind: "provider.turn.start.failed",
      summary: "Provider turn start timed out",
      detail,
      turnId: null,
      createdAt,
      settlementStatus: "uncertain",
    });
  });

  const surfaceTimedOutGoalContinuation = Effect.fnUntraced(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.goal-continuation-requested" }>,
    detail: string,
  ) {
    const createdAt = new Date().toISOString();
    if (event.payload.usageLimitRecovery) {
      yield* ctx.orchestrationEngine.dispatch({
        type: "thread.usage-limit.cancel",
        commandId: serverCommandId("usage-limit-timeout"),
        threadId: event.payload.threadId,
        recoveryId: event.payload.usageLimitRecovery.id,
        createdAt,
      });
    }

    const thread = yield* ctx.resolveThreadShell(event.payload.threadId);
    if (thread?.session?.status === "starting" && thread.session.activeTurnId === null) {
      yield* ctx.setThreadSessionError({
        threadId: event.payload.threadId,
        runtimeMode: thread.runtimeMode,
        detail,
        expectedSession: {
          status: thread.session.status,
          updatedAt: thread.session.updatedAt,
        },
        createdAt,
      });
    }
    const manualResume = event.payload.trigger === "manual-resume";
    yield* ctx.appendProviderFailureActivity({
      threadId: event.payload.threadId,
      kind: "provider.turn.start.failed",
      summary: manualResume ? "Resume timed out" : "Goal continuation timed out",
      detail,
      turnId: null,
      createdAt,
      settlementStatus: "uncertain",
    });
    if (!manualResume) {
      yield* ctx.pauseActiveThreadGoal({
        threadId: event.payload.threadId,
        expectedGoalStartedAt: event.payload.goalStartedAt,
      });
    }
  });

  const recoverQueuedTurnSafely = (
    event: Extract<OrchestrationEvent, { type: "thread.turn-queued" | "thread.activity-appended" }>,
  ) =>
    Effect.gen(function* () {
      if (event.type === "thread.turn-queued") {
        const delivery = yield* ctx.deliveryRepository.getDelivery({
          consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
          eventSequence: event.sequence,
        });
        if (Option.isNone(delivery) || delivery.value.state !== "succeeded") return;
      } else {
        // The failure can arrive while a rejected promotion still owns the claim.
        const draining = ctx.drainingQueuedTurns.get(event.payload.threadId);
        if (draining) yield* Deferred.await(draining);
        if (
          !(yield* ctx.queuedTurnPromotions.listPendingThreadIds).includes(event.payload.threadId)
        )
          return;
      }
      yield* queueAndGoals.recoverQueuedTurnPromotionsForThread(event.payload.threadId);
    }).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause);
        }
        // The promotion row is already durable: startup recovery or a later terminal event retries the drain without replaying the enqueue.
        return Effect.logWarning("provider command reactor failed queued-turn recovery drain", {
          eventSequence: event.sequence,
          threadId: event.payload.threadId,
          cause: Cause.pretty(cause),
        });
      }),
    );

  const isThreadQuarantined = Effect.fnUntraced(function* (threadId: string) {
    if (ctx.quarantinedThreads.has(threadId)) return true;
    const blocker = yield* ctx.deliveryRepository.firstBlockingDeliveryForThread({
      consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
      threadId,
    });
    if (Option.isNone(blocker)) return false;
    ctx.quarantinedThreads.add(threadId);
    return true;
  });

  const withClaudeSendRecoverySafe = <A, E, R>(
    event: ProviderIntentEvent,
    reconciliation: Effect.Effect<A, E, R>,
  ) => {
    let committing = false;
    const commit = Effect.suspend(() => {
      committing = true;
      return reconciliation;
    });
    return Effect.gen(function* () {
      if (!isRecoverySendEvent(event)) return yield* commit;
      const refuse = (reason: "stop-required" | "stop-unconfirmed") =>
        Effect.fail(new ProviderDeliveryRecoveryError({ reason }));
      const thread = yield* ctx.resolveThreadShell(event.payload.threadId);
      const provider = yield* ctx.readRecoverySendProvider(event, thread);
      if (provider !== "claudeAgent") return yield* commit;
      const owner = yield* ctx.resolveProviderSessionThread(event.payload.threadId);
      if (thread && owner && owner.id !== thread.id) return yield* commit;
      const readTarget = ctx.providerService.getRuntimeSessionStopTarget;
      const withTarget = ctx.providerService.withRuntimeSessionStopTarget;
      const readRetained = ctx.providerService.listRetainedSessions;
      const readWork = ctx.providerService.hasLiveRuntimeTasks;
      if (!thread || !owner || !readTarget || !withTarget || !readRetained || !readWork) {
        return yield* refuse("stop-unconfirmed");
      }
      const inspect = (target: ProviderRuntimeSessionStopTarget) =>
        Effect.gen(function* () {
          const [sessions, retained, hasWork] = yield* Effect.all([
            ctx.providerService.listSessions(),
            readRetained(),
            readWork({ threadId: owner.id }),
          ]);
          return { target, sessions, retained, hasWork };
        });
      const locallyEmpty = (observation: {
        target: ProviderRuntimeSessionStopTarget;
        sessions: ReadonlyArray<{ readonly threadId: string }>;
        retained: ReadonlyArray<{ readonly threadId: string }>;
        hasWork: boolean;
      }) =>
        observation.target.session === null &&
        !observation.hasWork &&
        !observation.sessions.some((session) => session.threadId === owner.id) &&
        !observation.retained.some((session) => session.threadId === owner.id);
      const initial = yield* inspect(yield* readTarget({ threadId: owner.id }));
      const target = initial.target;
      if (target.session !== null) return yield* refuse("stop-required");
      if (!locallyEmpty(initial)) return yield* refuse("stop-unconfirmed");
      const inherited =
        target.lifecycleGeneration !== null &&
        target.inheritedLifecycleGeneration === target.lifecycleGeneration;
      const receipt = target.stopControlReceipt;
      if (!inherited) {
        if (
          !receipt ||
          receipt.providerThreadId !== undefined ||
          receipt.retiredLifecycleGeneration === undefined ||
          receipt.retiredLifecycleGeneration !== target.lifecycleGeneration
        ) {
          return yield* refuse("stop-unconfirmed");
        }
        const highWater = yield* ctx.orchestrationEngine.getEventHighWaterSequence;
        const matchingStop = yield* ctx.orchestrationEngine
          .readThreadEventsThrough(owner.id, event.sequence, highWater, [
            "thread.turn-interrupt-requested",
            "thread.session-stop-requested",
          ])
          .pipe(
            Stream.filter(
              (candidate) =>
                (candidate.type === "thread.turn-interrupt-requested" ||
                  candidate.type === "thread.session-stop-requested") &&
                turnStartKeyForEvent(candidate) === receipt.controlRequestId,
            ),
            Stream.runHead,
          );
        if (Option.isNone(matchingStop)) return yield* refuse("stop-unconfirmed");
      }
      return yield* withTarget({ threadId: owner.id }, (confirmed) =>
        Effect.gen(function* () {
          // Do not reacquire the lifecycle lock here. Only local reads and the
          // delivery SQL mutation belong in this lease; replay runs afterwards.
          const final = yield* inspect(confirmed);
          if (
            !locallyEmpty(final) ||
            confirmed.lifecycleGeneration !== target.lifecycleGeneration ||
            (inherited
              ? confirmed.inheritedLifecycleGeneration !== target.lifecycleGeneration
              : confirmed.stopControlReceipt?.controlRequestId !== receipt?.controlRequestId ||
                confirmed.stopControlReceipt?.retiredLifecycleGeneration !==
                  target.lifecycleGeneration)
          ) {
            return yield* refuse("stop-unconfirmed");
          }
          return yield* commit;
        }),
      );
    }).pipe(
      Effect.timeoutOption(PROVIDER_COMMAND_INTERRUPT_TIMEOUT),
      Effect.flatMap((result) =>
        Option.isSome(result)
          ? Effect.succeed(result.value)
          : committing
            ? Effect.fail(
                new Error(
                  "Delivery reconciliation did not finish. Refresh the blocker before trying again.",
                ),
              )
            : Effect.fail(new ProviderDeliveryRecoveryError({ reason: "stop-unconfirmed" })),
      ),
      Effect.catchCause((cause) => {
        if (committing || Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
        const error = Option.getOrUndefined(Cause.findErrorOption(cause));
        return Effect.fail(
          error instanceof ProviderDeliveryRecoveryError
            ? error
            : new ProviderDeliveryRecoveryError({ reason: "stop-unconfirmed" }),
        );
      }),
    );
  };

  const surfaceQuarantinedThreadBlock = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly detail: string;
  }) {
    if (!(yield* ctx.resolveThreadShell(input.threadId))) return;
    const detail = formatProviderDeliveryBlockDetail(input.detail);
    const session = yield* ctx.readLatestThreadSession(input.threadId);
    const createdAt = new Date().toISOString();
    if (session === null) {
      yield* ctx.setThreadSessionError({
        threadId: input.threadId,
        detail,
        createdAt,
      });
      return;
    }
    if (session.lastError === detail) return;
    yield* ctx
      .setThreadSession({
        threadId: input.threadId,
        expectedSession: { status: session.status, updatedAt: session.updatedAt },
        session: { ...session, lastError: detail, updatedAt: createdAt },
        createdAt,
      })
      .pipe(
        Effect.catchTag("OrchestrationCommandInvariantError", (error) =>
          error.detail ===
          `Thread '${input.threadId}' session changed before the conditional update.`
            ? Effect.void
            : Effect.fail(error),
        ),
      );
  });

  const settleTerminalFailure = Effect.fnUntraced(function* (input: {
    readonly event: ProviderIntentEvent;
    readonly claimOwner: string;
    readonly state: "dead" | "uncertain";
    readonly detail: string;
  }) {
    ctx.acceptedCompletionContexts.delete(input.event.sequence);
    yield* Effect.logError("provider command delivery entered terminal failure", {
      eventType: input.event.type,
      eventSequence: input.event.sequence,
      threadId: input.event.payload.threadId,
      state: input.state,
      detail: input.detail,
    });
    const settled = yield* ctx.deliveryRepository.markTerminalFailure({
      consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
      eventSequence: input.event.sequence,
      expectedClaimOwner: input.claimOwner,
      state: input.state,
      error: input.detail,
      updatedAt: new Date().toISOString(),
    });
    if (!settled) {
      return yield* Effect.die(
        new Error(
          `Provider command delivery ${input.event.sequence} lost terminal settlement ownership`,
        ),
      );
    }
    ctx.quarantinedThreads.add(input.event.payload.threadId);
    yield* surfaceQuarantinedThreadBlock({
      threadId: input.event.payload.threadId,
      detail: input.detail,
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("failed to surface quarantined-thread block", {
          threadId: input.event.payload.threadId,
          cause: Cause.pretty(cause),
        }),
      ),
    );
    if (input.event.type === "thread.claude-cache-response-requested") {
      const review = (yield* ctx.resolveThreadShell(input.event.payload.threadId))
        ?.claudeCacheReview;
      if (review?.reviewId === input.event.payload.review.reviewId) {
        yield* ctx.setClaudeCacheReview(
          input.event.payload.threadId,
          { ...review, status: "uncertain", error: input.detail },
          review.reviewId,
        );
      }
    }
    yield* laneHost.recordQuarantinedProcessed(input.event);
    yield* laneHost.requireCursorAdvance(input.event);
  });

  const skipQuarantinedSideEffect = Effect.fnUntraced(function* (event: ProviderIntentEvent) {
    if (
      !isProviderSideEffectIntent(event) ||
      isQuarantineExemptProviderIntent(event) ||
      !(yield* isThreadQuarantined(event.payload.threadId))
    ) {
      return false;
    }
    if (event.sequence <= (yield* laneHost.readQuarantinedProcessedThrough(event.aggregateId))) {
      yield* laneHost.requireCursorAdvance(event);
      return true;
    }
    yield* Effect.logWarning("provider command skipped for quarantined thread", {
      eventType: event.type,
      eventSequence: event.sequence,
      threadId: event.payload.threadId,
    });
    // A skipped turn start reads as an infinite "Thinking"; surface the block and settle the session.
    if (
      event.type === "thread.turn-start-requested" ||
      event.type === "thread.message-edit-resend-requested"
    ) {
      yield* Effect.gen(function* () {
        const blocker = yield* ctx.deliveryRepository.firstBlockingDeliveryForThread({
          consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
          threadId: event.payload.threadId,
        });
        const blockerDetail =
          Option.isSome(blocker) && blocker.value.lastError !== null
            ? blocker.value.lastError
            : "an earlier provider command failed";
        const createdAt = new Date().toISOString();
        yield* ctx.appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind: "provider.turn.start.failed",
          summary: PROVIDER_DELIVERY_BLOCK_SUMMARY,
          detail: `The message was not sent to the provider. Blocking failure: ${blockerDetail}`,
          turnId: null,
          createdAt,
        });
        yield* ctx.setThreadSessionError({
          threadId: event.payload.threadId,
          detail: formatProviderDeliveryBlockDetail(blockerDetail),
          createdAt,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("failed to surface quarantined-thread skip", {
            threadId: event.payload.threadId,
            cause: Cause.pretty(cause),
          }),
        ),
      );
    }
    yield* laneHost.recordQuarantinedProcessed(event);
    yield* laneHost.requireCursorAdvance(event);
    return true;
  });

  const skipUnavailableProviderOwner = Effect.fnUntraced(function* (event: ProviderIntentEvent) {
    if ((yield* ctx.resolveDeliverySessionThread(event.payload.threadId)) !== null) return false;
    if (
      event.type === "thread.turn-queued" &&
      !(yield* ctx.resolveThreadShell(event.payload.threadId))
    )
      return false;
    if (event.type === "thread.deleted") {
      yield* laneHost.processDomainEventSafely(event);
      return true;
    }
    const key = {
      consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
      eventSequence: event.sequence,
    };
    let existing = yield* ctx.deliveryRepository.getDelivery(key);
    // A live claim still owns the row: keep its position pending; acknowledging would strand an inflight call without a reconciliation record.
    while (Option.isSome(existing) && existing.value.state === "inflight") {
      const expiresAt = Date.parse(existing.value.claimExpiresAt ?? "");
      const remainingMs = Number.isFinite(expiresAt) ? expiresAt - Date.now() : 0;
      if (remainingMs <= 0) break;
      yield* awaitInflightClaimSettlement({
        readClaim: () =>
          ctx.deliveryRepository
            .getDelivery(key)
            .pipe(Effect.map(Option.getOrUndefined), Effect.orDie),
        deadlineMs: remainingMs,
      });
      existing = yield* ctx.deliveryRepository.getDelivery(key);
    }
    if (Option.isSome(existing) && existing.value.state !== "retry") {
      if (existing.value.state === "inflight") {
        const settled = yield* ctx.deliveryRepository.markTerminalFailure({
          ...key,
          expectedClaimOwner: existing.value.claimOwner ?? "",
          state: "uncertain",
          error: "Provider session owner is unavailable; the expired command was not replayed.",
          updatedAt: new Date().toISOString(),
        });
        if (!settled)
          return yield* Effect.die(
            new Error(`Stale delivery ${event.sequence} lost settlement ownership`),
          );
      }
    } else if (isClaimedProviderIntent(event)) {
      const claimOwner = `${laneHost.processOwner}:${event.sequence}`;
      const now = new Date().toISOString();
      const claimed = yield* ctx.deliveryRepository.claim({
        ...key,
        threadId: event.payload.threadId,
        claimOwner,
        claimedAt: now,
        claimExpiresAt: now,
      });
      if (Option.isNone(claimed))
        return yield* Effect.die(
          new Error(`Stale delivery ${event.sequence} could not be claimed`),
        );
      const settled = yield* ctx.deliveryRepository.markTerminalFailure({
        ...key,
        expectedClaimOwner: claimOwner,
        state: "dead",
        error: "Provider session owner is missing or deleted; command was not executed.",
        updatedAt: now,
      });
      if (!settled)
        return yield* Effect.die(
          new Error(`Stale delivery ${event.sequence} lost settlement ownership`),
        );
    }
    yield* laneHost.recordQuarantinedProcessed(event);
    yield* ctx.settleUnavailableProviderThread(event.payload.threadId);
    return true;
  });

  // An interrupt in flight in a dead process targeted an ended binding: never replay it or let it quarantine the thread.
  const settleExpiredForeignInterruptClaim = Effect.fnUntraced(function* (input: {
    readonly event: Extract<ProviderIntentEvent, { type: "thread.turn-interrupt-requested" }>;
    readonly expiredOwner: string;
  }) {
    const { event } = input;
    const settledAt = new Date().toISOString();
    const marked = yield* ctx.deliveryRepository.markTerminalFailure({
      consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
      eventSequence: event.sequence,
      expectedClaimOwner: input.expiredOwner,
      state: "uncertain",
      error: PROVIDER_COMMAND_CLAIM_EXPIRED_DETAIL,
      updatedAt: settledAt,
    });
    if (!marked) {
      return yield* Effect.die(
        new Error(`Provider command delivery ${event.sequence} lost terminal settlement ownership`),
      );
    }
    const reconciled = yield* ctx.deliveryRepository.reconcile({
      reconciliationId: crypto.randomUUID(),
      consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
      eventSequence: event.sequence,
      threadId: event.payload.threadId,
      expectedState: "uncertain",
      outcome: "abandon",
      reconciledBy: "system:provider-command-reactor",
      note: EXPIRED_INTERRUPT_CLAIM_NOTE,
      reconciledAt: settledAt,
    });
    yield* Effect.logWarning(
      Option.isSome(reconciled)
        ? "provider interrupt claimed by an earlier server process expired; settled without replay"
        : "provider interrupt claimed by an earlier server process expired; its blocker is left for startup recovery",
      {
        eventSequence: event.sequence,
        threadId: event.payload.threadId,
        expiredOwner: input.expiredOwner,
      },
    );
    yield* laneHost.requireCursorAdvance(event);
  });

  const hasUnsettledProviderWork = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (hasProjectedProviderWork(yield* ctx.resolveThreadShell(threadId))) return true;
    const providerOwner = yield* ctx.resolveDeliverySessionThread(threadId);
    if (providerOwner?.id !== threadId && hasProjectedProviderWork(providerOwner)) return true;
    const owner = providerOwner?.id ?? threadId;
    const sessions = yield* ctx.providerService.listSessions();
    return sessions.some(
      (session) =>
        session.threadId === owner && session.status !== "closed" && session.status !== "error",
    );
  });

  const settleExpiredForeignSendClaim = Effect.fnUntraced(function* (input: {
    readonly event: ReturnType<typeof isSendIntentEvent> extends never
      ? never
      : Extract<
          ProviderIntentEvent,
          { type: "thread.turn-start-requested" | "thread.message-edit-resend-requested" }
        >;
    readonly expiredOwner: string;
  }) {
    const { event } = input;
    const settledAt = new Date().toISOString();
    const marked = yield* ctx.deliveryRepository.markTerminalFailure({
      consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
      eventSequence: event.sequence,
      expectedClaimOwner: input.expiredOwner,
      state: "uncertain",
      error: PROVIDER_COMMAND_CLAIM_EXPIRED_DETAIL,
      updatedAt: settledAt,
    });
    if (!marked) {
      return yield* Effect.die(
        new Error(`Provider command delivery ${event.sequence} lost terminal settlement ownership`),
      );
    }
    const reconciled = yield* ctx.deliveryRepository.reconcile({
      reconciliationId: crypto.randomUUID(),
      consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
      eventSequence: event.sequence,
      threadId: event.payload.threadId,
      expectedState: "uncertain",
      outcome: "abandon",
      reconciledBy: "system:provider-command-reactor",
      note: EXPIRED_SEND_CLAIM_NOTE,
      reconciledAt: settledAt,
    });
    if (Option.isSome(reconciled)) {
      ctx.quarantinedThreads.delete(event.payload.threadId);
      yield* ctx
        .setThreadSessionError({
          threadId: event.payload.threadId,
          detail: EXPIRED_SEND_RECOVERY_DETAIL,
          createdAt: settledAt,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("failed to surface recovered provider send", {
              threadId: event.payload.threadId,
              cause: Cause.pretty(cause),
            }),
          ),
        );
    }
    yield* Effect.logWarning(
      Option.isSome(reconciled)
        ? "provider send claimed by an earlier server process expired; settled without replay"
        : "provider send claimed by an earlier server process expired; its blocker is left for startup recovery",
      {
        eventSequence: event.sequence,
        threadId: event.payload.threadId,
        expiredOwner: input.expiredOwner,
      },
    );
    yield* laneHost.requireCursorAdvance(event);
  });

  const processClaimedProviderIntent = Effect.fnUntraced(function* (event: ProviderIntentEvent) {
    const threadId = event.payload.threadId;
    const handoff = readProviderHandoff(event);
    const blockedHandoff = handoff !== undefined && (yield* isThreadQuarantined(threadId));
    if (!blockedHandoff && (yield* skipQuarantinedSideEffect(event))) return;

    let existing = yield* ctx.deliveryRepository.getDelivery({
      consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
      eventSequence: event.sequence,
    });
    if (Option.isSome(existing)) {
      const response = ctx.pendingClaudeCacheResponses.get(event.sequence);
      if (response) yield* Deferred.succeed(response.admitted, undefined);
    }
    while (Option.isSome(existing)) {
      if (existing.value.state === "succeeded") {
        yield* laneHost.requireCursorAdvance(event);
        return;
      }
      if (existing.value.state === "dead" || existing.value.state === "uncertain") {
        ctx.quarantinedThreads.add(threadId);
        yield* laneHost.recordQuarantinedProcessed(event);
        yield* laneHost.requireCursorAdvance(event);
        return;
      }
      if (existing.value.state === "inflight") {
        const expiresAt = Date.parse(existing.value.claimExpiresAt ?? "");
        const remainingMs = Number.isFinite(expiresAt) ? Math.max(0, expiresAt - Date.now()) : 0;
        if (remainingMs > 0) {
          const waitStartedAt = Date.now();
          let lastKnown = Option.getOrUndefined(existing);
          const latest = yield* awaitInflightClaimSettlement({
            readClaim: () =>
              ctx.deliveryRepository
                .getDelivery({
                  consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
                  eventSequence: event.sequence,
                })
                .pipe(
                  Effect.map((record) => {
                    lastKnown = Option.getOrUndefined(record);
                    return Option.getOrUndefined(record);
                  }),
                  Effect.orElseSucceed(() => lastKnown),
                ),
            deadlineMs: remainingMs,
          });
          if (latest?.state === "succeeded") {
            const waitedMs = Date.now() - waitStartedAt;
            yield* Effect.logDebug(
              "provider command delivery settled while waiting out a prior claim",
              {
                eventSequence: event.sequence,
                threadId,
                waitedMs,
                savedMs: Math.max(0, remainingMs - waitedMs),
              },
            );
          }
          // The wait budget is not lease expiry: re-read before classifying, and never settle from a cached snapshot after a failed read.
          existing = yield* ctx.deliveryRepository.getDelivery({
            consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
            eventSequence: event.sequence,
          });
          continue;
        }
        const expiredOwner = existing.value.claimOwner ?? "";
        if (
          event.type === "thread.claude-cache-response-requested" &&
          event.payload.decision === "compact"
        ) {
          const review = (yield* ctx.resolveThreadShell(threadId))?.claudeCacheReview;
          if (
            review?.compactionResponseEventSequence === event.sequence &&
            review.compactionTurnId &&
            (yield* claudeCache.readClaudeCompactionTerminal(threadId, review.compactionTurnId))
          ) {
            const completed = yield* ctx.deliveryRepository.complete({
              consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
              eventSequence: event.sequence,
              claimOwner: expiredOwner,
              completedAt: new Date().toISOString(),
            });
            if (completed) {
              yield* laneHost.refreshCursor;
              return;
            }
          }
        }
        if (event.type === "thread.turn-start-requested") {
          const review = (yield* ctx.resolveThreadShell(threadId))?.claudeCacheReview;
          if (
            review?.sourceEventSequence === event.sequence &&
            review.messageId === event.payload.messageId
          ) {
            const completed = yield* ctx.deliveryRepository.complete({
              consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
              eventSequence: event.sequence,
              claimOwner: expiredOwner,
              completedAt: new Date().toISOString(),
            });
            if (completed) {
              yield* laneHost.refreshCursor;
              return;
            }
          }
        }
        if (
          event.type === "thread.turn-interrupt-requested" &&
          !expiredOwner.startsWith(`${laneHost.processOwner}:`)
        ) {
          yield* settleExpiredForeignInterruptClaim({ event, expiredOwner });
          return;
        }
        if (
          isSendIntentEvent(event) &&
          !expiredOwner.startsWith(`${laneHost.processOwner}:`) &&
          !(yield* hasUnsettledProviderWork(threadId))
        ) {
          yield* settleExpiredForeignSendClaim({ event, expiredOwner });
          return;
        }
        if (!isReplaySafeClaimedProviderIntent(event)) {
          yield* settleTerminalFailure({
            event,
            claimOwner: expiredOwner,
            state: "uncertain",
            detail: PROVIDER_COMMAND_CLAIM_EXPIRED_DETAIL,
          });
          return;
        }
        const requeued = yield* ctx.deliveryRepository.requeueExpired({
          consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
          eventSequence: event.sequence,
          expectedClaimOwner: expiredOwner,
          now: new Date().toISOString(),
          error: "Replay-safe provider command claim expired before settlement.",
        });
        if (!requeued) {
          return yield* Effect.die(
            new Error(
              `Replay-safe provider command delivery ${event.sequence} could not be requeued`,
            ),
          );
        }
      }
      break;
    }

    while (true) {
      const claimOwner = `${laneHost.processOwner}:${event.sequence}`;
      const claimed = yield* ctx.deliveryRepository.claim({
        consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
        eventSequence: event.sequence,
        threadId,
        claimOwner,
        claimedAt: new Date().toISOString(),
        claimExpiresAt: new Date(Date.now() + PROVIDER_COMMAND_CLAIM_LEASE_MS).toISOString(),
      });
      if (Option.isNone(claimed)) {
        return yield* Effect.die(
          new Error(`Provider command delivery ${event.sequence} could not be claimed`),
        );
      }

      const cacheResponse = ctx.pendingClaudeCacheResponses.get(event.sequence);
      if (cacheResponse) yield* Deferred.succeed(cacheResponse.admitted, undefined);
      // Handoff bounds its own native calls; its metadata writes must settle before the claim is acknowledged.
      const workerResult = yield* handoff
        ? (blockedHandoff
            ? Effect.gen(function* () {
                const thread = yield* ctx.resolveThreadShell(threadId);
                if (!thread) return;
                yield* controlsAndEdits.failProviderHandoff(
                  handoff,
                  PROVIDER_DELIVERY_BLOCK_SUMMARY,
                  handoff.occurredAt,
                );
              })
            : laneHost.processDomainEvent(event)
          ).pipe(Effect.exit, Effect.flatMap(reduceProviderCallExit))
        : runBoundedProviderCall({
            label: `The provider command '${event.type}'`,
            // Cache responses get a longer finite deadline for compaction, but a never-answering provider must still release its durable claim.
            timeout: cacheResponse ? ctx.cacheResponseTimeout : ctx.commandEventTimeout,
            call:
              cacheResponse &&
              event.type === "thread.claude-cache-response-requested" &&
              event.payload.decision === "continue"
                ? Effect.gen(function* () {
                    yield* ctx.cancelClaudeCompactionFromJournal(
                      event.payload.threadId,
                      event.sequence,
                      cacheResponse.cancelled,
                    );
                    if (yield* Deferred.isDone(cacheResponse.cancelled)) {
                      yield* ctx.setClaudeCacheReview(
                        event.payload.threadId,
                        {
                          ...event.payload.review,
                          status: "failed",
                          error: "The saved send was cancelled before delivery.",
                        },
                        event.payload.review.reviewId,
                      );
                      return yield* new ProviderAdapterValidationError({
                        provider: "claudeAgent",
                        operation: "thread.turn.start",
                        issue: "The saved send was cancelled before delivery.",
                      });
                    }
                    return yield* laneHost.processDomainEvent(event).pipe(
                      Effect.raceFirst(
                        Deferred.await(cacheResponse.cancelled).pipe(
                          // Controls or enqueue may have reached the provider; cancellation releases the lease for Stop but must not fake proof of rejection.
                          Effect.andThen(
                            Effect.die(
                              new Error(
                                "The saved send was interrupted before acceptance could be confirmed.",
                              ),
                            ),
                          ),
                        ),
                      ),
                    );
                  })
                : laneHost.processDomainEvent(event),
          });
      if (workerResult._tag === "timeout") {
        // The delivery lock is single-permit and process-wide, so a never-returning attempt is a total outage: settle uncertain and quarantine.
        if (event.type === "thread.turn-start-requested") {
          yield* surfaceTimedOutTurnStart(event, workerResult.detail).pipe(
            Effect.catchCause((cause) =>
              Effect.logError("failed to surface timed-out provider turn start", {
                eventSequence: event.sequence,
                threadId: event.payload.threadId,
                cause: Cause.pretty(cause),
              }),
            ),
          );
        } else if (event.type === "thread.goal-continuation-requested") {
          yield* surfaceTimedOutGoalContinuation(event, workerResult.detail).pipe(
            Effect.catchCause((cause) =>
              Effect.logError("failed to surface timed-out goal continuation", {
                eventSequence: event.sequence,
                threadId: event.payload.threadId,
                cause: Cause.pretty(cause),
              }),
            ),
          );
        }
        yield* settleTerminalFailure({
          event,
          claimOwner,
          state: "uncertain",
          detail: workerResult.detail,
        });
        return;
      }
      const outcome: ProviderAttemptOutcome =
        workerResult._tag === "ok" ? { _tag: "accepted" } : workerResult.outcome;

      switch (outcome._tag) {
        case "accepted":
        case "rejected": {
          if (outcome._tag === "rejected") {
            yield* Effect.logWarning("provider command was rejected before acceptance", {
              eventType: event.type,
              eventSequence: event.sequence,
              threadId,
              detail: outcome.detail,
            });
          }
          const completed = yield* ctx.gatewayOperations.completions.settleContext(
            event.sequence,
            ctx.acceptedCompletionContexts.has(event.sequence),
            ctx.deliveryRepository.complete({
              consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
              eventSequence: event.sequence,
              claimOwner,
              completedAt: new Date().toISOString(),
            }),
          );
          if (!completed) {
            return yield* Effect.die(
              new Error(`Provider command delivery ${event.sequence} lost settlement ownership`),
            );
          }
          ctx.acceptedCompletionContexts.delete(event.sequence);
          yield* laneHost.refreshCursor;
          return;
        }
        case "safe_retry": {
          if (claimed.value.attemptCount >= PROVIDER_COMMAND_SAFE_RETRY_LIMIT) {
            yield* settleTerminalFailure({
              event,
              claimOwner,
              state: "dead",
              detail: `Safe retry budget exhausted. ${outcome.detail}`,
            });
            return;
          }
          const retryable = yield* ctx.deliveryRepository.markRetryable({
            consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
            eventSequence: event.sequence,
            expectedClaimOwner: claimOwner,
            error: outcome.detail,
            updatedAt: new Date().toISOString(),
          });
          if (!retryable) {
            return yield* Effect.die(
              new Error(`Provider command delivery ${event.sequence} lost retry ownership`),
            );
          }
          yield* Effect.sleep(PROVIDER_COMMAND_SAFE_RETRY_DELAY);
          break;
        }
        case "uncertain":
          yield* settleTerminalFailure({
            event,
            claimOwner,
            state: "uncertain",
            detail: outcome.detail,
          });
          return;
      }
    }
  });

  const processUnclaimedProviderIntent = Effect.fnUntraced(function* (event: ProviderIntentEvent) {
    if (yield* skipQuarantinedSideEffect(event)) return;
    yield* laneHost.processDomainEventSafely(event);
    yield* laneHost.requireCursorAdvance(event);
  });

  // Safe retries bypass the ordered stream, but a retried queued-turn enqueue still needs its post-settlement recovery drain.
  const processClaimedProviderIntentWithRecovery = Effect.fnUntraced(function* (
    event: ProviderIntentEvent,
  ) {
    if (yield* skipUnavailableProviderOwner(event)) return;
    yield* processClaimedProviderIntent(event);
    if (event.type === "thread.turn-queued") {
      yield* recoverQueuedTurnSafely(event);
    }
    if (
      event.type === "thread.claude-cache-response-requested" &&
      event.payload.decision === "compact" &&
      !claudeCache.isRecoveringStartupCompactions()
    ) {
      const earlyTerminal = claudeCache.takeEarlyClaudeCompactionTerminal(event.payload.threadId);
      const review = yield* claudeCache.readClaudeCompactionAttempt(
        event.payload.threadId,
        event.sequence,
      );
      if (review?.compactionTurnId) {
        const terminal =
          earlyTerminal?.turnId === review.compactionTurnId
            ? earlyTerminal
            : yield* claudeCache.readClaudeCompactionTerminal(
                event.payload.threadId,
                review.compactionTurnId,
              );
        if (terminal) {
          // Reconciliation acquires the delivery lock itself. Never await it
          // inside the source's permit, including after an ambiguous start.
          yield* claudeCache.processClaudeCompactionTerminal(terminal).pipe(
            Effect.catchCause((cause) =>
              Effect.logError("Could not settle Claude compaction", {
                cause: Cause.pretty(cause),
              }),
            ),
            Effect.forkScoped,
          );
        }
      }
    }
  });

  const readProviderIntentEvent = Effect.fnUntraced(function* (eventSequence: number) {
    const event = yield* ctx.readOrchestrationEventAtSequence(eventSequence);
    if (event === undefined || event.sequence !== eventSequence || !isProviderIntentEvent(event)) {
      return yield* Effect.die(
        new Error(
          `Provider delivery ${eventSequence} has no matching provider-intent source event`,
        ),
      );
    }
    return event;
  });

  const replayQuarantinedThreadSideEffects = Effect.fnUntraced(function* (input: {
    readonly threadId: string;
    readonly afterSequence: number;
  }) {
    const replayThrough = yield* laneHost.readQuarantinedProcessedThrough(input.threadId);
    if (replayThrough <= input.afterSequence) return;
    let after = input.afterSequence;
    while (after < replayThrough) {
      const page = yield* ctx.orchestrationEngine
        .readThreadEventsThrough(input.threadId, after, replayThrough, providerIntentEventTypes, 32)
        .pipe(Stream.runCollect);
      if (page.length === 0) break;
      yield* Effect.forEach(
        page,
        (event) => {
          if (
            !isProviderIntentEvent(event) ||
            event.payload.threadId !== input.threadId ||
            !isProviderSideEffectIntent(event)
          ) {
            return Effect.void;
          }
          return isClaimedProviderIntent(event)
            ? processClaimedProviderIntentWithRecovery(event)
            : processUnclaimedProviderIntent(event);
        },
        { discard: true },
      );
      after = page[page.length - 1]!.sequence;
    }
    if (
      Option.isNone(
        yield* ctx.deliveryRepository.firstBlockingDeliveryForThread({
          consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
          threadId: input.threadId,
        }),
      )
    )
      laneHost.clearQuarantinedProcessedThrough(input.threadId);
  });

  const resumeRetryableDelivery = Effect.fnUntraced(function* (input: {
    readonly eventSequence: number;
    readonly threadId: string;
  }) {
    ctx.quarantinedThreads.delete(input.threadId);
    const event = yield* readProviderIntentEvent(input.eventSequence);
    if (!isClaimedProviderIntent(event)) {
      return yield* Effect.die(
        new Error(
          `Provider delivery ${input.eventSequence} does not own a claimed provider intent`,
        ),
      );
    }
    yield* processClaimedProviderIntentWithRecovery(event);
    const delivery = yield* ctx.deliveryRepository.getDelivery({
      consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
      eventSequence: input.eventSequence,
    });
    if (Option.isSome(delivery) && delivery.value.state === "succeeded") {
      ctx.quarantinedThreads.delete(input.threadId);
      yield* replayQuarantinedThreadSideEffects({
        threadId: input.threadId,
        afterSequence: input.eventSequence,
      });
    }
  });

  const reconcileDeliveryRuntime: ProviderCommandReactorShape["reconcileDelivery"] = (input) =>
    Effect.suspend(() => {
      let awaitCacheRetry: Effect.Effect<void, unknown> = Effect.void;
      return Effect.scoped(
        laneHost
          .withDeliveryOwnerLock(
            input.threadId,
            Effect.gen(function* () {
              const reconciledAt = new Date().toISOString();
              const delivery = yield* ctx.deliveryRepository.getDelivery({
                consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
                eventSequence: input.eventSequence,
              });
              if (
                Option.isNone(delivery) ||
                delivery.value.threadId !== input.threadId ||
                delivery.value.state !== input.expectedState
              )
                return null;
              const reconciledEvent = yield* readProviderIntentEvent(input.eventSequence);
              const review =
                reconciledEvent.type === "thread.claude-cache-response-requested"
                  ? (yield* ctx.resolveThreadShell(reconciledEvent.payload.threadId))
                      ?.claudeCacheReview
                  : undefined;
              const abandonsCompaction =
                input.outcome === "abandon" &&
                reconciledEvent.type === "thread.claude-cache-response-requested" &&
                reconciledEvent.payload.decision === "compact" &&
                review?.reviewId === reconciledEvent.payload.review.reviewId &&
                review.compactionResponseEventSequence === input.eventSequence &&
                review.compactionTurnId !== undefined;
              if (abandonsCompaction) {
                // Persist the hold before removing its delivery blocker. If the
                // process exits between writes, startup can finish reconciliation.
                yield* ctx.setClaudeCacheReview(
                  reconciledEvent.payload.threadId,
                  { ...review, status: "failed", error: LOST_CLAUDE_COMPACTION_ERROR },
                  review.reviewId,
                );
              }
              const reconciliation = ctx.deliveryRepository.reconcile({
                reconciliationId: crypto.randomUUID(),
                consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
                eventSequence: input.eventSequence,
                threadId: input.threadId,
                expectedState: input.expectedState,
                outcome: input.outcome,
                reconciledBy: input.reconciledBy,
                ...(input.note === undefined ? {} : { note: input.note }),
                reconciledAt,
              });
              const guardedSend =
                input.outcome === "abandon" &&
                delivery.value.state === "uncertain" &&
                isRecoverySendEvent(reconciledEvent);
              const reconciled = yield* guardedSend
                ? withClaudeSendRecoverySafe(reconciledEvent, reconciliation)
                : reconciliation;
              if (Option.isNone(reconciled)) return null;

              if (reconciledEvent.type === "thread.claude-cache-response-requested") {
                const review = (yield* ctx.resolveThreadShell(reconciledEvent.payload.threadId))
                  ?.claudeCacheReview;
                if (
                  review?.reviewId === reconciledEvent.payload.review.reviewId &&
                  !abandonsCompaction &&
                  !(
                    input.outcome === "accepted" &&
                    reconciledEvent.payload.decision === "compact" &&
                    review.compactionTurnId
                  )
                ) {
                  yield* ctx.setClaudeCacheReview(
                    reconciledEvent.payload.threadId,
                    input.outcome === "safe_retry"
                      ? { ...review, status: "responding", error: undefined }
                      : null,
                    review.reviewId,
                  );
                }
              }

              if (input.outcome === "safe_retry") {
                if (reconciledEvent.type === "thread.claude-cache-response-requested") {
                  const previousWorker = ctx.pendingClaudeCacheResponses.get(input.eventSequence);
                  if (previousWorker)
                    yield* Deferred.await(previousWorker.settled).pipe(Effect.ignore);
                  const settled = yield* Deferred.make<void, unknown>();
                  awaitCacheRetry = Deferred.await(settled);
                  yield* laneHost
                    .runClaudeCacheResponseDelivery(
                      reconciledEvent,
                      resumeRetryableDelivery(input).pipe(
                        Effect.onExit((exit) => Deferred.done(settled, exit)),
                      ),
                    )
                    .pipe(Scope.provide(laneHost.providerIntentScope));
                } else {
                  yield* resumeRetryableDelivery(input);
                }
              } else {
                ctx.quarantinedThreads.delete(input.threadId);
                const currentReview = (yield* ctx.resolveThreadShell(input.threadId))
                  ?.claudeCacheReview;
                const revokedCompaction =
                  reconciledEvent.type === "thread.claude-cache-response-requested" &&
                  reconciledEvent.payload.decision === "compact" &&
                  currentReview?.reviewId !== reconciledEvent.payload.review.reviewId;
                if (!revokedCompaction) {
                  yield* replayQuarantinedThreadSideEffects({
                    threadId: input.threadId,
                    afterSequence: input.eventSequence,
                  });
                }
                const remaining = yield* ctx.deliveryRepository.firstBlockingDeliveryForThread({
                  consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
                  threadId: input.threadId,
                });
                if (Option.isSome(remaining)) {
                  ctx.quarantinedThreads.add(input.threadId);
                  yield* surfaceQuarantinedThreadBlock({
                    threadId: input.threadId,
                    detail: remaining.value.lastError ?? "an earlier provider command failed",
                  });
                } else {
                  const session = yield* ctx.readLatestThreadSession(input.threadId);
                  const reconciledDetail = formatProviderDeliveryBlockDetail(
                    delivery.value.lastError ?? "an earlier provider command failed",
                  );
                  if (session?.lastError === reconciledDetail) {
                    const createdAt = new Date().toISOString();
                    yield* ctx
                      .setThreadSession({
                        threadId: input.threadId,
                        expectedSession: session,
                        session: {
                          ...session,
                          status:
                            session.status === "error" && session.activeTurnId === null
                              ? "stopped"
                              : session.status,
                          lastError: null,
                          updatedAt: createdAt,
                        },
                        createdAt,
                      })
                      .pipe(
                        Effect.catchTag("OrchestrationCommandInvariantError", (error) =>
                          error.detail ===
                          `Thread '${input.threadId}' session changed before the conditional update.`
                            ? Effect.void
                            : Effect.fail(error),
                        ),
                      );
                  }
                }
              }

              return reconciledAt;
            }),
          )
          .pipe(
            Effect.flatMap((reconciledAt) =>
              Effect.gen(function* () {
                if (reconciledAt === null) return null;
                yield* awaitCacheRetry;
                const finalDelivery = yield* ctx.deliveryRepository.getDelivery({
                  consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
                  eventSequence: input.eventSequence,
                });
                if (Option.isNone(finalDelivery) || finalDelivery.value.state === "inflight") {
                  return yield* Effect.die(
                    new Error(
                      `Provider delivery ${input.eventSequence} did not reach a reconciled state`,
                    ),
                  );
                }
                return {
                  eventSequence: input.eventSequence,
                  threadId: input.threadId,
                  outcome: input.outcome,
                  state: finalDelivery.value.state,
                  reconciledAt,
                };
              }),
            ),
          ),
      );
    }) as ReturnType<ProviderCommandReactorShape["reconcileDelivery"]>;

  const countSkippedPrompts = (input: {
    readonly threadId: ThreadId;
    readonly afterSequence: number;
  }) =>
    Effect.gen(function* () {
      const through = yield* laneHost.readQuarantinedProcessedThrough(input.threadId);
      let after = input.afterSequence;
      let count = 0;
      while (after < through) {
        const page = yield* ctx.orchestrationEngine
          .readThreadEventsThrough(
            input.threadId,
            after,
            through,
            ["thread.turn-start-requested", "thread.message-edit-resend-requested"],
            32,
          )
          .pipe(Stream.runCollect);
        if (page.length === 0) break;
        count += page.length;
        after = page[page.length - 1]!.sequence;
      }
      return count;
    });

  const isSettledQuitInterruptBlocker = Effect.fnUntraced(function* (
    blocker: ProviderBlockingDeliveryEvidence,
  ) {
    if (
      !blocker.lastError?.startsWith(
        "Error: Orchestration command admission is stopped (thread.activity.append, server:provider-failure-activity:",
      )
    ) {
      return false;
    }
    const intent = yield* readProviderIntentEvent(blocker.eventSequence);
    if (
      intent.type !== "thread.turn-interrupt-requested" ||
      intent.payload.requestedBy === "user" ||
      !intent.commandId?.startsWith(QUIT_RESUME_INTERRUPT_COMMAND_PREFIX)
    ) {
      return false;
    }

    const highWater = yield* ctx.orchestrationEngine.getEventHighWaterSequence;
    return yield* ctx.orchestrationEngine
      .readThreadEventsThrough(blocker.threadId, blocker.eventSequence, highWater, [
        "thread.session-set",
      ])
      .pipe(
        Stream.runFold(
          () => false,
          (settled, event) => {
            if (event.type !== "thread.session-set") return settled;
            const session = event.payload.session;
            if (
              session.activeTurnId !== null ||
              session.status === "running" ||
              session.status === "ready"
            ) {
              return false;
            }
            return (
              settled ||
              (event.occurredAt <= blocker.updatedAt &&
                session.status === "stopped" &&
                session.lastError === null)
            );
          },
        ),
      );
  });

  // Recover only proven pre-write failures, settled quits and interrupts from an earlier process; skipped prompts are surfaced, not replayed.
  const runStartupBlockerAutoHeal = Effect.gen(function* () {
    const startupRecoveryNotifiedThreads = new Set<ThreadId>();
    const startupRecoverySurfacedThreads = new Set<ThreadId>();
    const pageSize = 100;
    let afterEventSequence: number | undefined;
    while (true) {
      const startupBlockers = yield* ctx.deliveryRepository.listBlockingDeliveries({
        consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
        ...(afterEventSequence === undefined ? {} : { afterEventSequence }),
        limit: pageSize,
      });
      for (const blocker of startupBlockers) {
        if (
          (yield* ctx.resolveDeliverySessionThread(blocker.threadId)) === null &&
          (yield* skipUnavailableProviderOwner(
            yield* readProviderIntentEvent(blocker.eventSequence),
          ))
        )
          continue;
        const settledQuit = yield* isSettledQuitInterruptBlocker(blocker);
        const expiredInterrupt = !settledQuit && isExpiredInterruptClaimBlocker(blocker);
        const expiredSend =
          !settledQuit &&
          !expiredInterrupt &&
          isExpiredSendClaimBlocker(blocker) &&
          !(yield* hasUnsettledProviderWork(blocker.threadId));
        const refusedBypass =
          blocker.eventType === "thread.turn-start-requested" &&
          blocker.state === "uncertain" &&
          isLegacyClaudeBypassRejection(blocker.lastError) &&
          !(yield* hasUnsettledProviderWork(blocker.threadId));
        const recoveredControlOrSend = expiredInterrupt || expiredSend || refusedBypass;
        if (
          !settledQuit &&
          !recoveredControlOrSend &&
          !isSafeLegacyProviderBlocker(blocker.lastError)
        ) {
          // Surface a surviving blocker once per thread, or "Unblock thread" only appears after another message is skipped.
          if (!startupRecoverySurfacedThreads.has(blocker.threadId)) {
            startupRecoverySurfacedThreads.add(blocker.threadId);
            yield* surfaceQuarantinedThreadBlock({
              threadId: blocker.threadId,
              detail: blocker.lastError ?? "an earlier provider command failed",
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("failed to surface quarantined-thread block at startup", {
                  threadId: blocker.threadId,
                  cause: Cause.pretty(cause),
                }),
              ),
            );
          }
          continue;
        }
        const reconciled = yield* ctx.deliveryRepository.reconcile({
          reconciliationId: crypto.randomUUID(),
          consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
          eventSequence: blocker.eventSequence,
          threadId: blocker.threadId,
          expectedState: blocker.state,
          outcome: "abandon",
          reconciledBy: "system:provider-command-reactor",
          note: settledQuit
            ? "Intentional quit interrupt: provider stop was recorded before shutdown rejected its diagnostic; settled without replay."
            : expiredInterrupt
              ? EXPIRED_INTERRUPT_CLAIM_NOTE
              : expiredSend
                ? EXPIRED_SEND_CLAIM_NOTE
                : refusedBypass
                  ? "Claude refused bypass permissions before prompt admission. Settled without replay."
                  : "Recorded failure proves the provider never executed this command; settled at startup.",
          reconciledAt: new Date().toISOString(),
        });
        if (Option.isNone(reconciled)) continue;

        ctx.quarantinedThreads.delete(blocker.threadId);
        if (settledQuit || recoveredControlOrSend) {
          // Clear only the banner this blocker set; an expired interrupt's banner can sit on a session in any status.
          const remaining = yield* ctx.deliveryRepository.firstBlockingDeliveryForThread({
            consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
            threadId: blocker.threadId,
          });
          const session = (yield* ctx.resolveThreadShell(blocker.threadId))?.session;
          if (
            Option.isNone(remaining) &&
            session != null &&
            (session.status === "error" || recoveredControlOrSend) &&
            session.activeTurnId === null &&
            blocker.lastError !== null &&
            (session.lastError === formatProviderDeliveryBlockDetail(blocker.lastError) ||
              (refusedBypass &&
                session.lastError ===
                  formatProviderDeliveryBlockDetail(
                    sanitizeUserFacingErrorMessage(blocker.lastError, ""),
                  )))
          ) {
            const createdAt = new Date().toISOString();
            yield* ctx.setThreadSession({
              threadId: blocker.threadId,
              expectedSession: session,
              session: {
                ...session,
                status: session.status === "error" ? "stopped" : session.status,
                lastError: null,
                updatedAt: createdAt,
              },
              createdAt,
            });
          }
        }
        if (!startupRecoveryNotifiedThreads.has(blocker.threadId)) {
          const skippedPromptCount = yield* countSkippedPrompts({
            threadId: blocker.threadId,
            afterSequence: blocker.eventSequence,
          });
          if (expiredSend || skippedPromptCount > 0) {
            const single = skippedPromptCount === 1;
            const createdAt = new Date().toISOString();
            const skippedDetail =
              skippedPromptCount > 0
                ? `${skippedPromptCount} ${single ? "message was" : "messages were"} skipped while the thread was blocked. Resend ${single ? "it" : "them"} to continue.`
                : "";
            yield* ctx.appendProviderFailureActivity({
              threadId: blocker.threadId,
              kind: "provider.turn.start.failed",
              summary: expiredSend
                ? "Previous message delivery is uncertain"
                : "Previous messages were not sent",
              detail: (expiredSend
                ? [EXPIRED_SEND_RECOVERY_DETAIL, skippedDetail]
                : [skippedDetail]
              )
                .filter(Boolean)
                .join(" "),
              turnId: null,
              createdAt,
            });
            startupRecoveryNotifiedThreads.add(blocker.threadId);
          }
        }
        yield* Effect.logInfo("provider delivery blocker auto-healed at startup", {
          eventSequence: blocker.eventSequence,
          threadId: blocker.threadId,
          lastError: blocker.lastError,
        });
      }
      if (startupBlockers.length < pageSize) break;
      afterEventSequence = startupBlockers[startupBlockers.length - 1]?.eventSequence;
      if (afterEventSequence === undefined) break;
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("provider delivery blocker auto-heal failed", {
        cause: Cause.pretty(cause),
      }),
    ),
  );

  return {
    recoverQueuedTurnSafely,
    skipUnavailableProviderOwner,
    processClaimedProviderIntentWithRecovery,
    processUnclaimedProviderIntent,
    readProviderIntentEvent,
    resumeRetryableDelivery,
    reconcileDeliveryRuntime,
    runStartupBlockerAutoHeal,
  };
}
