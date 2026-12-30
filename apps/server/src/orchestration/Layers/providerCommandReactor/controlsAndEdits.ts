import {
  CommandId,
  EventId,
  type ModelSelection,
  type OrchestrationSession,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_HANDOFF_ACTIVITY_KIND,
  PROVIDER_HANDOFF_BACKGROUND_TASKS_REASON,
  PROVIDER_HANDOFF_FAILED_ACTIVITY_KIND,
  ProviderKind,
  ThreadId,
  TurnId,
} from "@qooqi/contracts";
import { computerActivationMetadata } from "../../../computer/computerActivation.ts";
import {
  collectTailTurnIds,
  failedTailTurnHintFor,
  resolveTailUserMessageEditTarget,
} from "@qooqi/shared/conversationEdit";
import { sanitizeUserFacingErrorMessage } from "@qooqi/shared/errorMessages";
import {
  resolveModelSelectionInstanceId,
  resolveProviderInstance,
} from "@qooqi/shared/providerInstances";
import { buildStalePendingRequestFailureDetail } from "@qooqi/shared/threadSummary";
import { QUIT_RESUME_INTERRUPT_COMMAND_PREFIX } from "@qooqi/shared/turnResume";
import { Cause, Duration, Effect, Exit, Option, Schema, Stream } from "effect";

import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterValidationError,
  type ProviderServiceError,
} from "../../../provider/Errors.ts";
import type { ProviderRuntimeSessionStopTarget } from "../../../provider/Services/ProviderService.ts";
import { MATE_DELEGATION_STOP_COMMAND_PREFIX } from "../../commandInvariants.ts";
import {
  OrchestrationCommandInternalError,
  OrchestrationCommandInvariantError,
  OrchestrationCommandPreviouslyRejectedError,
  type OrchestrationDispatchError,
  threadModelSelectionChangedDetail,
} from "../../Errors.ts";
import { buildPriorTranscriptBootstrapText } from "../../handoff.ts";
import type { ProviderIntentEvent } from "../../providerIntentClassification.ts";
import {
  type BoundedProviderCallResult,
  DEFAULT_RUNTIME_MODE,
  type InteractionResponseEvent,
  PROVIDER_COMMAND_INTERRUPT_TIMEOUT,
  PROVIDER_COMMAND_STOP_TIMEOUT,
  type ProviderHandoffRequest,
  editResendTurnStartKey,
  hasLiveProviderWork,
  interactionFailureSettlementStatus,
  isStaleProviderControl,
  isUnavailableInteractionRuntime,
  isUnknownPendingApprovalRequestError,
  isUnknownPendingUserInputRequestError,
  isUnrecordedStopTarget,
  matchesProviderSessionState,
  modelSelectionJson,
  persistsPriorTranscriptBootstrap,
  resolveSubagentProviderThreadId,
  runBoundedProviderCall,
  serverCommandId,
  stopPersistenceError,
  turnStartKeyForEvent,
} from "./classify.ts";
import type { ReactorContext } from "./context.ts";
import type { SessionEnsure } from "./sessionEnsure.ts";

function handoffPayload(input: ProviderHandoffRequest) {
  return {
    sourceProvider: input.sourceModelSelection.provider,
    sourceModel: input.sourceModelSelection.model,
    targetProvider: input.targetModelSelection.provider,
    targetModel: input.targetModelSelection.model,
    sourceModelSelection: modelSelectionJson(input.sourceModelSelection),
    targetModelSelection: modelSelectionJson(input.targetModelSelection),
  };
}

export function createControlsAndEdits(ctx: ReactorContext, sessionEnsure: SessionEnsure) {
  const readRuntimeStopTarget = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly createdAt: string;
  }) {
    const owner = yield* ctx.resolveProviderSessionThread(input.threadId);
    const observation: { target?: ProviderRuntimeSessionStopTarget } = {};
    const read = ctx.providerService.getRuntimeSessionStopTarget;
    const result = read
      ? yield* runBoundedProviderCall({
          label: "The provider Stop target observation",
          timeout: PROVIDER_COMMAND_INTERRUPT_TIMEOUT,
          call: read({ threadId: owner?.id ?? input.threadId }).pipe(
            Effect.mapError(stopPersistenceError),
            Effect.tap((value) =>
              Effect.sync(() => {
                observation.target = value;
              }),
            ),
          ),
        })
      : undefined;
    if (result?._tag === "ok" && observation.target) return observation.target;
    if (result?._tag === "failed" && result.outcome._tag === "safe_retry")
      return yield* Effect.failCause(result.cause);
    const detail =
      result?._tag === "timeout"
        ? result.detail
        : result?._tag === "failed"
          ? result.outcome.detail
          : "The cursor-preserving runtime stop is unavailable.";
    yield* ctx.appendProviderFailureActivity({
      threadId: input.threadId,
      kind: "provider.session.stop.failed",
      summary: "Provider session stop failed",
      detail,
      turnId: null,
      createdAt: input.createdAt,
      settlementStatus: "uncertain",
    });
    return yield* new ProviderAdapterRequestError({
      provider: owner?.modelSelection.provider ?? "provider",
      method: "runtime-stop-observation",
      detail,
    });
  });

  const processThreadSessionStop = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly createdAt: string;
    readonly interruptEscalated?: boolean;
    readonly expectedSession?: OrchestrationSession;
    readonly expectedLifecycleGeneration?: string | null;
    readonly controlRequestId?: string;
    readonly onlyIfNoActiveTurn?: true;
    readonly preserveQueuedWork?: boolean;
  }) {
    const thread = yield* ctx.resolveThreadShell(input.threadId);
    const providerThread = yield* ctx.resolveProviderSessionThread(input.threadId);
    if (!thread) {
      return;
    }
    if (
      input.expectedSession &&
      !matchesProviderSessionState(thread.session, input.expectedSession)
    )
      return;

    const providerThreadId =
      providerThread !== null
        ? resolveSubagentProviderThreadId(thread.id, providerThread.id)
        : undefined;
    const isRunningChild =
      providerThread !== null &&
      providerThread.id !== thread.id &&
      providerThreadId !== undefined &&
      thread.session?.status === "running" &&
      thread.session.activeTurnId !== null &&
      providerThread.session !== null &&
      providerThread.session.status !== "stopped";
    const interruptChildRuntime = () =>
      runBoundedProviderCall({
        label: "The provider interrupt",
        timeout: PROVIDER_COMMAND_INTERRUPT_TIMEOUT,
        call: ctx.providerService
          .interruptTurn({
            threadId: providerThread?.id ?? thread.id,
            ...(thread.session?.activeTurnId ? { turnId: thread.session.activeTurnId } : {}),
            ...(providerThreadId !== undefined ? { providerThreadId } : {}),
            ...(input.controlRequestId !== undefined
              ? { controlRequestId: input.controlRequestId }
              : {}),
            ...(input.expectedLifecycleGeneration !== undefined
              ? { expectedLifecycleGeneration: input.expectedLifecycleGeneration }
              : {}),
          })
          .pipe(
            Effect.mapError((error) =>
              input.controlRequestId !== undefined ? stopPersistenceError(error) : error,
            ),
          ),
      });
    let conditionalChildInterrupt: BoundedProviderCallResult<ProviderServiceError> | undefined;

    const stopOwnedRuntime = Effect.gen(function* () {
      const ownsProviderSession = providerThread !== null && providerThread.id === thread.id;
      if (
        ownsProviderSession &&
        (input.expectedLifecycleGeneration !== undefined ||
          (thread.session && thread.session.status !== "stopped"))
      ) {
        if (!ctx.providerService.stopRuntimeSession) {
          yield* Effect.logWarning(
            "provider command reactor skipped session stop: stopRuntimeSession is unavailable",
            { threadId: thread.id },
          );
          yield* ctx.appendProviderFailureActivity({
            threadId: thread.id,
            kind: "provider.session.stop.failed",
            summary: "Provider session stop failed",
            detail: "The cursor-preserving runtime stop is unavailable.",
            turnId: null,
            createdAt: input.createdAt,
            settlementStatus: "uncertain",
          });
          if (input.expectedLifecycleGeneration !== undefined) return false;
        } else {
          const stopped = yield* runBoundedProviderCall({
            label: "The provider session stop",
            timeout: PROVIDER_COMMAND_STOP_TIMEOUT,
            call: ctx.providerService
              .stopRuntimeSession({
                threadId: providerThread.id,
                ...(input.onlyIfNoActiveTurn === true ? { onlyIfNoActiveTurn: true as const } : {}),
                ...(input.controlRequestId !== undefined
                  ? { controlRequestId: input.controlRequestId }
                  : {}),
                ...(input.expectedLifecycleGeneration !== undefined
                  ? { expectedLifecycleGeneration: input.expectedLifecycleGeneration }
                  : {}),
              })
              .pipe(
                Effect.mapError((error) =>
                  input.controlRequestId !== undefined ? stopPersistenceError(error) : error,
                ),
              ),
          });
          if (stopped._tag === "failed" && isUnrecordedStopTarget(stopped.cause)) {
            return yield* ctx.rejectUnrecordedStop(stopped.cause, {
              threadId: thread.id,
              kind: "provider.session.stop.failed",
              summary: "Provider session stop failed",
              detail: stopped.outcome.detail,
              turnId: null,
              createdAt: input.createdAt,
            });
          }
          if (
            stopped._tag === "failed" &&
            isStaleProviderControl(stopped.cause, "ProviderService.stopRuntimeSession")
          )
            return false;
          if (stopped._tag !== "ok") {
            if (
              input.expectedLifecycleGeneration !== undefined &&
              stopped._tag === "failed" &&
              stopped.outcome._tag === "safe_retry"
            )
              return yield* Effect.failCause(stopped.cause);
            yield* ctx.appendProviderFailureActivity({
              threadId: thread.id,
              kind: "provider.session.stop.failed",
              summary: "Provider session stop failed",
              detail: stopped._tag === "timeout" ? stopped.detail : stopped.outcome.detail,
              turnId: null,
              createdAt: input.createdAt,
              settlementStatus: "uncertain",
            });
            if (input.expectedLifecycleGeneration !== undefined) return false;
          }
        }
      }
      return true;
    });
    if (input.expectedLifecycleGeneration !== undefined && !(yield* stopOwnedRuntime)) return;
    if (input.expectedLifecycleGeneration !== undefined && isRunningChild) {
      conditionalChildInterrupt = yield* interruptChildRuntime();
      if (
        conditionalChildInterrupt._tag === "failed" &&
        isUnrecordedStopTarget(conditionalChildInterrupt.cause)
      ) {
        return yield* ctx.rejectUnrecordedStop(conditionalChildInterrupt.cause, {
          threadId: thread.id,
          kind: "provider.turn.interrupt.failed",
          summary: "Provider turn interrupt failed",
          detail: conditionalChildInterrupt.outcome.detail,
          turnId: thread.session?.activeTurnId ?? null,
          createdAt: input.createdAt,
        });
      }
      if (conditionalChildInterrupt._tag !== "ok") {
        if (
          conditionalChildInterrupt._tag === "failed" &&
          conditionalChildInterrupt.outcome._tag === "safe_retry"
        )
          return yield* Effect.failCause(conditionalChildInterrupt.cause);
        if (
          conditionalChildInterrupt._tag === "failed" &&
          isStaleProviderControl(conditionalChildInterrupt.cause, "ProviderService.interruptTurn")
        )
          return;
        yield* ctx.appendProviderFailureActivity({
          threadId: thread.id,
          kind: "provider.turn.interrupt.failed",
          summary: "Provider turn interrupt failed",
          detail:
            conditionalChildInterrupt._tag === "timeout"
              ? conditionalChildInterrupt.detail
              : conditionalChildInterrupt.outcome.detail,
          turnId: thread.session?.activeTurnId ?? null,
          createdAt: input.createdAt,
          settlementStatus: "uncertain",
        });
        return;
      }
    }

    if (input.preserveQueuedWork) {
      return yield* ctx.settleInterruptedProviderTurn({
        threadId: thread.id,
        createdAt: input.createdAt,
        ...(thread.session ? { expectedSession: thread.session } : {}),
      });
    }

    const stoppedSessionThreadId = providerThread?.id ?? thread.id;
    const stopsProviderSession = providerThread === null || providerThread.id === thread.id;
    const clearedQueuedThreadIds = new Set<ThreadId>([thread.id]);
    if (stopsProviderSession) {
      for (const queuedThreadId of yield* ctx.queuedTurnPromotions.listPendingThreadIds) {
        const queuedThread = ThreadId.makeUnsafe(queuedThreadId);
        const queuedProviderThread = yield* ctx.resolveProviderSessionThread(queuedThread);
        if ((queuedProviderThread?.id ?? queuedThread) === stoppedSessionThreadId) {
          clearedQueuedThreadIds.add(queuedThread);
        }
      }
    }
    for (const queuedThreadId of clearedQueuedThreadIds) {
      const queuedThread = yield* ctx.resolveThreadShell(queuedThreadId);
      if (
        queuedThread?.claudeCacheReview?.status === "pending" ||
        queuedThread?.claudeCacheReview?.status === "failed" ||
        queuedThread?.claudeCacheReview?.status === "responding"
      ) {
        yield* ctx.setClaudeCacheReview(
          queuedThreadId,
          null,
          queuedThread.claudeCacheReview.reviewId,
        );
      }
      yield* ctx.queuedTurnPromotions.cancelThread({
        threadId: queuedThreadId,
        updatedAt: input.createdAt,
      });
      yield* ctx.clearEditResendTurnStartKeysForThread(queuedThreadId);
      ctx.drainingQueuedTurns.delete(queuedThreadId);
    }
    for (const [sessionThreadId, reservation] of ctx.pendingQueuedDispatchBySessionThread) {
      if (
        (stopsProviderSession && sessionThreadId === stoppedSessionThreadId) ||
        clearedQueuedThreadIds.has(ThreadId.makeUnsafe(reservation.queuedThreadId))
      ) {
        ctx.pendingQueuedDispatchBySessionThread.delete(sessionThreadId);
      }
    }
    ctx.clearPendingContextBootstraps(thread.id);
    if (input.interruptEscalated) {
      ctx.pendingInterruptEscalations.set(thread.id, { evidence: null });
    } else {
      ctx.pendingInterruptEscalations.delete(thread.id);
    }
    ctx.suppressContextBootstrapOnNextStartThreadIds.add(thread.id);
    const stoppedProvider = Schema.is(ProviderKind)(thread.session?.providerName)
      ? thread.session.providerName
      : thread.modelSelection.provider;
    if (
      persistsPriorTranscriptBootstrap(stoppedProvider) &&
      ctx.providerService.completePriorTranscriptBootstrap
    ) {
      yield* ctx.providerService.completePriorTranscriptBootstrap({ threadId: thread.id }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            "provider command reactor could not discard transcript bootstrap during session stop",
            {
              threadId: thread.id,
              provider: stoppedProvider,
              cause: Cause.pretty(cause),
            },
          ),
        ),
      );
    }

    if (isRunningChild && thread.session) {
      const childInterrupt = conditionalChildInterrupt ?? (yield* interruptChildRuntime());
      if (childInterrupt._tag !== "ok") {
        const detail =
          childInterrupt._tag === "timeout" ? childInterrupt.detail : childInterrupt.outcome.detail;
        yield* ctx.appendProviderFailureActivity({
          threadId: thread.id,
          kind: "provider.turn.interrupt.failed",
          summary: "Provider turn interrupt failed",
          detail,
          turnId: thread.session.activeTurnId,
          createdAt: input.createdAt,
          settlementStatus: "uncertain",
        });
        yield* ctx.settleInterruptedProviderTurn({
          threadId: thread.id,
          createdAt: input.createdAt,
        });
        return;
      }

      yield* ctx.setThreadSession({
        threadId: thread.id,
        session: {
          threadId: thread.id,
          status: "interrupted",
          providerName: thread.session.providerName ?? null,
          providerInstanceId: thread.session.providerInstanceId ?? thread.modelSelection.instanceId,
          runtimeMode: thread.session.runtimeMode ?? DEFAULT_RUNTIME_MODE,
          activeTurnId: thread.session.activeTurnId,
          lastError: null,
          updatedAt: input.createdAt,
        },
        createdAt: input.createdAt,
      });
      return;
    }

    if (input.expectedLifecycleGeneration === undefined && !(yield* stopOwnedRuntime)) return;

    yield* ctx.setThreadSession({
      threadId: thread.id,
      session: {
        threadId: thread.id,
        status: "stopped",
        providerName: thread.session?.providerName ?? null,
        providerInstanceId: thread.session?.providerInstanceId ?? thread.modelSelection.instanceId,
        runtimeMode: thread.session?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
        activeTurnId: null,
        lastError: thread.session?.lastError ?? null,
        updatedAt: input.createdAt,
      },
      createdAt: input.createdAt,
    });
  });

  const interruptProviderTurn = Effect.fnUntraced(function* (input: {
    readonly controlRequestId: string;
    readonly preserveQueuedWork?: boolean;
    readonly threadId: ThreadId;
    readonly turnId?: TurnId | undefined;
    readonly turnTarget?: "explicit" | "delegation";
    readonly exactSteerTarget?: boolean;
    readonly createdAt: string;
    readonly intentionalQuit?: boolean;
    readonly requestedBy?: "user" | "agent" | "system";
  }) {
    const thread = yield* ctx.resolveThread(input.threadId);
    const providerThread = yield* ctx.resolveProviderSessionThread(input.threadId);
    if (!thread) {
      return;
    }
    const observedRuntime = yield* readRuntimeStopTarget(input);
    const exactOwnerTurn =
      (input.turnTarget === "delegation" || input.exactSteerTarget === true) &&
      providerThread?.id === input.threadId;
    const observedTurnId = observedRuntime.session?.activeTurnId;
    if (input.exactSteerTarget && (!exactOwnerTurn || observedTurnId !== input.turnId)) return;
    if (exactOwnerTurn && observedTurnId !== undefined && observedTurnId !== input.turnId) return;
    if (
      input.turnId !== undefined &&
      thread.usageLimitRecoverySource?.admissionSequence !== undefined
    ) {
      const source = thread.usageLimitRecoverySource;
      const admittedTurnId =
        observedRuntime.session?.activeTurnId ??
        thread.usageLimitRecovery?.resumedTurnId ??
        (source.bindingKey === "admission" ? undefined : source.turnId);
      if (admittedTurnId !== input.turnId) return;
    }

    // Stop is an explicit off: clear computer intent up front, best-effort so a consent-store failure cannot fail the stop.
    const computerService = Option.getOrUndefined(ctx.computerService);
    if (!exactOwnerTurn && computerService) {
      yield* Effect.promise(() =>
        computerService.manager.admitControl(input.threadId, "off", 0),
      ).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning(
                "provider command reactor could not clear computer intent on stop",
                {
                  threadId: input.threadId,
                  cause: Cause.pretty(cause),
                },
              ).pipe(Effect.asVoid),
        ),
      );
    }

    const replayReceipt =
      observedRuntime.stopControlReceipt?.controlRequestId === input.controlRequestId
        ? observedRuntime.stopControlReceipt
        : undefined;
    if (replayReceipt) {
      const isOriginalRuntime =
        observedRuntime.lifecycleGeneration === replayReceipt.observedLifecycleGeneration;
      const isOwnRetirement =
        replayReceipt.retiredLifecycleGeneration !== undefined &&
        observedRuntime.lifecycleGeneration === replayReceipt.retiredLifecycleGeneration &&
        observedRuntime.session === null;
      if (!isOriginalRuntime && !isOwnRetirement) return;
      if (
        (replayReceipt.providerThreadId !== undefined || input.turnId !== undefined) &&
        replayReceipt.turnId !== null &&
        [thread.session?.activeTurnId, thread.latestTurn?.turnId].some(
          (projectedTurnId) =>
            projectedTurnId != null &&
            projectedTurnId !== replayReceipt.turnId &&
            projectedTurnId !== input.turnId,
        )
      )
        return;
      // A parent Stop's projected id may be stale; its persisted provider target and epoch stay authoritative and are rechecked under lock.
      if (replayReceipt.providerThreadId === undefined) {
        return yield* processThreadSessionStop({
          threadId: input.threadId,
          createdAt: input.createdAt,
          controlRequestId: input.controlRequestId,
          ...(providerThread?.id === thread.id &&
          replayReceipt.turnId === null &&
          (yield* ctx.hasUncertainClaudeSendBlocker(thread))
            ? { onlyIfNoActiveTurn: true as const }
            : {}),
          ...(input.preserveQueuedWork ? { preserveQueuedWork: true } : {}),
          expectedLifecycleGeneration: replayReceipt.observedLifecycleGeneration,
        });
      }
      if (
        thread.session?.activeTurnId !== null &&
        thread.session?.activeTurnId !== undefined &&
        thread.session.activeTurnId !== replayReceipt.turnId
      )
        return;
    }
    const liveSession = observedRuntime.session ?? undefined;
    const unfinishedStop = observedRuntime.stopControlReceipt;
    const isIdleRecoveryRetry =
      input.requestedBy === "user" &&
      providerThread?.id === thread.id &&
      unfinishedStop?.turnId === null &&
      (yield* ctx.hasUncertainClaudeSendBlocker(thread));
    if (
      input.requestedBy === "user" &&
      providerThread?.id === thread.id &&
      unfinishedStop !== undefined &&
      unfinishedStop.providerThreadId === undefined &&
      (input.turnId === undefined ||
        input.turnId === unfinishedStop.turnId ||
        isIdleRecoveryRetry) &&
      unfinishedStop.retiredLifecycleGeneration === undefined &&
      observedRuntime.inheritedLifecycleGeneration !== observedRuntime.lifecycleGeneration
    ) {
      const currentTurnId = liveSession?.activeTurnId;
      if (
        unfinishedStop.observedLifecycleGeneration !== observedRuntime.lifecycleGeneration ||
        (currentTurnId !== undefined && currentTurnId !== unfinishedStop.turnId) ||
        (currentTurnId === undefined &&
          thread.session?.activeTurnId != null &&
          thread.session.activeTurnId !== unfinishedStop.turnId)
      )
        return;
      return yield* processThreadSessionStop({
        threadId: input.threadId,
        createdAt: input.createdAt,
        controlRequestId: unfinishedStop.controlRequestId,
        ...(isIdleRecoveryRetry ? { onlyIfNoActiveTurn: true as const } : {}),
        expectedLifecycleGeneration: unfinishedStop.observedLifecycleGeneration,
        ...(thread.session ? { expectedSession: thread.session } : {}),
        ...(input.preserveQueuedWork ? { preserveQueuedWork: true } : {}),
      });
    }
    const projectionHasWork = [thread, providerThread].some(
      (entry) =>
        entry?.session?.status === "starting" ||
        entry?.session?.status === "running" ||
        entry?.session?.activeTurnId != null ||
        entry?.latestTurn?.state === "running",
    );
    const hasUnsettledTarget =
      (providerThread !== null && providerThread.id !== thread.id) ||
      (input.turnId !== undefined &&
        input.turnId !== thread.latestTurn?.turnId &&
        providerThread?.session?.status !== "stopped");
    if (!projectionHasWork && !hasLiveProviderWork(liveSession)) {
      if (exactOwnerTurn) return;

      if (
        input.requestedBy === "user" &&
        providerThread?.id === thread.id &&
        observedRuntime.lifecycleGeneration !== null &&
        observedRuntime.inheritedLifecycleGeneration !== observedRuntime.lifecycleGeneration &&
        (unfinishedStop === undefined || unfinishedStop.retiredLifecycleGeneration !== undefined)
      ) {
        // Only an explicit Stop for a durable root Claude send may retire a failed local ownership attempt; ready and inherited Stops stay inert.
        if (yield* ctx.hasUncertainClaudeSendBlocker(thread)) {
          return yield* processThreadSessionStop({
            threadId: thread.id,
            createdAt: input.createdAt,
            controlRequestId: input.controlRequestId,
            expectedLifecycleGeneration: observedRuntime.lifecycleGeneration,
            ...(observedRuntime.session !== null ? { onlyIfNoActiveTurn: true as const } : {}),
            ...(thread.session ? { expectedSession: thread.session } : {}),
          });
        }
      }
      if (!hasUnsettledTarget) return;
    }

    // Only session-stop when neither side owns a turn, and retire the runtime: a half-started session may still emit events.
    const interruptSession = thread.session;
    if (
      !exactOwnerTurn &&
      interruptSession !== null &&
      (interruptSession.status === "starting" || interruptSession.status === "running") &&
      interruptSession.activeTurnId === null &&
      thread.latestTurn?.state !== "running" &&
      liveSession?.status !== "running" &&
      liveSession?.activeTurnId === undefined
    ) {
      return yield* processThreadSessionStop({
        threadId: input.threadId,
        createdAt: input.createdAt,
        expectedLifecycleGeneration: observedRuntime.lifecycleGeneration,
        controlRequestId: input.controlRequestId,
        ...(input.preserveQueuedWork ? { preserveQueuedWork: true } : {}),
      });
    }

    const reportInterruptFailure = (detail: string, settlementStatus?: "uncertain") =>
      ctx.appendProviderFailureActivity({
        threadId: input.threadId,
        kind: "provider.turn.interrupt.failed",
        summary: "Provider turn interrupt failed",
        detail,
        turnId: exactOwnerTurn
          ? (input.turnId ?? null)
          : (liveSession?.activeTurnId ?? input.turnId ?? thread.session?.activeTurnId ?? null),
        createdAt: input.createdAt,
        ...(settlementStatus ? { settlementStatus } : {}),
      });

    if (!providerThread || !providerThread.session || providerThread.session.status === "stopped") {
      if (input.turnTarget === "delegation") return;
      if (
        input.intentionalQuit &&
        providerThread?.session?.status === "stopped" &&
        providerThread.session.activeTurnId === null &&
        providerThread.session.lastError === null
      ) {
        return;
      }
      yield* reportInterruptFailure("No active provider session is bound to this thread.");
      return yield* ctx.settleInterruptedProviderTurn({
        threadId: input.threadId,
        createdAt: input.createdAt,
      });
    }

    const providerThreadId = resolveSubagentProviderThreadId(thread.id, providerThread.id);
    const liveTurnId = yield* ctx.resolveLiveProviderTurnId(input.threadId);
    const turnId =
      replayReceipt?.turnId ??
      (input.turnTarget !== undefined || input.exactSteerTarget ? input.turnId : liveTurnId) ??
      input.turnId ??
      thread.session?.activeTurnId ??
      undefined;
    const result = yield* runBoundedProviderCall({
      label: "The provider interrupt",
      timeout: PROVIDER_COMMAND_INTERRUPT_TIMEOUT,
      call: ctx.providerService
        .interruptTurn({
          threadId: providerThread.id,
          ...(turnId ? { turnId } : {}),
          ...(exactOwnerTurn ? { exactTurnId: true } : {}),
          ...(providerThreadId ? { providerThreadId } : {}),
          expectedLifecycleGeneration: observedRuntime.lifecycleGeneration,
          controlRequestId: input.controlRequestId,
        })
        .pipe(Effect.mapError(stopPersistenceError)),
    });
    if (exactOwnerTurn && result._tag === "failed") {
      if (result.outcome._tag === "safe_retry") return yield* Effect.failCause(result.cause);
      if (isStaleProviderControl(result.cause, "ProviderService.interruptTurn")) return;
    }
    if (result._tag === "failed" && isUnrecordedStopTarget(result.cause)) {
      return yield* ctx.rejectUnrecordedStop(result.cause, {
        threadId: input.threadId,
        kind: "provider.turn.interrupt.failed",
        summary: "Provider turn interrupt failed",
        detail: result.outcome.detail,
        turnId: turnId ?? null,
        createdAt: input.createdAt,
      });
    }
    const current = yield* ctx.resolveThread(input.threadId);
    const currentRuntimeTarget = yield* readRuntimeStopTarget(input);
    const currentRuntime = currentRuntimeTarget.session ?? undefined;
    const currentTurnId = current?.latestTurn?.turnId;
    const hasOwnRetirement = (target: ProviderRuntimeSessionStopTarget) => {
      const receipt = target.stopControlReceipt;
      return (
        target.session === null &&
        receipt?.controlRequestId === input.controlRequestId &&
        receipt.observedLifecycleGeneration === observedRuntime.lifecycleGeneration &&
        receipt.retiredLifecycleGeneration !== undefined &&
        receipt.retiredLifecycleGeneration === target.lifecycleGeneration
      );
    };
    const isOwnRetirement = hasOwnRetirement(currentRuntimeTarget);
    const replaced =
      (currentTurnId !== thread.latestTurn?.turnId && currentTurnId !== turnId) ||
      (currentRuntime?.activeTurnId !== undefined && currentRuntime.activeTurnId !== turnId) ||
      (!isOwnRetirement &&
        currentRuntimeTarget.lifecycleGeneration !== observedRuntime.lifecycleGeneration);
    if (replaced) {
      if (result._tag !== "ok") {
        yield* reportInterruptFailure(
          result._tag === "timeout" ? result.detail : result.outcome.detail,
          result._tag === "timeout" || result.outcome._tag === "uncertain"
            ? "uncertain"
            : undefined,
        );
      }
      return;
    }
    if (result._tag === "ok") {
      if (
        current?.session &&
        (currentTurnId === thread.latestTurn?.turnId || currentTurnId === turnId) &&
        (current.session.activeTurnId !== null ||
          current.session.updatedAt === thread.session?.updatedAt) &&
        !hasLiveProviderWork(currentRuntime)
      ) {
        yield* ctx.settleInterruptedProviderTurn({ ...input, expectedSession: current.session });
      }
      return;
    }

    if (input.intentionalQuit) {
      const settled = (yield* ctx.resolveProviderSessionThread(input.threadId))?.session;
      if (
        settled?.status === "stopped" &&
        settled.activeTurnId === null &&
        settled.lastError === null
      ) {
        return;
      }
    }

    // Escalate an uncertain interrupt to a full session stop: propagating would quarantine the thread while the turn keeps running.
    if (result._tag === "timeout" || result.outcome._tag === "uncertain") {
      if (exactOwnerTurn) {
        const detail = result._tag === "timeout" ? result.detail : result.outcome.detail;
        yield* reportInterruptFailure(detail, "uncertain");
        return yield* new ProviderAdapterRequestError({
          provider: liveSession?.provider ?? "provider",
          method: "interruptTurn",
          detail,
        });
      }
      const reason = sanitizeUserFacingErrorMessage(
        result._tag === "timeout" ? result.detail : result.outcome.detail,
        "Provider turn interrupt failed",
      );
      const detail = `${reason} Stopping the provider session to settle the turn.`;
      const verifiesUserClaudeStop =
        input.requestedBy === "user" &&
        !input.preserveQueuedWork &&
        providerThread.id === thread.id &&
        observedRuntime.session?.provider === "claudeAgent" &&
        observedRuntime.lifecycleGeneration !== null;
      if (!verifiesUserClaudeStop) yield* reportInterruptFailure(detail, "uncertain");
      yield* processThreadSessionStop({
        threadId: input.threadId,
        createdAt: input.createdAt,
        interruptEscalated: true,
        expectedLifecycleGeneration: observedRuntime.lifecycleGeneration,
        controlRequestId: input.controlRequestId,
        ...(input.preserveQueuedWork ? { preserveQueuedWork: true } : {}),
        ...(current?.session ? { expectedSession: current.session } : {}),
      });
      if (verifiesUserClaudeStop) {
        const retired = yield* readRuntimeStopTarget(input);
        const owner = yield* ctx.resolveProviderSessionThread(input.threadId);
        if (
          owner?.id !== thread.id ||
          retired.stopControlReceipt?.providerThreadId !== undefined ||
          !hasOwnRetirement(retired)
        )
          yield* reportInterruptFailure(detail, "uncertain");
      }
      return;
    }

    // Surface terminal rejections on the thread and settle locally, or the stop button looks dead.
    if (result.outcome._tag === "rejected") {
      yield* reportInterruptFailure(result.outcome.detail);
      if (exactOwnerTurn) return;

      if (
        isStaleProviderControl(result.cause, "ProviderService.interruptTurn") ||
        isStaleProviderControl(result.cause, "ProviderService.stopRuntimeSession")
      )
        return;
      const failure = Option.getOrUndefined(Cause.findErrorOption(result.cause));
      if (
        providerThreadId === undefined &&
        observedRuntime.session?.status === "running" &&
        observedRuntime.session.activeTurnId === undefined &&
        currentRuntime?.status === "running" &&
        currentRuntime.activeTurnId === undefined &&
        failure?._tag === "ProviderValidationError" &&
        failure.operation === "ProviderService.interruptTurn" &&
        failure.reason === "active-turn-unavailable"
      ) {
        return yield* processThreadSessionStop({
          threadId: input.threadId,
          createdAt: input.createdAt,
          interruptEscalated: true,
          expectedLifecycleGeneration: observedRuntime.lifecycleGeneration,
          controlRequestId: input.controlRequestId,
          ...(input.preserveQueuedWork ? { preserveQueuedWork: true } : {}),
        });
      }
      return yield* ctx.settleInterruptedProviderTurn({
        threadId: input.threadId,
        createdAt: input.createdAt,
        ...(current?.session ? { expectedSession: current.session } : {}),
      });
    }
    return yield* Effect.failCause(result.cause);
  });

  const processTurnInterruptRequested = Effect.fnUntraced(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.turn-interrupt-requested" }>,
  ) {
    // Generated steer interrupts and Stop's goal-pause both have a cause; only a queued steer grants interrupt-only queue semantics.
    const cause =
      event.causationEventId !== null
        ? Option.getOrUndefined(
            yield* ctx.orchestrationEngine
              .readThreadEventsThrough(
                event.payload.threadId,
                Math.max(0, event.sequence - 2),
                event.sequence - 1,
                undefined,
                1,
              )
              .pipe(Stream.runHead),
          )
        : undefined;
    const preservesQueuedSteer =
      cause?.eventId === event.causationEventId &&
      cause?.type === "thread.turn-queued" &&
      cause.payload.dispatchMode === "steer";
    const guardedSteer = preservesQueuedSteer && cause.payload.expectedActiveTurnId !== undefined;
    const exactMateTurn =
      event.payload.turnId !== undefined &&
      event.commandId?.startsWith(MATE_DELEGATION_STOP_COMMAND_PREFIX) === true;
    yield* interruptProviderTurn({
      controlRequestId: turnStartKeyForEvent(event),
      preserveQueuedWork: preservesQueuedSteer || exactMateTurn,
      ...(guardedSteer ? { exactSteerTarget: true } : {}),
      ...(exactMateTurn ? { turnTarget: "delegation" as const } : {}),
      threadId: event.payload.threadId,
      turnId: event.payload.turnId,
      createdAt: event.payload.createdAt,
      ...(event.payload.requestedBy !== undefined
        ? { requestedBy: event.payload.requestedBy }
        : {}),
      intentionalQuit:
        event.payload.requestedBy !== "user" &&
        event.commandId?.startsWith(QUIT_RESUME_INTERRUPT_COMMAND_PREFIX) === true,
    });
  });

  const processTaskStopRequested = Effect.fnUntraced(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.task-stop-requested" }>,
  ) {
    const providerThread = yield* ctx.resolveProviderSessionThread(event.payload.threadId);
    const hasSession = providerThread?.session && providerThread.session.status !== "stopped";
    if (!providerThread || !hasSession) {
      return yield* ctx.appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.task.stop.failed",
        summary: "Provider task stop failed",
        detail: "No active provider session is bound to this thread.",
        turnId: null,
        createdAt: event.payload.createdAt,
      });
    }

    yield* ctx.providerService
      .stopTask({
        threadId: providerThread.id,
        taskId: event.payload.taskId,
      })
      .pipe(
        Effect.catchCause((cause) =>
          ctx.appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.task.stop.failed",
            summary: "Provider task stop failed",
            detail: Cause.pretty(cause),
            turnId: null,
            createdAt: event.payload.createdAt,
          }),
        ),
      );
  });

  const processTaskBackgroundRequested = Effect.fnUntraced(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.task-background-requested" }>,
  ) {
    const providerThread = yield* ctx.resolveProviderSessionThread(event.payload.threadId);
    const hasSession = providerThread?.session && providerThread.session.status !== "stopped";
    if (!providerThread || !hasSession) {
      return yield* ctx.appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.task.background.failed",
        summary: "Provider task background failed",
        detail: "No active provider session is bound to this thread.",
        turnId: null,
        createdAt: event.payload.createdAt,
      });
    }

    yield* ctx.providerService
      .backgroundTask({
        threadId: providerThread.id,
        toolUseId: event.payload.toolUseId,
      })
      .pipe(
        Effect.catchCause((cause) =>
          ctx.appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.task.background.failed",
            summary: "Provider task background failed",
            detail: Cause.pretty(cause),
            turnId: null,
            createdAt: event.payload.createdAt,
          }),
        ),
      );
  });

  const appendInteractionResponseFailure = (
    event: InteractionResponseEvent,
    input: {
      readonly interactionKind: "approval" | "userInput";
      readonly detail: string;
      readonly settlementStatus: "retryable" | "uncertain";
    },
  ): Effect.Effect<void, OrchestrationDispatchError> =>
    event.commandId === null
      ? Effect.void
      : ctx.appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind:
            input.interactionKind === "approval"
              ? "provider.approval.respond.failed"
              : "provider.user-input.respond.failed",
          summary:
            input.interactionKind === "approval"
              ? "Provider approval response failed"
              : "Provider user input response failed",
          detail: input.detail,
          turnId: null,
          createdAt: event.payload.createdAt,
          requestId: event.payload.requestId,
          responseCommandId: event.commandId,
          settlementStatus: input.settlementStatus,
          ...(event.payload.lifecycleGeneration === undefined
            ? {}
            : { lifecycleGeneration: event.payload.lifecycleGeneration }),
        });

  const claimInteractionResponse = Effect.fnUntraced(function* (input: {
    readonly event: InteractionResponseEvent;
    readonly interactionKind: "approval" | "userInput";
    readonly decision: Parameters<typeof ctx.pendingInteractions.claimResponse>[0]["decision"];
  }) {
    const { event } = input;
    if (event.commandId === null) return null;
    const claimed = yield* ctx.pendingInteractions.claimResponse({
      threadId: event.payload.threadId,
      interactionKind: input.interactionKind,
      requestId: event.payload.requestId,
      lifecycleGeneration: event.payload.lifecycleGeneration ?? null,
      responseCommandId: event.commandId,
      decision: input.decision,
      requestedAt: event.payload.createdAt,
    });
    const pending = yield* ctx.pendingInteractions.getByIdentity({
      threadId: event.payload.threadId,
      interactionKind: input.interactionKind,
      requestId: event.payload.requestId,
    });
    if (
      !claimed &&
      (Option.isNone(pending) ||
        pending.value.status !== "responding" ||
        pending.value.responseCommandId !== event.commandId)
    ) {
      const pendingRow = Option.getOrUndefined(pending);
      if (pendingRow?.status === "responding" || pendingRow?.status === "confirmed") {
        return null;
      }
      if (
        pendingRow?.lifecycleGeneration != null &&
        event.payload.lifecycleGeneration === undefined
      ) {
        yield* appendInteractionResponseFailure(event, {
          interactionKind: input.interactionKind,
          detail:
            "Refresh this thread before answering: the provider lifecycle generation is missing.",
          settlementStatus: "retryable",
        });
        return null;
      }
      // A row this command can never claim must fail loudly: silence stranded the prompt as every retry was swallowed.
      yield* Effect.logWarning("provider.interaction.response.unclaimable", {
        threadId: event.payload.threadId,
        interactionKind: input.interactionKind,
        requestId: event.payload.requestId,
        commandId: event.commandId,
        rowStatus: pendingRow?.status ?? "missing",
        rowLifecycleGeneration: pendingRow?.lifecycleGeneration ?? null,
        commandLifecycleGeneration: event.payload.lifecycleGeneration ?? null,
      });
      yield* appendInteractionResponseFailure(event, {
        interactionKind: input.interactionKind,
        detail: buildStalePendingRequestFailureDetail(
          input.interactionKind === "approval" ? "approval" : "user-input",
          event.payload.requestId,
        ),
        settlementStatus: "uncertain",
      });
      return null;
    }
    const providerThread = yield* ctx.resolveProviderSessionThread(event.payload.threadId);
    if (!providerThread) {
      yield* appendInteractionResponseFailure(event, {
        interactionKind: input.interactionKind,
        detail: buildStalePendingRequestFailureDetail(
          input.interactionKind === "approval" ? "approval" : "user-input",
          event.payload.requestId,
        ),
        settlementStatus: "uncertain",
      });
      return null;
    }
    if (providerThread.session?.status !== "stopped") return providerThread.id;
    yield* appendInteractionResponseFailure(event, {
      interactionKind: input.interactionKind,
      detail: buildStalePendingRequestFailureDetail(
        input.interactionKind === "approval" ? "approval" : "user-input",
        event.payload.requestId,
      ),
      settlementStatus: "uncertain",
    });
    return null;
  });

  const processApprovalResponseRequested = Effect.fnUntraced(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.approval-response-requested" }>,
  ) {
    const providerThreadId = yield* claimInteractionResponse({
      event,
      interactionKind: "approval",
      decision: event.payload.decision,
    });
    if (providerThreadId === null) return;

    const responseExit = yield* ctx.providerService
      .respondToRequest({
        threadId: providerThreadId,
        requestId: event.payload.requestId,
        ...(event.payload.lifecycleGeneration !== undefined
          ? { lifecycleGeneration: event.payload.lifecycleGeneration }
          : {}),
        decision: event.payload.decision,
      })
      .pipe(Effect.exit);
    if (Exit.isFailure(responseExit)) {
      const cause = responseExit.cause;
      const unknownPendingRequest =
        isUnavailableInteractionRuntime(cause) || isUnknownPendingApprovalRequestError(cause);
      yield* appendInteractionResponseFailure(event, {
        interactionKind: "approval",
        detail: unknownPendingRequest
          ? buildStalePendingRequestFailureDetail("approval", event.payload.requestId)
          : Cause.pretty(cause),
        settlementStatus: interactionFailureSettlementStatus(cause, unknownPendingRequest),
      });
      return;
    }

    if (event.payload.decision !== "cancel") return;
    const pending = yield* ctx.pendingInteractions.getByIdentity({
      threadId: event.payload.threadId,
      interactionKind: "approval",
      requestId: event.payload.requestId,
    });
    const cancelledTurnId = Option.getOrUndefined(pending)?.turnId;
    if (cancelledTurnId === null || cancelledTurnId === undefined) return;
    // A late approval response must never cancel replacement work, so the pre-check and target stay pinned to the persisted approval turn.
    const liveTurnId = yield* ctx.resolveLiveProviderTurnId(event.payload.threadId);
    if (liveTurnId !== undefined && liveTurnId !== cancelledTurnId) return;
    yield* interruptProviderTurn({
      controlRequestId: `approval-cancel:${event.commandId}`,
      preserveQueuedWork: true,
      threadId: event.payload.threadId,
      turnId: cancelledTurnId,
      turnTarget: "explicit",
      createdAt: event.payload.createdAt,
      requestedBy: "user",
    });
  });

  const processUserInputResponseRequested = Effect.fnUntraced(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.user-input-response-requested" }>,
  ) {
    const providerThreadId = yield* claimInteractionResponse({
      event,
      interactionKind: "userInput",
      decision: null,
    });
    if (providerThreadId === null) return;

    yield* ctx.providerService
      .respondToUserInput({
        threadId: providerThreadId,
        requestId: event.payload.requestId,
        ...(event.payload.lifecycleGeneration !== undefined
          ? { lifecycleGeneration: event.payload.lifecycleGeneration }
          : {}),
        answers: event.payload.answers,
      })
      .pipe(
        Effect.asVoid,
        Effect.catchCause((cause) => {
          const unknownPendingRequest =
            isUnavailableInteractionRuntime(cause) || isUnknownPendingUserInputRequestError(cause);
          return appendInteractionResponseFailure(event, {
            interactionKind: "userInput",
            detail: unknownPendingRequest
              ? buildStalePendingRequestFailureDetail("user-input", event.payload.requestId)
              : Cause.pretty(cause),
            settlementStatus: interactionFailureSettlementStatus(cause, unknownPendingRequest),
          });
        }),
      );
  });

  const processConversationRollbackRequestedWithoutLease = Effect.fnUntraced(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.conversation-rollback-requested" }>,
  ) {
    const thread = yield* ctx.resolveThread(event.payload.threadId);
    const removedTurnIds = thread
      ? collectTailTurnIds<TurnId>({
          messages: thread.messages,
          messageId: event.payload.messageId,
        })
      : [];
    if (!thread || removedTurnIds.length !== event.payload.numTurns) {
      return yield* Effect.fail(
        new Error(
          `Conversation rollback target '${event.payload.messageId}' is no longer valid for ${event.payload.numTurns} turn(s).`,
        ),
      );
    }
    if (event.payload.numTurns > 0) {
      const providerThread = yield* ctx.resolveProviderSessionThread(event.payload.threadId);
      if (
        thread &&
        providerThread?.session?.status === "running" &&
        providerThread.session.activeTurnId !== null
      ) {
        const providerThreadId = resolveSubagentProviderThreadId(thread.id, providerThread.id);
        yield* ctx.providerService.interruptTurn({
          threadId: providerThread.id,
          turnId: providerThread.session.activeTurnId,
          ...(providerThreadId ? { providerThreadId } : {}),
        });
      }

      yield* ctx.rollbackProviderConversationForEdit({
        threadId: event.payload.threadId,
        numTurns: event.payload.numTurns,
      });
    }
    yield* ctx.orchestrationEngine.dispatch({
      type: "thread.conversation.rollback.complete",
      commandId: serverCommandId("conversation-rollback-complete"),
      threadId: event.payload.threadId,
      messageId: event.payload.messageId,
      numTurns: event.payload.numTurns,
      removedTurnIds,
      createdAt: event.payload.createdAt,
    });
  });

  const processConversationRollbackRequested = (
    event: Extract<ProviderIntentEvent, { type: "thread.conversation-rollback-requested" }>,
  ) =>
    ctx.withProviderSessionLease(
      event.payload.threadId,
      processConversationRollbackRequestedWithoutLease(event),
    );

  const processMessageEditResendPayload = Effect.fnUntraced(function* (
    payload: Extract<
      ProviderIntentEvent,
      { type: "thread.message-edit-resend-requested" }
    >["payload"],
    options?: {
      readonly skipProviderRollback?: boolean;
      readonly preserveQueuedTurns?: boolean;
      readonly preserveThreadSession?: boolean;
      readonly activeTurnId?: TurnId | null;
      readonly forceStartingProjection?: boolean;
    },
  ) {
    if (options?.preserveQueuedTurns !== true) {
      yield* ctx.queuedTurnPromotions.cancelThread({
        threadId: payload.threadId,
        updatedAt: payload.createdAt,
      });
      yield* ctx.clearEditResendTurnStartKeysForThread(payload.threadId);
    } else {
      yield* ctx.queuedTurnPromotions.cancelMessage({
        threadId: payload.threadId,
        messageId: payload.messageId,
        updatedAt: new Date().toISOString(),
      });
    }
    const originalThread = yield* ctx.resolveThread(payload.threadId);
    const originalMessage = originalThread?.messages.find(
      (message) => message.id === payload.messageId,
    );
    if (!originalThread || !originalMessage || originalMessage.role !== "user") {
      return yield* Effect.fail(
        new Error(`Cannot edit missing user message '${payload.messageId}'.`),
      );
    }
    const editTarget =
      payload.removedTurnIds !== undefined && payload.rollbackTurnCount !== undefined
        ? {
            editable: true as const,
            messageId: payload.messageId,
            messageIndex: originalThread.messages.findIndex(
              (message) => message.id === payload.messageId,
            ),
            mode: payload.rollbackTurnCount > 0 ? ("rollback" as const) : ("active" as const),
            rollbackTurnCount: payload.rollbackTurnCount,
            removedTurnIds: payload.removedTurnIds,
          }
        : resolveTailUserMessageEditTarget({
            messages: originalThread.messages,
            messageId: payload.messageId,
            activeTurnId:
              options?.activeTurnId ??
              (originalThread.session?.status === "running"
                ? (originalThread.session.activeTurnId ?? null)
                : null),
            failedTailTurn: failedTailTurnHintFor(originalThread.latestTurn),
          });
    if (!editTarget.editable) {
      return yield* Effect.fail(
        new Error(
          `Cannot edit non-tail user message '${payload.messageId}': ${editTarget.reason}.`,
        ),
      );
    }
    // Validate the workspace restore before the rollback: the provider's trim has no undo, so a missing checkpoint must refuse first.
    const workspaceRestorePlan = yield* ctx.planWorkspaceRestoreForEditReplay({
      threadId: payload.threadId,
      removedTurnIds: editTarget.removedTurnIds.map((turnId) => TurnId.makeUnsafe(turnId)),
    });
    if (options?.skipProviderRollback !== true && editTarget.rollbackTurnCount > 0) {
      yield* ctx.rollbackProviderConversationForEdit({
        threadId: payload.threadId,
        numTurns: editTarget.rollbackTurnCount,
      });
    }
    yield* ctx.executeEditReplayWorkspaceRestore(workspaceRestorePlan);
    yield* ctx.orchestrationEngine.dispatch({
      type: "thread.conversation.rollback.complete",
      commandId: serverCommandId("message-edit-rollback-complete"),
      threadId: payload.threadId,
      messageId: payload.messageId,
      numTurns: editTarget.rollbackTurnCount,
      removedTurnIds: editTarget.removedTurnIds.map((turnId) => TurnId.makeUnsafe(turnId)),
      skipAttachmentPrune: true,
      createdAt: payload.createdAt,
    });

    const thread = yield* ctx.resolveThreadShell(payload.threadId);
    if (thread && options?.preserveThreadSession !== true) {
      yield* ctx.projectThreadStartingIfIdle({
        thread,
        threadId: payload.threadId,
        ...(payload.modelSelection !== undefined ? { modelSelection: payload.modelSelection } : {}),
        runtimeMode: payload.runtimeMode,
        createdAt: payload.createdAt,
        force: options?.forceStartingProjection === true,
      });
    }

    ctx.editResendTurnStartKeys.add(editResendTurnStartKey(payload.threadId, payload.messageId));
    yield* ctx.orchestrationEngine.dispatch({
      type: "thread.turn.start",
      commandId: serverCommandId("message-edit-resend-turn-start"),
      threadId: payload.threadId,
      message: {
        messageId: payload.messageId,
        role: "user",
        text: payload.text,
        attachments: originalMessage.attachments ?? [],
        ...(originalMessage.skills !== undefined ? { skills: originalMessage.skills } : {}),
        ...(originalMessage.mentions !== undefined ? { mentions: originalMessage.mentions } : {}),
      },
      ...(payload.modelSelection !== undefined ? { modelSelection: payload.modelSelection } : {}),
      ...(payload.providerOptions !== undefined
        ? { providerOptions: payload.providerOptions }
        : {}),
      ...computerActivationMetadata(payload),
      ...(payload.assistantDeliveryMode !== undefined
        ? { assistantDeliveryMode: payload.assistantDeliveryMode }
        : {}),
      dispatchMode: "queue",
      runtimeMode: payload.runtimeMode,
      interactionMode: payload.interactionMode,
      createdAt: payload.createdAt,
    });
  });

  const stopActiveProviderRuntimeForEdit = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
  }) {
    const thread = yield* ctx.resolveThreadShell(input.threadId);
    const provider = thread
      ? Schema.is(ProviderKind)(thread.session?.providerName)
        ? thread.session?.providerName
        : thread.modelSelection.provider
      : undefined;
    const rebuildsContext =
      provider !== undefined &&
      (yield* ctx.providerService.getCapabilities(provider)).conversationRollback ===
        "restart-session";
    if (rebuildsContext && ctx.providerService.clearSessionResumeCursor) {
      yield* ctx.providerService.clearSessionResumeCursor({ threadId: input.threadId });
      ctx.rollbackContextBootstrapThreadIds.add(input.threadId);
      return;
    }
    if (ctx.providerService.stopRuntimeSession) {
      yield* ctx.providerService.stopRuntimeSession({ threadId: input.threadId });
      return;
    }
    yield* ctx.providerService.stopSession({ threadId: input.threadId });
  });

  const processMessageEditResendRequestedWithoutLease = Effect.fnUntraced(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.message-edit-resend-requested" }>,
  ) {
    const thread = yield* ctx.resolveThreadShell(event.payload.threadId);
    const providerThread = yield* ctx.resolveProviderSessionThread(event.payload.threadId);
    const activeTurnId =
      providerThread?.session?.status === "running"
        ? (providerThread.session.activeTurnId ?? null)
        : null;
    const isQueuedMessageEdit = yield* ctx.queuedTurnPromotions.hasPendingMessage({
      threadId: event.payload.threadId,
      messageId: event.payload.messageId,
    });
    if (thread && !isQueuedMessageEdit) {
      yield* ctx.projectThreadStartingIfIdle({
        thread,
        threadId: event.payload.threadId,
        ...(event.payload.modelSelection !== undefined
          ? { modelSelection: event.payload.modelSelection }
          : {}),
        runtimeMode: event.payload.runtimeMode,
        createdAt: event.payload.createdAt,
      });
    }
    if (
      thread &&
      providerThread?.session?.status === "running" &&
      providerThread.session.activeTurnId !== null &&
      !isQueuedMessageEdit
    ) {
      yield* stopActiveProviderRuntimeForEdit({ threadId: providerThread.id });
      yield* processMessageEditResendPayload(event.payload, {
        skipProviderRollback: true,
        activeTurnId,
        forceStartingProjection: true,
      });
      return;
    }

    yield* processMessageEditResendPayload(event.payload, {
      ...(isQueuedMessageEdit ? { skipProviderRollback: true } : {}),
      preserveQueuedTurns: isQueuedMessageEdit,
      preserveThreadSession: isQueuedMessageEdit,
      activeTurnId,
    });
  });

  const processMessageEditResendRequested = (
    event: Extract<ProviderIntentEvent, { type: "thread.message-edit-resend-requested" }>,
  ) =>
    ctx.withProviderSessionLease(
      event.payload.threadId,
      processMessageEditResendRequestedWithoutLease(event),
    );

  // Summary reads "Claude (model)" or "Claude · Work (model)"; mobile clients parse it, so keep its shape.
  const describeHandoffEndpoints = Effect.fnUntraced(function* (input: ProviderHandoffRequest) {
    const { sourceModelSelection: source, targetModelSelection: target } = input;
    const settings =
      source.provider === target.provider
        ? yield* ctx.serverSettings.getSettings.pipe(Effect.catch(() => Effect.succeed(null)))
        : null;
    const describe = (selection: ModelSelection) => {
      const providerName = PROVIDER_DISPLAY_NAMES[selection.provider] ?? selection.provider;
      const accountName =
        settings === null
          ? undefined
          : resolveProviderInstance(settings, {
              instanceId: resolveModelSelectionInstanceId(selection),
            })?.displayName;
      const name =
        accountName && !accountName.toLowerCase().includes(providerName.toLowerCase())
          ? `${providerName} · ${accountName}`
          : providerName;
      return `${name} (${selection.model})`;
    };
    return { source: describe(source), target: describe(target) };
  });

  const persistHandoffOutcome = (command: Parameters<typeof ctx.orchestrationEngine.dispatch>[0]) =>
    ctx.orchestrationEngine.dispatch(command).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestrationCommandInternalError({
            commandId: command.commandId,
            commandType: command.type,
            detail: `Provider handoff outcome could not be persisted: ${cause.message}`,
            cause,
          }),
      ),
    );

  const failProviderHandoff = Effect.fnUntraced(function* (
    input: ProviderHandoffRequest,
    detail: string,
    createdAt: string,
    blockedByBackgroundTasks = false,
  ) {
    const selectionChanged = new OrchestrationCommandInvariantError({
      commandType: "thread.meta.update",
      detail: threadModelSelectionChangedDetail(input.threadId),
    });
    const restoredSource = yield* persistHandoffOutcome({
      type: "thread.meta.update",
      commandId: CommandId.makeUnsafe(`server:provider-handoff-revert:${input.handoffKey}`),
      threadId: input.threadId,
      modelSelection: input.sourceModelSelection,
      expectedModelSelection: input.targetModelSelection,
    }).pipe(
      Effect.as(true),
      Effect.catchTag("OrchestrationCommandInternalError", (error) => {
        const cause = error.cause;
        const changed =
          (cause instanceof OrchestrationCommandInvariantError &&
            cause.detail === selectionChanged.detail) ||
          (cause instanceof OrchestrationCommandPreviouslyRejectedError &&
            cause.detail === selectionChanged.message);
        return changed ? Effect.succeed(false) : Effect.fail(error);
      }),
    );
    const endpoints = yield* describeHandoffEndpoints(input);
    yield* persistHandoffOutcome({
      type: "thread.activity.append",
      commandId: CommandId.makeUnsafe(`server:provider-handoff-failed:${input.handoffKey}`),
      threadId: input.threadId,
      activity: {
        id: EventId.makeUnsafe(`provider-handoff-failed:${input.handoffKey}`),
        tone: "error",
        kind: PROVIDER_HANDOFF_FAILED_ACTIVITY_KIND,
        summary: restoredSource
          ? `Handoff to ${endpoints.target} failed; the thread stays on ${endpoints.source}.`
          : `Handoff to ${endpoints.target} failed.`,
        payload: {
          ...handoffPayload(input),
          detail,
          ...(blockedByBackgroundTasks ? { reason: PROVIDER_HANDOFF_BACKGROUND_TASKS_REASON } : {}),
        },
        turnId: null,
        createdAt,
      },
      createdAt,
    });
  });

  // Eager start records the handoff only once the target is up; a failed start restores the source selection.
  const applyProviderHandoff = Effect.fnUntraced(function* (input: ProviderHandoffRequest) {
    const thread = yield* ctx.resolveThread(input.threadId);
    if (!thread) {
      return;
    }
    const contextText = buildPriorTranscriptBootstrapText(thread, undefined);
    ctx.suppressContextBootstrapOnNextStartThreadIds.delete(input.threadId);
    const cachedProviderOptions = ctx.threadProviderOptions.get(input.threadId);
    const accountHandoff =
      input.sourceModelSelection.provider === input.targetModelSelection.provider;
    let sourceContinuationReset = false;
    let blockedByBackgroundTasks = false;
    const startOutcome = yield* runBoundedProviderCall({
      label: "The provider handoff",
      // Durable source restore and outcome run outside the provider deadline so DB contention cannot erase the result or quarantine the thread.
      timeout: Duration.millis(Duration.toMillis(ctx.commandEventTimeout) * 0.9),
      call: Effect.gen(function* () {
        if (
          Array.from(ctx.pendingClaudeCacheResponses.values()).some(
            (response) => response.threadId === input.threadId,
          )
        ) {
          return yield* new ProviderAdapterValidationError({
            provider: input.sourceModelSelection.provider,
            operation: "thread.meta.update",
            issue: "Finish or cancel the saved Claude send before handing this thread off.",
          });
        }
        // A settled foreground turn may share its runtime with background tasks; keep the owner alive until they finish or the user agrees.
        if (
          !input.stopBackgroundTasks &&
          ctx.providerService.hasLiveRuntimeTasks &&
          (yield* ctx.providerService.hasLiveRuntimeTasks({ threadId: input.threadId }))
        ) {
          blockedByBackgroundTasks = true;
          return yield* new ProviderAdapterValidationError({
            provider: input.sourceModelSelection.provider,
            operation: "thread.meta.update",
            issue: "Finish or stop this thread's background tasks before handing it off.",
          });
        }
        if (accountHandoff) {
          if (
            !ctx.providerService.stopRuntimeSession ||
            !ctx.providerService.startSessionWithOutcome
          ) {
            return yield* new ProviderAdapterValidationError({
              provider: input.sourceModelSelection.provider,
              operation: "thread.meta.update",
              issue:
                "This server cannot hand off between accounts while preserving the source session.",
            });
          }
          yield* ctx.providerService.stopRuntimeSession({ threadId: input.threadId });
        } else {
          yield* ctx.providerService.clearSessionResumeCursor
            ? ctx.providerService.clearSessionResumeCursor({ threadId: input.threadId })
            : ctx.providerService.stopSession({ threadId: input.threadId });
          sourceContinuationReset = true;
        }
        yield* sessionEnsure.ensureSessionForThread(input.threadId, input.occurredAt, {
          interactiveChat: yield* ctx.interactiveChatForThread(thread),
          modelSelection: input.targetModelSelection,
          registerPriorTranscriptBootstrapOnFreshStart: true,
          providerHandoff: true,
          ...(cachedProviderOptions !== undefined
            ? { providerOptions: cachedProviderOptions }
            : {}),
        });
      }),
    });
    const startFailure =
      startOutcome._tag === "ok"
        ? null
        : startOutcome._tag === "failed"
          ? startOutcome.cause
          : Cause.fail(
              new ProviderAdapterProcessError({
                provider: input.targetModelSelection.provider,
                threadId: input.threadId,
                reason: "startup-failed",
                detail: startOutcome.detail,
              }),
            );
    const createdAt = new Date().toISOString();
    if (startFailure === null) {
      ctx.threadSessionModelSelections.set(input.threadId, input.targetModelSelection);
      ctx.providerHandoffContextThreadIds.add(input.threadId);
      const endpoints = yield* describeHandoffEndpoints(input);
      yield* persistHandoffOutcome({
        type: "thread.meta.update",
        commandId: CommandId.makeUnsafe(`server:provider-handoff-meta:${input.handoffKey}`),
        threadId: input.threadId,
        handoff: {
          sourceThreadId: input.threadId,
          sourceProvider: input.sourceModelSelection.provider,
          importedAt: new Date().toISOString(),
          bootstrapStatus: "completed",
        },
      });
      yield* persistHandoffOutcome({
        type: "thread.activity.append",
        commandId: CommandId.makeUnsafe(`server:provider-handoff:${input.handoffKey}`),
        threadId: input.threadId,
        activity: {
          id: EventId.makeUnsafe(`provider-handoff:${input.handoffKey}`),
          tone: "info",
          kind: PROVIDER_HANDOFF_ACTIVITY_KIND,
          summary: `Handed off from ${endpoints.source} to ${endpoints.target}`,
          payload: {
            ...handoffPayload(input),
            contextText,
            contextCharacters: contextText?.length ?? 0,
          },
          turnId: null,
          createdAt,
        },
        createdAt,
      });
      return;
    }
    if (sourceContinuationReset) {
      ctx.freshSessionContextBootstrapThreadIds.add(input.threadId);
    }
    const detail = Cause.squash(startFailure);
    const sourceName =
      PROVIDER_DISPLAY_NAMES[input.sourceModelSelection.provider] ??
      input.sourceModelSelection.provider;
    yield* Effect.logWarning("provider handoff could not start the target session", {
      threadId: input.threadId,
      cause: Cause.pretty(startFailure),
    });
    yield* failProviderHandoff(
      input,
      blockedByBackgroundTasks
        ? `${sourceName} still has background tasks running in this thread.`
        : detail instanceof Error
          ? detail.message
          : String(detail),
      createdAt,
      blockedByBackgroundTasks,
    );
  });

  const processSessionStopRequested = (
    event: Extract<ProviderIntentEvent, { type: "thread.session-stop-requested" }>,
  ) =>
    Effect.gen(function* () {
      const thread = yield* ctx.resolveThreadShell(event.payload.threadId);
      if (thread) {
        yield* ctx.pauseActiveThreadGoal({
          threadId: thread.id,
          expectedGoalStartedAt: thread.goalStartedAt ?? null,
        });
      }
      const owner = thread ? yield* ctx.resolveProviderSessionThread(thread.id) : null;
      yield* processThreadSessionStop({
        threadId: event.payload.threadId,
        createdAt: event.payload.createdAt,
        ...(thread && owner?.id === thread.id
          ? { controlRequestId: turnStartKeyForEvent(event) }
          : {}),
      });
    });

  return {
    interruptProviderTurn,
    processTurnInterruptRequested,
    processTaskStopRequested,
    processTaskBackgroundRequested,
    processApprovalResponseRequested,
    processUserInputResponseRequested,
    processConversationRollbackRequested,
    processMessageEditResendRequested,
    processThreadSessionStop,
    failProviderHandoff,
    applyProviderHandoff,
    processSessionStopRequested,
  };
}

export type ControlsAndEdits = ReturnType<typeof createControlsAndEdits>;
