import { ThreadId, type OrchestrationEvent } from "@qooqi/contracts";
import type { QueryClient } from "@tanstack/react-query";
import { Throttler } from "@tanstack/react-pacer";

import { useComposerDraftStore } from "../composerDraftStore";
import {
  invalidateGitQueries,
  refreshGitQueriesForCwdsAfterActivity,
  refreshLocalGitQueriesForCwdsAfterActivity,
} from "../lib/gitReactQuery";
import {
  invalidateProjectFileQueriesForCwdsAfterActivity,
  projectQueryKeys,
} from "../lib/projectReactQuery";
import { providerQueryKeys } from "../lib/providerReactQuery";
import { serverQueryKeys } from "../lib/serverReactQuery";
import {
  coalesceOrchestrationUiEvents,
  isDeferrableBackgroundDomainEvent,
} from "../orchestrationEventCoalescing";
import { useStore } from "../store";
import { isThreadDetailVisible } from "../threadDetailSubscriptionRetention";
import { createCanvasMotionHold } from "~/lib/canvasMotion";
import { runThenSettle } from "~/lib/settle";
import {
  getGitInvalidationThreadIdForEvent,
  getProjectFileInvalidationThreadIdForEvent,
  getStudioOutputInvalidationThreadIdForEvent,
  getTurnDiffInvalidationThreadIdForEvent,
  invalidateFinalizedTurnDiffQueries,
  isLocalGitActivityInvalidationEvent,
  resolveGitInvalidationCwdForThreadId,
  shouldInvalidateGitQueriesForEvent,
  shouldInvalidateProviderQueriesForEvent,
} from "./-rootEventInvalidation";
import {
  BACKGROUND_DOMAIN_EVENT_FLUSH_HIDDEN_MS,
  BACKGROUND_DOMAIN_EVENT_FLUSH_VISIBLE_MS,
  MAX_CONSECUTIVE_INPUT_YIELD_DEFERRALS,
  QUERY_INVALIDATION_THROTTLE_MS,
  hasPendingUserInput,
  isPureStreamingTextBatch,
  shouldFlushDomainEventImmediately,
} from "./-rootEventPredicates";

export interface RootEventDomainQueueDeps {
  readonly queryClient: QueryClient;
  readonly applyOrchestrationEventsHotPath: (events: OrchestrationEvent[]) => void;
  readonly isDisposed: () => boolean;
}

export interface RootEventDomainQueue {
  readonly queueDomainEvent: (event: OrchestrationEvent) => void;
  readonly flushPendingDomainEvents: (options?: { readonly includeBackground?: boolean }) => void;
  readonly flushQueuedDomainEventsBeforeSnapshot: () => void;
  readonly flushPendingBackgroundDomainEvents: (onlyVisible?: boolean) => void;
  readonly runInReplayBatch: (applyBatch: () => void) => void;
  readonly scheduleThreadSettledInvalidations: (threadId: ThreadId) => void;
  readonly flushOnDispose: () => void;
  readonly dispose: () => void;
}

export function createRootEventDomainQueue(deps: RootEventDomainQueueDeps): RootEventDomainQueue {
  const { queryClient, applyOrchestrationEventsHotPath, isDisposed } = deps;

  let needsProviderInvalidation = false;
  let needsBroadGitInvalidation = false;
  let pendingGitInvalidationThreadIds = new Set<ThreadId>();
  let pendingLocalGitInvalidationThreadIds = new Set<ThreadId>();
  let pendingProjectFileInvalidationThreadIds = new Set<ThreadId>();
  let pendingTurnDiffInvalidationThreadIds = new Set<ThreadId>();
  let pendingStudioOutputInvalidationThreadIds = new Set<ThreadId>();
  let pendingDomainEvents: OrchestrationEvent[] = [];
  const pendingBackgroundDomainEventsByThread = new Map<ThreadId, OrchestrationEvent[]>();
  let backgroundDomainEventFlushTimer: number | null = null;
  let consecutiveInputYieldDeferrals = 0;
  let inputYieldFlushTimer: number | null = null;
  const immediatelyFlushedAssistantMessageIds = new Set<string>();
  // Set while a batched cursor-resume replay is being queued: the batch ends
  // with one synchronous flush, so no event inside it may flush on its own.
  let queueingThreadReplayBatch = false;

  const clearBackgroundDomainEventFlushTimer = () => {
    if (backgroundDomainEventFlushTimer !== null) {
      window.clearTimeout(backgroundDomainEventFlushTimer);
      backgroundDomainEventFlushTimer = null;
    }
  };

  const drainAllBackgroundDomainEvents = (): OrchestrationEvent[] => {
    clearBackgroundDomainEventFlushTimer();
    if (pendingBackgroundDomainEventsByThread.size === 0) {
      return [];
    }
    const drained: OrchestrationEvent[] = [];
    for (const events of pendingBackgroundDomainEventsByThread.values()) {
      for (const event of events) {
        drained.push(event);
      }
    }
    pendingBackgroundDomainEventsByThread.clear();
    return drained;
  };

  const applyBackgroundDomainEventsAfterForeground = (backgroundEvents: OrchestrationEvent[]) => {
    if (backgroundEvents.length === 0) {
      return;
    }
    // Drain pendingDomainEvents first: background events arrived after queued non-deferrable ones, preserving per-thread order.
    if (pendingDomainEvents.length > 0) {
      const combined = [...pendingDomainEvents, ...backgroundEvents];
      pendingDomainEvents = [];
      applyOrchestrationEventsHotPath(coalesceOrchestrationUiEvents(combined));
      return;
    }
    applyOrchestrationEventsHotPath(coalesceOrchestrationUiEvents(backgroundEvents));
  };

  const flushPendingBackgroundDomainEvents = (onlyVisible = false) => {
    if (pendingBackgroundDomainEventsByThread.size === 0) {
      clearBackgroundDomainEventFlushTimer();
      return;
    }
    if (!onlyVisible) {
      const drained = drainAllBackgroundDomainEvents();
      applyBackgroundDomainEventsAfterForeground(drained);
      return;
    }
    const drained: OrchestrationEvent[] = [];
    for (const [threadId, events] of pendingBackgroundDomainEventsByThread) {
      if (!isThreadDetailVisible(threadId)) continue;
      pendingBackgroundDomainEventsByThread.delete(threadId);
      for (const event of events) {
        drained.push(event);
      }
    }
    if (pendingBackgroundDomainEventsByThread.size === 0) {
      clearBackgroundDomainEventFlushTimer();
    }
    applyBackgroundDomainEventsAfterForeground(drained);
  };

  const scheduleBackgroundDomainEventFlush = () => {
    if (backgroundDomainEventFlushTimer !== null || isDisposed()) {
      return;
    }
    const delayMs =
      typeof document !== "undefined" && document.visibilityState === "hidden"
        ? BACKGROUND_DOMAIN_EVENT_FLUSH_HIDDEN_MS
        : BACKGROUND_DOMAIN_EVENT_FLUSH_VISIBLE_MS;
    backgroundDomainEventFlushTimer = window.setTimeout(() => {
      backgroundDomainEventFlushTimer = null;
      if (isDisposed()) return;
      flushPendingBackgroundDomainEvents(false);
    }, delayMs);
  };

  const flushPendingQueryInvalidations = () => {
    if (needsProviderInvalidation) {
      needsProviderInvalidation = false;
      pendingProjectFileInvalidationThreadIds = new Set();
      pendingTurnDiffInvalidationThreadIds = new Set();
      void queryClient.invalidateQueries({ queryKey: providerQueryKeys.all });
      void queryClient.invalidateQueries({ queryKey: projectQueryKeys.all });
    } else if (pendingTurnDiffInvalidationThreadIds.size > 0) {
      const scoped = invalidateFinalizedTurnDiffQueries(
        queryClient,
        useStore.getState(),
        pendingTurnDiffInvalidationThreadIds,
      );
      pendingTurnDiffInvalidationThreadIds = new Set();
      if (!scoped) {
        pendingProjectFileInvalidationThreadIds = new Set();
      }
    }
    if (pendingProjectFileInvalidationThreadIds.size > 0) {
      const currentState = useStore.getState();
      const fileChangeCwds = new Set<string>();
      for (const threadId of pendingProjectFileInvalidationThreadIds) {
        const cwd = resolveGitInvalidationCwdForThreadId(currentState, threadId);
        if (cwd) {
          fileChangeCwds.add(cwd);
        }
      }
      pendingProjectFileInvalidationThreadIds = new Set();
      if (fileChangeCwds.size > 0) {
        invalidateProjectFileQueriesForCwdsAfterActivity(queryClient, fileChangeCwds);
      } else {
        void queryClient.invalidateQueries({ queryKey: projectQueryKeys.all });
      }
    }
    if (pendingStudioOutputInvalidationThreadIds.size > 0) {
      for (const threadId of pendingStudioOutputInvalidationThreadIds) {
        void queryClient.invalidateQueries({
          queryKey: serverQueryKeys.studioThreadOutputs(threadId),
        });
      }
      pendingStudioOutputInvalidationThreadIds = new Set();
    }
    if (needsBroadGitInvalidation) {
      needsBroadGitInvalidation = false;
      pendingGitInvalidationThreadIds = new Set();
      pendingLocalGitInvalidationThreadIds = new Set();
      void invalidateGitQueries(queryClient);
    } else if (
      pendingGitInvalidationThreadIds.size > 0 ||
      pendingLocalGitInvalidationThreadIds.size > 0
    ) {
      const currentState = useStore.getState();
      const scopedCwds = new Set<string>();
      const localCwds = new Set<string>();
      let hasUnresolvedThread = false;
      for (const [threadIds, cwds] of [
        [pendingGitInvalidationThreadIds, scopedCwds],
        [pendingLocalGitInvalidationThreadIds, localCwds],
      ] as const) {
        for (const threadId of threadIds) {
          const cwd = resolveGitInvalidationCwdForThreadId(currentState, threadId);
          if (cwd) {
            cwds.add(cwd);
          } else {
            hasUnresolvedThread = true;
          }
        }
      }
      pendingGitInvalidationThreadIds = new Set();
      pendingLocalGitInvalidationThreadIds = new Set();
      if (hasUnresolvedThread || (scopedCwds.size === 0 && localCwds.size === 0)) {
        void invalidateGitQueries(queryClient);
      } else {
        refreshGitQueriesForCwdsAfterActivity(queryClient, scopedCwds);
        refreshLocalGitQueriesForCwdsAfterActivity(
          queryClient,
          [...localCwds].filter((cwd) => !scopedCwds.has(cwd)),
        );
      }
    }
  };

  const queryInvalidationThrottler = new Throttler(
    () => {
      if (isDisposed()) return;
      flushPendingQueryInvalidations();
    },
    {
      wait: QUERY_INVALIDATION_THROTTLE_MS,
      leading: false,
      trailing: true,
    },
  );

  const hasPendingQueryInvalidations = () =>
    needsProviderInvalidation ||
    needsBroadGitInvalidation ||
    pendingTurnDiffInvalidationThreadIds.size > 0 ||
    pendingProjectFileInvalidationThreadIds.size > 0 ||
    pendingStudioOutputInvalidationThreadIds.size > 0 ||
    pendingGitInvalidationThreadIds.size > 0 ||
    pendingLocalGitInvalidationThreadIds.size > 0;

  const flushPendingDomainEvents = (options?: { readonly includeBackground?: boolean }) => {
    if (inputYieldFlushTimer !== null) {
      window.clearTimeout(inputYieldFlushTimer);
      inputYieldFlushTimer = null;
    }
    consecutiveInputYieldDeferrals = 0;
    if (options?.includeBackground) {
      const backgroundEvents = drainAllBackgroundDomainEvents();
      if (backgroundEvents.length > 0) {
        pendingDomainEvents =
          pendingDomainEvents.length > 0
            ? [...pendingDomainEvents, ...backgroundEvents]
            : backgroundEvents;
      }
    }
    if (pendingDomainEvents.length > 0) {
      applyOrchestrationEventsHotPath(coalesceOrchestrationUiEvents(pendingDomainEvents));
      pendingDomainEvents = [];
    }
    if (
      options?.includeBackground ||
      needsProviderInvalidation ||
      pendingTurnDiffInvalidationThreadIds.size > 0
    ) {
      queryInvalidationThrottler.cancel();
      flushPendingQueryInvalidations();
    } else if (hasPendingQueryInvalidations()) {
      queryInvalidationThrottler.maybeExecute();
    }
  };

  const flushAfterInput = () => {
    if (
      isPureStreamingTextBatch(pendingDomainEvents) &&
      hasPendingUserInput() &&
      consecutiveInputYieldDeferrals < MAX_CONSECUTIVE_INPUT_YIELD_DEFERRALS
    ) {
      consecutiveInputYieldDeferrals += 1;
      if (inputYieldFlushTimer === null) {
        inputYieldFlushTimer = window.setTimeout(() => {
          inputYieldFlushTimer = null;
          if (isDisposed()) return;
          flushAfterInput();
        }, 16);
      }
      return;
    }
    flushPendingDomainEvents();
  };

  // Each flush re-renders every live chat: on the Infinity canvas that would stall a pan.
  const canvasMotionHold = createCanvasMotionHold(flushAfterInput);
  const domainEventFlushThrottler = new Throttler(canvasMotionHold.request, {
    wait: 100,
    leading: false,
    trailing: true,
  });

  // Queued events already advanced their cursor; flushing them after the snapshot would re-append deltas and regress session state.
  const flushQueuedDomainEventsBeforeSnapshot = () => {
    domainEventFlushThrottler.cancel();
    flushPendingDomainEvents({ includeBackground: true });
  };

  const queueDomainEvent = (event: OrchestrationEvent) => {
    const eventThreadId =
      "threadId" in event.payload ? ThreadId.makeUnsafe(String(event.payload.threadId)) : null;
    const isVisible = eventThreadId === null ? true : isThreadDetailVisible(eventThreadId);
    const deferBackground =
      !queueingThreadReplayBatch &&
      eventThreadId !== null &&
      isDeferrableBackgroundDomainEvent(event, isVisible);

    if (deferBackground) {
      const existing = pendingBackgroundDomainEventsByThread.get(eventThreadId);
      if (existing) {
        existing.push(event);
      } else {
        pendingBackgroundDomainEventsByThread.set(eventThreadId, [event]);
      }
    } else {
      if (eventThreadId !== null) {
        const buffered = pendingBackgroundDomainEventsByThread.get(eventThreadId);
        if (buffered && buffered.length > 0) {
          pendingBackgroundDomainEventsByThread.delete(eventThreadId);
          for (const bufferedEvent of buffered) {
            pendingDomainEvents.push(bufferedEvent);
          }
        }
        if (pendingBackgroundDomainEventsByThread.size === 0) {
          clearBackgroundDomainEventFlushTimer();
        }
      }
      pendingDomainEvents.push(event);
    }

    if (event.type === "thread.interaction-mode-set" && event.payload.reason === "plan-approved") {
      useComposerDraftStore.getState().leavePlanInteractionMode(event.payload.threadId);
    }
    if (shouldInvalidateProviderQueriesForEvent(event)) {
      needsProviderInvalidation = true;
    }
    const turnDiffThreadId = getTurnDiffInvalidationThreadIdForEvent(event);
    if (turnDiffThreadId) {
      pendingTurnDiffInvalidationThreadIds.add(turnDiffThreadId);
    }
    const projectFileThreadId = getProjectFileInvalidationThreadIdForEvent(event);
    if (projectFileThreadId) {
      pendingProjectFileInvalidationThreadIds.add(projectFileThreadId);
    }
    const studioOutputThreadId = getStudioOutputInvalidationThreadIdForEvent(event);
    if (studioOutputThreadId) {
      pendingStudioOutputInvalidationThreadIds.add(studioOutputThreadId);
    }
    if (shouldInvalidateGitQueriesForEvent(event)) {
      const threadId = getGitInvalidationThreadIdForEvent(event);
      if (threadId && isLocalGitActivityInvalidationEvent(event)) {
        pendingLocalGitInvalidationThreadIds.add(threadId);
      } else if (threadId) {
        pendingGitInvalidationThreadIds.add(threadId);
      } else {
        needsBroadGitInvalidation = true;
      }
    }
    if (deferBackground) {
      scheduleBackgroundDomainEventFlush();
      if (needsProviderInvalidation || pendingTurnDiffInvalidationThreadIds.size > 0) {
        domainEventFlushThrottler.maybeExecute();
      } else if (hasPendingQueryInvalidations()) {
        queryInvalidationThrottler.maybeExecute();
      }
      return;
    }
    if (
      shouldFlushDomainEventImmediately(event, immediatelyFlushedAssistantMessageIds) &&
      !queueingThreadReplayBatch
    ) {
      domainEventFlushThrottler.cancel();
      flushPendingDomainEvents();
      return;
    }
    if (queueingThreadReplayBatch) {
      return;
    }
    domainEventFlushThrottler.maybeExecute();
  };

  const runInReplayBatch = (applyBatch: () => void) => {
    // Commit a cursor-resume gap in one store update so a stale cached turn does not flicker through intermediate states.
    queueingThreadReplayBatch = true;
    runThenSettle(applyBatch, () => {
      queueingThreadReplayBatch = false;
    });
    domainEventFlushThrottler.cancel();
    flushPendingDomainEvents({ includeBackground: true });
  };

  const scheduleThreadSettledInvalidations = (threadId: ThreadId) => {
    pendingTurnDiffInvalidationThreadIds.add(threadId);
    pendingProjectFileInvalidationThreadIds.add(threadId);
    pendingGitInvalidationThreadIds.add(threadId);
    pendingStudioOutputInvalidationThreadIds.add(threadId);
    domainEventFlushThrottler.maybeExecute();
  };

  const flushOnDispose = () => {
    flushPendingDomainEvents({ includeBackground: true });
  };

  const dispose = () => {
    clearBackgroundDomainEventFlushTimer();
    needsProviderInvalidation = false;
    needsBroadGitInvalidation = false;
    pendingGitInvalidationThreadIds = new Set();
    pendingLocalGitInvalidationThreadIds = new Set();
    pendingProjectFileInvalidationThreadIds = new Set();
    pendingTurnDiffInvalidationThreadIds = new Set();
    pendingStudioOutputInvalidationThreadIds = new Set();
    pendingDomainEvents = [];
    pendingBackgroundDomainEventsByThread.clear();
    domainEventFlushThrottler.cancel();
    canvasMotionHold.cancel();
    queryInvalidationThrottler.cancel();
    if (inputYieldFlushTimer !== null) {
      window.clearTimeout(inputYieldFlushTimer);
      inputYieldFlushTimer = null;
    }
  };

  return {
    queueDomainEvent,
    flushPendingDomainEvents,
    flushQueuedDomainEventsBeforeSnapshot,
    flushPendingBackgroundDomainEvents,
    runInReplayBatch,
    scheduleThreadSettledInvalidations,
    flushOnDispose,
    dispose,
  };
}
