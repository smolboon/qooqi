import { CommandId, EventId, type ProviderKind, type ThreadId } from "@qooqi/contracts";
import { isProviderKind } from "@qooqi/shared/providerInstances";
import { Cause, Duration, Effect, Queue, Stream } from "effect";

import { PROVIDER_CONTEXT_LIFECYCLE_ACTIVITY_KIND } from "@qooqi/contracts";
import {
  type PendingContextBootstrapAttempt,
  type ProviderContextLifecycleActivityInput,
  type ProviderContextLifecycleActivityRecord,
  type ProviderQueueDrainEvent,
  providerContextLifecycleActivityKey,
  providerContextLifecycleSummary,
  recapTailPreview,
} from "./classify.ts";
import type { ReactorContext } from "./context.ts";

export function toProviderContextLifecycleActivityRecord(
  input: ProviderContextLifecycleActivityInput,
): ProviderContextLifecycleActivityRecord {
  const recapCharacters = input.evidence.recapText?.length ?? 0;
  const recapPreview =
    input.evidence.recapText === null ? null : recapTailPreview(input.evidence.recapText);
  return {
    threadId: input.threadId,
    turnId: input.turnId,
    provider: input.provider,
    nativeHistory: input.evidence.nativeHistory,
    sessionRestarted: input.evidence.sessionRestarted,
    restartReason: input.evidence.reason,
    recapInjected: input.evidence.recapText !== null,
    recapCharacters,
    recapPreview,
    recapPreviewTruncated:
      input.evidence.recapText !== null &&
      input.evidence.recapText.trim().length > (recapPreview?.length ?? 0),
    summary: providerContextLifecycleSummary(input.evidence),
    createdAt: input.createdAt,
    completeDurablePriorTranscript: input.completeDurablePriorTranscript ?? false,
    lifecycleGeneration: input.lifecycleGeneration,
  };
}

export function createContextLifecycle(ctx: ReactorContext) {
  const appendProviderContextLifecycleActivity = (
    input: ProviderContextLifecycleActivityRecord,
  ) => {
    const activityKey = providerContextLifecycleActivityKey(input);
    return ctx.orchestrationEngine.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.makeUnsafe(`server:provider-context-lifecycle:${activityKey}`),
      threadId: input.threadId,
      activity: {
        id: EventId.makeUnsafe(`provider-context-lifecycle:${activityKey}`),
        tone:
          input.nativeHistory === "unavailable" && input.restartReason !== "fork-from-earlier-turn"
            ? "error"
            : "info",
        kind: PROVIDER_CONTEXT_LIFECYCLE_ACTIVITY_KIND,
        summary: input.summary,
        payload: {
          provider: input.provider,
          nativeHistory: input.nativeHistory,
          sessionRestarted: input.sessionRestarted,
          restartReason: input.restartReason,
          recapInjected: input.recapInjected,
          recapCharacters: input.recapCharacters,
          recapPreview: input.recapPreview,
          recapPreviewTruncated: input.recapPreviewTruncated,
        },
        turnId: input.turnId,
        createdAt: input.createdAt,
      },
      createdAt: input.createdAt,
    });
  };

  const scheduleProviderContextLifecycleActivityRetry = Effect.fnUntraced(function* (
    activityKey: string,
  ) {
    if (
      !ctx.pendingProviderContextLifecycleActivities.has(activityKey) ||
      ctx.queuedProviderContextLifecycleActivityRetries.has(activityKey)
    ) {
      return;
    }
    ctx.queuedProviderContextLifecycleActivityRetries.add(activityKey);
    yield* Queue.offer(ctx.providerContextLifecycleActivityRetryQueue, activityKey);
  });

  const retainAndAppendProviderContextLifecycleActivity = Effect.fnUntraced(function* (
    input: ProviderContextLifecycleActivityRecord,
    options: { readonly retryExisting?: boolean } = {},
  ) {
    const activityKey = providerContextLifecycleActivityKey(input);
    if (options.retryExisting === true) {
      if (ctx.pendingProviderContextLifecycleActivities.get(activityKey) !== input) {
        return "discarded" as const;
      }
    } else {
      ctx.pendingProviderContextLifecycleActivities.set(activityKey, input);
    }
    const activityAppended = yield* appendProviderContextLifecycleActivity(input).pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : scheduleProviderContextLifecycleActivityRetry(activityKey)
              .pipe(
                Effect.andThen(
                  Effect.logWarning("queued provider context lifecycle activity for retry", {
                    threadId: input.threadId,
                    turnId: input.turnId,
                    cause: Cause.pretty(cause),
                  }),
                ),
              )
              .pipe(Effect.as(false)),
      ),
    );
    if (ctx.pendingProviderContextLifecycleActivities.get(activityKey) !== input) {
      return "discarded" as const;
    }
    if (!activityAppended) {
      return "activity-pending" as const;
    }
    if (ctx.pendingProviderContextLifecycleActivities.get(activityKey) === input) {
      ctx.pendingProviderContextLifecycleActivities.delete(activityKey);
    }
    if (
      input.completeDurablePriorTranscript &&
      ctx.providerService.completePriorTranscriptBootstrap
    ) {
      // The durable bootstrap marker is the restart recovery path; retire it only after the idempotent activity committed.
      if (input.lifecycleGeneration === undefined) {
        return "durable-pending" as const;
      }
      return yield* ctx.providerService
        .completePriorTranscriptBootstrap({
          threadId: input.threadId,
          expectedLifecycleGeneration: input.lifecycleGeneration,
        })
        .pipe(
          Effect.as("completed" as const),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.logWarning(
                  "provider context lifecycle activity could not retire transcript bootstrap",
                  {
                    threadId: input.threadId,
                    turnId: input.turnId,
                    cause: Cause.pretty(cause),
                  },
                ).pipe(Effect.as("durable-pending" as const)),
          ),
        );
    }
    return "completed" as const;
  });

  const clearPendingContextBootstrapAttemptFlags = (
    threadId: string,
    attempt: PendingContextBootstrapAttempt,
  ) => {
    if (attempt.clearSidechat) {
      ctx.sidechatContextBootstrapThreadIds.delete(threadId);
    }
    if (attempt.clearFreshSessionTranscript) {
      ctx.freshSessionContextBootstrapThreadIds.delete(threadId);
      ctx.forkFromEarlierTurnContextThreadIds.delete(threadId);
    }
    if (attempt.clearRollbackTranscript) {
      ctx.rollbackContextBootstrapThreadIds.delete(threadId);
    }
  };

  const retirePendingContextBootstrapAttempt = (
    threadId: string,
    attempt: PendingContextBootstrapAttempt,
  ) => {
    if (ctx.pendingContextBootstrapAttempts.get(threadId) !== attempt) {
      return;
    }
    clearPendingContextBootstrapAttemptFlags(threadId, attempt);
    ctx.pendingContextBootstrapAttempts.delete(threadId);
  };

  const runProviderContextLifecycleActivityRetries = Stream.fromQueue(
    ctx.providerContextLifecycleActivityRetryQueue,
  ).pipe(
    Stream.runForEach((activityKey) =>
      Effect.sleep(Duration.millis(250)).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            ctx.queuedProviderContextLifecycleActivityRetries.delete(activityKey);
            const pending = ctx.pendingProviderContextLifecycleActivities.get(activityKey);
            if (!pending) {
              return;
            }
            const persistence = yield* retainAndAppendProviderContextLifecycleActivity(pending, {
              retryExisting: true,
            });
            if (persistence === "completed") {
              const attempt = ctx.pendingContextBootstrapAttempts.get(pending.threadId);
              if (attempt?.turnId === pending.turnId) {
                retirePendingContextBootstrapAttempt(pending.threadId, attempt);
              }
            } else if (persistence === "durable-pending") {
              const attempt = ctx.pendingContextBootstrapAttempts.get(pending.threadId);
              if (attempt?.turnId === pending.turnId) {
                ctx.pendingContextBootstrapAttempts.delete(pending.threadId);
              }
            }
          }),
        ),
      ),
    ),
  );

  const persistPriorTranscriptBootstrapCompletion = Effect.fnUntraced(function* (
    threadId: ThreadId,
    provider: ProviderKind,
    expectedLifecycleGeneration?: string,
  ) {
    if (!ctx.providerService.completePriorTranscriptBootstrap) {
      return false;
    }
    return yield* ctx.providerService
      .completePriorTranscriptBootstrap({
        threadId,
        ...(expectedLifecycleGeneration !== undefined ? { expectedLifecycleGeneration } : {}),
      })
      .pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logWarning(
            "provider command reactor could not mark transcript bootstrap complete",
            {
              threadId,
              provider,
              cause: Cause.pretty(cause),
            },
          ).pipe(Effect.as(false)),
        ),
      );
  });

  const completePendingContextBootstrapAttempt = Effect.fnUntraced(function* (
    threadId: ThreadId,
    attempt: PendingContextBootstrapAttempt,
    event: ProviderQueueDrainEvent,
  ) {
    // Keep bootstrap flags after cancel or failure: a bounded duplicate on retry beats dropping the only model-visible transcript copy.
    if (event.type !== "turn.completed" || event.payload.state !== "completed") {
      return;
    }
    if (!isProviderKind(event.provider)) {
      return;
    }
    ctx.completeInterruptEscalation(threadId, attempt.interruptEscalation);
    let lifecyclePersistenceOwnsDurableBootstrap = false;
    if (attempt.lifecycleEvidence !== null && attempt.turnId !== undefined) {
      lifecyclePersistenceOwnsDurableBootstrap = true;
      const lifecyclePersistence = yield* retainAndAppendProviderContextLifecycleActivity(
        toProviderContextLifecycleActivityRecord({
          threadId,
          turnId: attempt.turnId,
          provider: event.provider,
          evidence: attempt.lifecycleEvidence,
          createdAt: attempt.lifecycleEvidenceCreatedAt,
          completeDurablePriorTranscript: attempt.completeDurablePriorTranscript,
          ...(event.lifecycleGeneration !== undefined
            ? { lifecycleGeneration: event.lifecycleGeneration }
            : {}),
        }),
      );
      if (lifecyclePersistence === "activity-pending") {
        if (ctx.pendingContextBootstrapAttempts.get(threadId) === attempt) {
          clearPendingContextBootstrapAttemptFlags(threadId, attempt);
        }
        return;
      }
      if (lifecyclePersistence === "durable-pending") {
        return;
      }
    }
    if (ctx.pendingContextBootstrapAttempts.get(threadId) !== attempt) {
      return;
    }
    if (
      attempt.completeDurablePriorTranscript &&
      !lifecyclePersistenceOwnsDurableBootstrap &&
      ctx.providerService.completePriorTranscriptBootstrap
    ) {
      if (event.lifecycleGeneration === undefined) {
        return;
      }
      const completed = yield* persistPriorTranscriptBootstrapCompletion(
        threadId,
        event.provider,
        event.lifecycleGeneration,
      );
      if (!completed) {
        return;
      }
    }
    if (ctx.pendingContextBootstrapAttempts.get(threadId) !== attempt) {
      return;
    }
    retirePendingContextBootstrapAttempt(threadId, attempt);
  });

  const observePendingContextBootstrapTerminalEvent = Effect.fnUntraced(function* (
    event: ProviderQueueDrainEvent,
  ) {
    const attempt = ctx.pendingContextBootstrapAttempts.get(event.threadId);
    if (!attempt) {
      return;
    }
    if (attempt.turnId === undefined) {
      attempt.terminalEvent = event;
      return;
    }
    if (attempt.turnId !== event.turnId) {
      return;
    }
    if (event.type !== "turn.completed" || event.payload.state !== "completed") {
      if (ctx.pendingContextBootstrapAttempts.get(event.threadId) === attempt) {
        ctx.pendingContextBootstrapAttempts.delete(event.threadId);
      }
      return;
    }
    yield* completePendingContextBootstrapAttempt(event.threadId, attempt, event);
  });

  return {
    toProviderContextLifecycleActivityRecord,
    retainAndAppendProviderContextLifecycleActivity,
    runProviderContextLifecycleActivityRetries,
    persistPriorTranscriptBootstrapCompletion,
    completePendingContextBootstrapAttempt,
    observePendingContextBootstrapTerminalEvent,
  };
}

export type ContextLifecycle = ReturnType<typeof createContextLifecycle>;
