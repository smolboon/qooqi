import {
  ORCHESTRATION_STREAM_OVERFLOW_CODE,
  ThreadId,
  WS_STREAM_LIMITS,
  type NativeApi,
  type OrchestrationEvent,
  type OrchestrationShellSnapshot,
  type OrchestrationShellStreamEvent,
  type ProjectId,
  type ServerConfig,
  type ServerSettingsView,
} from "@qooqi/contracts";
import { settingsChangedBeyondNewThreadDefaults } from "@qooqi/shared/serverSettings";
import { isSidechatThread } from "@qooqi/shared/sidechatThread";
import { defaultTerminalTitleForCliKind } from "@qooqi/shared/terminalThreads";
import type { QueryClient } from "@tanstack/react-query";
import type { UseNavigateResult, useRouter } from "@tanstack/react-router";

import {
  didProviderCommandDiscoverySettingsChange,
  didProviderEnablementChange,
} from "../appSettings";
import { createArtifactPaneOpener } from "../components/artifacts/artifactPane";
import { useProjectAgentSummariesStore } from "../components/chat/project/useProjectAgentSummaries";
import { readSidebarUiState } from "../components/Sidebar.uiState";
import { terminalEventDispatcher } from "../components/terminal/terminalEventDispatcher";
import { toastManager } from "../components/ui/toast";
import { useComposerDraftStore } from "../composerDraftStore";
import { resolveAndPersistPreferredEditor } from "../editorPreferences";
import { invalidateAccountStatus } from "../lib/accountReactQuery";
import {
  forgetMissingThreadPanels,
  forgetRemovedThreadPanels,
} from "../lib/deletedThreadPanelState";
import { dockTerminalThreadId } from "../lib/dockTerminalScope";
import { collectGroupProjectIds } from "../lib/groupProjects";
import { onControllerStateChange } from "../lib/hosts/connectionClients";
import {
  subscribeWorkspaceKeybindings,
  withWorkspaceKeybindings,
} from "../lib/hosts/workspaceKeybindings";
import { providerModelDiscoveryInvalidationFingerprint } from "../lib/providerDiscoveryInvalidation";
import { providerDiscoveryQueryKeys } from "../lib/providerDiscoveryReactQuery";
import {
  invalidateProviderUsageQueries,
  reconcileServerProviderStatuses,
  refreshServerConfigAfterTransportOpen,
  serverConfigQueryOptions,
  serverQueryKeys,
  serverSettingsQueryOptions,
} from "../lib/serverReactQuery";
import {
  collectActiveTerminalThreadIds,
  removeOrphanedTerminalRuntimes,
} from "../lib/terminalStateCleanup";
import { hasPendingTurnDispatch, subscribePendingTurnDispatch } from "../pendingTurnDispatch";
import { useProjectRunStore } from "../projectRunStore";
import {
  registerEmptyRouteRestoreRefresh,
  registerShellSnapshotRefresh,
  runEmptyRouteRestoreRefresh,
} from "../routeRestoreRefreshCoordinator";
import { resolveSplitViewThreadIds, useSplitViewStore } from "../splitViewStore";
import { useStore } from "../store";
import { EMPTY_THREAD_IDS } from "../storeState";
import { terminalActivityFromEvent } from "../terminalActivity";
import { selectThreadTerminalState, useTerminalStateStore } from "../terminalStateStore";
import { getThreadFromState } from "../threadDerivation";
import {
  isLiveThreadStreamDelivering,
  isThreadDetailVerifiedInSync,
  shouldDeferProjectionReconcileForActiveLiveStream,
} from "../threadDetailCatchupPolicy";
import {
  advanceThreadDetailResumeCursor,
  buildThreadSubscribeInput,
  clearThreadDetailResumeCursor,
  getThreadDetailResumeCursor,
  setThreadDetailResumeCursor,
} from "../threadDetailResumeCursors";
import {
  getRetainedThreadDetailIdsSnapshot,
  isThreadDetailRetained,
  isThreadDetailVisible,
  resolveThreadDetailSubscriptionLeaseIds,
  subscribeRetainedThreadDetailIds,
  subscribeThreadDetailEvictions,
  subscribeVisibleThreadDetailIds,
} from "../threadDetailSubscriptionRetention";
import { registerThreadDetailSyncRetry, retryThreadDetailSync } from "../threadDetailSyncRetry";
import { useWorkspacePathsStore } from "../workspacePathsStore";
import {
  onExecutionGenerationChanged,
  onServerConfigUpdated,
  onServerProviderStatusesUpdated,
  onServerSettingsUpdated,
  onServerWelcome,
  onShellStreamFailure,
  onThreadStreamFailure,
  readLatestServerConfigSnapshot,
} from "../wsNativeApi";
import { addWsTransportStateListener } from "../wsTransportEvents";
import { t } from "~/i18n";
import { settleAfter } from "~/lib/settle";
import { canBatchBackgroundShell, createBackgroundShellBatch } from "./-backgroundShellBatch";
import { resolveChatIndexRestoreRoute } from "./-chatIndexRoute.logic";
import { createRootEventDomainQueue } from "./-rootEventDomainQueue";
import {
  PENDING_SHELL_EVENT_BUFFER_LIMIT,
  PENDING_THREAD_EVENT_BUFFER_LIMIT,
  SHELL_SNAPSHOT_BOOTSTRAP_FALLBACK_DELAY_MS,
  THREAD_DETAIL_CATCHUP_IDLE_INTERVAL_MS,
  THREAD_DETAIL_CATCHUP_INTERVAL_MS,
  THREAD_DETAIL_PROJECTION_RECONCILE_INTERVAL_MS,
  THREAD_DETAIL_PROJECTION_RECONCILE_MAX_CONCURRENCY,
  THREAD_DETAIL_PROJECTION_RECONCILE_MAX_INTERVAL_MS,
  THREAD_DETAIL_PROJECTION_RECONCILE_MAX_NOOP_STREAK,
  THREAD_DETAIL_REPLAY_MAX_NOOP_STREAK,
  THREAD_DETAIL_TERMINAL_FENCE_RECONCILE_DELAY_MS,
  appendBounded,
  isPendingInteractionDetailMissing,
  isThreadDetailEventForThread,
  reconcilePromotedDraftFromThreadDetail,
  reconcilePromotedDraftsFromShellThreads,
  releaseOrphanedThreadDetail,
  shouldPollThreadDetailCatchup,
  shouldReconcileThreadProjection,
  threadOverflowToastId,
} from "./-rootEventPredicates";
import { canApplyThreadSnapshot } from "./-threadDetailOwnership";
import {
  bufferPreSnapshotThreadEvent,
  createPreSnapshotThreadEventBuffer,
  drainPreSnapshotThreadEvents,
  shouldApplyThreadStreamSnapshot,
} from "./-threadDetailSnapshotOrdering";
import {
  ThreadSubscriptionRegistry,
  type ThreadCatchupBackoff,
} from "./-threadSubscriptionRegistry";
import {
  doesSnapshotSatisfyTerminalFence,
  isTerminalThreadSessionStatus,
} from "./-threadTerminalFence";

type RegisteredAppRouter = ReturnType<typeof useRouter>;
type StoreActions = ReturnType<typeof useStore.getState>;
type TerminalStoreActions = ReturnType<typeof useTerminalStateStore.getState>;
type WorkspacePathsActions = ReturnType<typeof useWorkspacePathsStore.getState>;

export interface RootEventSessionDeps {
  readonly api: NativeApi;
  readonly queryClient: QueryClient;
  readonly router: RegisteredAppRouter;
  readonly navigate: UseNavigateResult<string>;
  readonly pathnameRef: { readonly current: string };
  readonly handledBootstrapThreadIdRef: { current: string | null };
  readonly visibleThreadIdsRef: { readonly current: readonly ThreadId[] };
  readonly currentVisibleThreadIdsRef: { readonly current: readonly ThreadId[] };
  readonly syncServerShellSnapshot: StoreActions["syncServerShellSnapshot"];
  readonly syncServerThreadDetailHotPath: StoreActions["syncServerThreadDetailHotPath"];
  readonly applyShellEvent: StoreActions["applyShellEvent"];
  readonly applyShellEvents: StoreActions["applyShellEvents"];
  readonly applyOrchestrationEventsHotPath: StoreActions["applyOrchestrationEventsHotPath"];
  readonly setProjectExpanded: StoreActions["setProjectExpanded"];
  readonly removeOrphanedTerminalStates: TerminalStoreActions["removeOrphanedTerminalStates"];
  readonly setServerWorkspacePaths: WorkspacePathsActions["setServerWorkspacePaths"];
}

export interface RootEventSession {
  readonly reconcileThreadSubscriptions: (threadIds: readonly ThreadId[]) => Promise<void>;
  readonly dispose: () => void;
}

export function attachRootEventSession(deps: RootEventSessionDeps): RootEventSession {
  const {
    api,
    queryClient,
    router,
    navigate,
    pathnameRef,
    handledBootstrapThreadIdRef,
    visibleThreadIdsRef,
    currentVisibleThreadIdsRef,
    syncServerShellSnapshot,
    syncServerThreadDetailHotPath,
    applyShellEvent,
    applyShellEvents,
    applyOrchestrationEventsHotPath,
    setProjectExpanded,
    removeOrphanedTerminalStates,
    setServerWorkspacePaths,
  } = deps;

  let disposed = false;
  let providerDiscoveryInvalidationFingerprint: string | null = null;
  let shellSnapshotSequence = -1;
  let awaitingShellFence = true;
  let shellSubscriptionGeneration = 0;
  let shellSnapshotReceivedGeneration = -1;
  let pendingShellEvents: OrchestrationShellStreamEvent[] = [];
  const threadStates = new ThreadSubscriptionRegistry();
  let nextThreadSubscriptionGeneration = 0;
  let reconcileThreadSubscriptionsChain = Promise.resolve();

  const domainQueue = createRootEventDomainQueue({
    queryClient,
    applyOrchestrationEventsHotPath,
    isDisposed: () => disposed,
  });

  const armThreadProjectionTerminalFence = (threadId: ThreadId, sequence: number): void => {
    threadStates.armTerminalFence(threadId, sequence, Date.now());
    threadStates.set(
      threadId,
      "nextProjectionReconcileAt",
      Date.now() + THREAD_DETAIL_TERMINAL_FENCE_RECONCILE_DELAY_MS,
    );
  };

  const clearThreadProjectionTerminalFence = (threadId: ThreadId): void => {
    threadStates.clear(threadId, "terminalFence");
  };

  const isDraftThreadAwaitingProjection = (threadId: ThreadId): boolean => {
    if (useComposerDraftStore.getState().draftThreadsByThreadId[threadId] === undefined) {
      return false;
    }
    return (
      threadStates.get(threadId, "snapshotSequence") === undefined ||
      getThreadFromState(useStore.getState(), threadId) === undefined
    );
  };

  const resolveThreadCatchupBackoff = (threadId: ThreadId): ThreadCatchupBackoff => {
    const turnId = getThreadFromState(useStore.getState(), threadId)?.latestTurn?.turnId ?? null;
    let entry = threadStates.get(threadId, "catchupBackoff");
    if (entry === undefined || entry.turnId !== turnId) {
      entry = {
        turnId,
        replayNoopStreak: 0,
        nextReplayAt: 0,
        reconcileNoopStreak: 0,
        appliedEventSerial: 0,
        emptyReplayAtEventSerial: null,
        lastProjectionReconciledAt: null,
        liveDeferralAnchorAt: null,
      };
      threadStates.set(threadId, "catchupBackoff", entry);
    }
    return entry;
  };
  const noteThreadReplayResult = (threadId: ThreadId, appliedEventCount: number): void => {
    const entry = resolveThreadCatchupBackoff(threadId);
    if (appliedEventCount > 0) {
      entry.replayNoopStreak = 0;
      entry.nextReplayAt = 0;
      return;
    }
    entry.emptyReplayAtEventSerial = entry.appliedEventSerial;
    entry.replayNoopStreak = Math.min(
      entry.replayNoopStreak + 1,
      THREAD_DETAIL_REPLAY_MAX_NOOP_STREAK,
    );
    entry.nextReplayAt =
      Date.now() + THREAD_DETAIL_CATCHUP_INTERVAL_MS * 2 ** entry.replayNoopStreak;
  };
  const noteThreadReconcileResult = (threadId: ThreadId, wasNoop: boolean): void => {
    const entry = resolveThreadCatchupBackoff(threadId);
    entry.reconcileNoopStreak = wasNoop
      ? Math.min(entry.reconcileNoopStreak + 1, THREAD_DETAIL_PROJECTION_RECONCILE_MAX_NOOP_STREAK)
      : 0;
  };
  // An unsent local draft without an active dispatch is not out of sync; let its poll back off instead of polling SQLite every 5s.
  const hasThreadProjectionRepairPending = (threadId: ThreadId): boolean =>
    threadStates.get(threadId, "terminalFence") !== undefined || hasPendingTurnDispatch(threadId);
  const nextThreadProjectionReconcileDelayMs = (threadId: ThreadId): number => {
    if (hasThreadProjectionRepairPending(threadId)) {
      const entry = resolveThreadCatchupBackoff(threadId);
      entry.reconcileNoopStreak = 0;
      return THREAD_DETAIL_PROJECTION_RECONCILE_INTERVAL_MS;
    }
    const entry = resolveThreadCatchupBackoff(threadId);
    return THREAD_DETAIL_PROJECTION_RECONCILE_INTERVAL_MS * 2 ** entry.reconcileNoopStreak;
  };

  const removeOrphanedTerminalsForCurrentState = () => {
    const draftThreadIds = Object.keys(
      useComposerDraftStore.getState().draftThreadsByThreadId,
    ) as ThreadId[];
    const { threadIds, threadShellById } = useStore.getState();
    const activeThreadIds = collectActiveTerminalThreadIds({
      snapshotThreads: (threadIds ?? EMPTY_THREAD_IDS).flatMap((id) => {
        const shell = threadShellById?.[id];
        return shell ? [{ id, deletedAt: null, archivedAt: shell.archivedAt ?? null }] : [];
      }),
      draftThreadIds,
    });
    // Snapshot first: the set is mutated while iterating.
    for (const activeThreadId of Array.from(activeThreadIds)) {
      activeThreadIds.add(dockTerminalThreadId(activeThreadId));
    }
    removeOrphanedTerminalStates(activeThreadIds);
    removeOrphanedTerminalRuntimes(activeThreadIds);
  };

  const backgroundShellUpdates = createBackgroundShellBatch((batch) => {
    applyShellEvents(batch);
    if (batch.some(({ thread }) => thread.archivedAt != null))
      removeOrphanedTerminalsForCurrentState();
  }, PENDING_SHELL_EVENT_BUFFER_LIMIT);

  const beginThreadSubscription = (threadId: ThreadId) => {
    backgroundShellUpdates.flush();
    // Seed the live cursor on resume so events apply at once; buffering for a snapshot caused the resubscribe race that re-shipped history.
    const resumeCursor = getThreadDetailResumeCursor(threadId);
    nextThreadSubscriptionGeneration += 1;
    threadStates.beginSubscription(threadId, {
      resumeCursor,
      pendingEvents: createPreSnapshotThreadEventBuffer(),
      subscriptionGeneration: nextThreadSubscriptionGeneration,
      nextProjectionReconcileAt: Date.now() + THREAD_DETAIL_PROJECTION_RECONCILE_INTERVAL_MS,
    });
  };

  // The reducer ignores detail events for threads the store lacks; advancing the cursor first would vouch for events that never landed.
  const openLiveArtifact = createArtifactPaneOpener();
  const applyFencedThreadEvent = (
    threadId: ThreadId,
    event: OrchestrationEvent,
    source: "stream" | "replay",
  ): boolean => {
    const state = useStore.getState();
    if (!getThreadFromState(state, threadId)) {
      threadStates.clear(threadId, "snapshotSequence");
      threadStates.clear(threadId, "pendingEvents");
      clearThreadDetailResumeCursor(threadId);
      if (threadStates.isSubscribed(threadId)) {
        void reconcileThreadProjection(threadId).catch(() => undefined);
      }
      return false;
    }
    threadStates.set(threadId, "snapshotSequence", event.sequence);
    advanceThreadDetailResumeCursor(threadId, event.sequence);
    domainQueue.queueDomainEvent(event);
    if (
      source === "stream" &&
      event.type === "thread.activity-appended" &&
      event.payload.activity.kind === "visual.shown"
    ) {
      const access = queryClient.getQueryData(serverConfigQueryOptions().queryKey)?.artifacts;
      if (access?.access === "granted")
        openLiveArtifact(threadId, event.payload.activity, access.ownerScope);
    }
    // Catch-up replay can advance a dead stream's cursor; only that stream's
    // own delivery proves recovery and can dismiss its exhausted failure.
    if (source === "stream" && state.threadDetailSyncById?.[threadId] === "failed") {
      useStore.getState().clearThreadDetailSyncFailure(threadId);
      toastManager.close(threadOverflowToastId(threadId));
    }
    const backoff = threadStates.get(threadId, "catchupBackoff");
    if (backoff !== undefined) {
      backoff.replayNoopStreak = 0;
      backoff.nextReplayAt = 0;
      backoff.appliedEventSerial += 1;
    }
    if (source === "stream") threadStates.set(threadId, "lastLiveEventAt", Date.now());
    return true;
  };

  const flushThreadBuffer = (threadId: ThreadId, snapshotSequence: number) => {
    const { events, lostEvents } = drainPreSnapshotThreadEvents(
      threadStates.get(threadId, "pendingEvents"),
      threadStates.get(threadId, "snapshotSequence") ?? snapshotSequence,
    );
    threadStates.clear(threadId, "pendingEvents");
    if (lostEvents) {
      threadStates.clear(threadId, "snapshotSequence");
      threadStates.set(threadId, "pendingEvents", createPreSnapshotThreadEventBuffer());
      void refreshThreadSnapshot(threadId);
      return;
    }
    for (const event of events) {
      if (!applyFencedThreadEvent(threadId, event, "stream")) {
        return;
      }
    }
  };

  const flushShellBuffer = (snapshotSequence: number) => {
    const nextPending = pendingShellEvents
      .filter((event) => event.sequence > snapshotSequence)
      .toSorted((left, right) => left.sequence - right.sequence);
    pendingShellEvents = [];
    const last = nextPending.at(-1);
    if (!last) return;
    shellSnapshotSequence = Math.max(shellSnapshotSequence, last.sequence);
    applyShellEvents(nextPending);
    forgetRemovedThreadPanels(nextPending);
  };

  const reconcileThreadSubscriptions = async (threadIds: readonly ThreadId[]) => {
    const nextThreadIds = new Set(threadIds);
    const leasedBeforeRemovals = threadStates.subscribedThreadIds();
    const activeCountBeforeRemovals = leasedBeforeRemovals.length;
    const removals = leasedBeforeRemovals.filter((threadId) => !nextThreadIds.has(threadId));
    const additions = [...nextThreadIds].filter((threadId) => !threadStates.isSubscribed(threadId));
    if (removals.length === 0 && additions.length === 0) {
      return;
    }

    const mustReleaseBeforeSubscribing =
      removals.length > 0 &&
      activeCountBeforeRemovals + additions.length > WS_STREAM_LIMITS.threadPerClient;
    for (const threadId of removals) {
      threadStates.forget(threadId);
    }
    // A retention eviction can refresh a thread whose lease is dropping, so its snapshot may land after; free it or it stays forever.
    releaseOrphanedThreadDetail({ releasedThreadIds: removals });
    const unsubscribePromise =
      removals.length > 0
        ? Promise.all(
            removals.map((threadId) =>
              api.orchestration.unsubscribeThread({ threadId }).catch(() => undefined),
            ),
          )
        : null;
    if (mustReleaseBeforeSubscribing && unsubscribePromise) {
      await unsubscribePromise;
      if (disposed) return;
    }

    for (const threadId of additions) {
      beginThreadSubscription(threadId);
      threadStates.markSubscribed(threadId);
    }
    const subscribePromise =
      additions.length > 0
        ? Promise.all(
            additions.map((threadId) =>
              api.orchestration
                .subscribeThread(buildThreadSubscribeInput(threadId))
                .catch(() => undefined),
            ),
          )
        : null;
    if (subscribePromise) {
      await subscribePromise;
    }
    if (!mustReleaseBeforeSubscribing && unsubscribePromise) {
      await unsubscribePromise;
    }
  };

  const enqueueThreadSubscriptionOperation = (operation: () => Promise<void>) => {
    reconcileThreadSubscriptionsChain = reconcileThreadSubscriptionsChain
      .catch(() => undefined)
      .then(() => {
        if (!disposed) return operation();
      });
    return reconcileThreadSubscriptionsChain;
  };

  const unregisterThreadDetailSyncRetry = registerThreadDetailSyncRetry((threadId) =>
    enqueueThreadSubscriptionOperation(async () => {
      if (disposed || !threadStates.isSubscribed(threadId)) return;
      beginThreadSubscription(threadId);
      const generation = threadStates.get(threadId, "subscriptionGeneration");
      useStore.getState().clearThreadDetailSyncFailure(threadId);
      try {
        await api.orchestration.subscribeThread(buildThreadSubscribeInput(threadId));
      } catch {
        if (
          disposed ||
          !threadStates.isSubscribed(threadId) ||
          threadStates.get(threadId, "subscriptionGeneration") !== generation
        )
          return;
        useStore.getState().markThreadDetailSyncFailed(threadId);
        toastManager.add({
          id: `stream-overflow:retry-failed:${threadId}`,
          type: "error",
          title: t("common:unableToResumeThreadUpdates"),
          description: t("common:tryAgainWhenTheServerResponds"),
          data: { threadId },
        });
      }
    }),
  );

  const enqueueThreadSubscriptionReconcile = (threadIds: readonly ThreadId[]) => {
    const nextThreadIds = [...threadIds];
    return enqueueThreadSubscriptionOperation(() => reconcileThreadSubscriptions(nextThreadIds));
  };

  const refreshThreadSnapshot = (threadId: ThreadId): Promise<void> => {
    if (threadStates.get(threadId, "snapshotRequestInFlight")) {
      // The in-flight snapshot predates the trigger (e.g. an eviction), so re-arm instead of dropping it and leaving the thread blank.
      threadStates.set(threadId, "snapshotRefreshPending", true);
      return Promise.resolve();
    }
    threadStates.set(threadId, "snapshotRequestInFlight", true);
    return enqueueThreadSubscriptionOperation(async () => {
      if (disposed || !threadStates.isSubscribed(threadId)) {
        return;
      }
      await api.orchestration.unsubscribeThread({ threadId }).catch(() => undefined);
      if (disposed || !threadStates.isSubscribed(threadId)) {
        return;
      }
      clearThreadDetailResumeCursor(threadId);
      await api.orchestration.subscribeThread({ threadId }).catch(() => undefined);
    }).finally(() => {
      threadStates.clear(threadId, "snapshotRequestInFlight");
      if (!threadStates.take(threadId, "snapshotRefreshPending")) {
        return;
      }
      if (disposed || !threadStates.isSubscribed(threadId)) {
        return;
      }
      void refreshThreadSnapshot(threadId);
    });
  };

  const shouldApplyBootstrapShellSnapshot = (snapshot: OrchestrationShellSnapshot) => {
    if (disposed) {
      return false;
    }
    const currentState = useStore.getState();
    if (!currentState.threadsHydrated) {
      return true;
    }
    // Desktop can briefly hydrate from an empty startup stream before the
    // projection reader is fully ready. Let the later non-empty shell query win.
    return (
      (currentState.spaces.length === 0 && snapshot.spaces.length > 0) ||
      (currentState.projects.length === 0 && snapshot.projects.length > 0) ||
      ((currentState.threadIds?.length ?? 0) === 0 && snapshot.threads.length > 0)
    );
  };

  function collectSubscribedDraftsInShell(
    threads: ReadonlyArray<OrchestrationShellSnapshot["threads"][number]>,
  ): ThreadId[] {
    const draftsByThreadId = useComposerDraftStore.getState().draftThreadsByThreadId;
    return threads
      .map((thread) => thread.id)
      .filter((threadId) => threadStates.isSubscribed(threadId) && threadId in draftsByThreadId);
  }

  function reconcileMissingSubscribedThreadProjections(threadIds: readonly ThreadId[]) {
    for (const threadId of threadIds) {
      if (threadStates.get(threadId, "snapshotSequence") === undefined) {
        void reconcileThreadProjection(threadId).catch(() => undefined);
      }
    }
  }

  const applyAuthoritativeShellSnapshot = (snapshot: OrchestrationShellSnapshot) => {
    if (disposed) return false;
    backgroundShellUpdates.flush();
    const state = useStore.getState();
    const behindStore = snapshot.snapshotSequence < (state.shellSnapshotSequence ?? 0);
    if (
      snapshot.snapshotSequence < shellSnapshotSequence ||
      (behindStore && !state.awaitingNewServerSnapshot)
    ) {
      return false;
    }
    const reconcileIds = behindStore
      ? threadStates.subscribedThreadIds()
      : collectSubscribedDraftsInShell(snapshot.threads);
    awaitingShellFence = false;
    shellSnapshotSequence = snapshot.snapshotSequence;
    const previousThreadIds = state.threadIds ?? EMPTY_THREAD_IDS;
    syncServerShellSnapshot(snapshot);
    if (behindStore) {
      for (const threadId of reconcileIds) beginThreadSubscription(threadId);
    }
    reconcilePromotedDraftsFromShellThreads(snapshot.threads);
    flushShellBuffer(snapshot.snapshotSequence);
    forgetMissingThreadPanels(previousThreadIds);
    removeOrphanedTerminalsForCurrentState();
    reconcileMissingSubscribedThreadProjections(reconcileIds);
    return true;
  };

  const applyQueriedShellSnapshot = (snapshot: OrchestrationShellSnapshot) => {
    if (shouldApplyBootstrapShellSnapshot(snapshot)) {
      return applyAuthoritativeShellSnapshot(snapshot);
    }
    return (
      !disposed &&
      shellSnapshotSequence >= 0 &&
      snapshot.snapshotSequence >= shellSnapshotSequence &&
      snapshot.emptyThreadShellVerified === true &&
      snapshot.threads.length === 0
    );
  };

  // Each extra shell request ships the whole sidebar (about 1 MB per 600 threads) and queues behind the thread snapshot.
  const needsBootstrapShellSnapshot = (generation: number) =>
    shellSnapshotReceivedGeneration < generation;

  const loadBootstrapShellSnapshotIfMissing = async (generation: number) => {
    if (
      disposed ||
      generation !== shellSubscriptionGeneration ||
      !needsBootstrapShellSnapshot(generation)
    ) {
      return;
    }
    const snapshot = await api.orchestration.getShellSnapshot();
    if (
      disposed ||
      generation !== shellSubscriptionGeneration ||
      !needsBootstrapShellSnapshot(generation)
    ) {
      return;
    }
    if (applyAuthoritativeShellSnapshot(snapshot)) {
      shellSnapshotReceivedGeneration = generation;
    }
  };

  let shellSnapshotFallbackTimer: number | null = null;
  const scheduleShellSnapshotFallback = (generation: number) => {
    shellSnapshotFallbackTimer = window.setTimeout(() => {
      shellSnapshotFallbackTimer = null;
      void loadBootstrapShellSnapshotIfMissing(generation).catch(() => undefined);
    }, SHELL_SNAPSHOT_BOOTSTRAP_FALLBACK_DELAY_MS);
  };

  const unregisterShellSnapshotRefresh = registerShellSnapshotRefresh(async (minSequence) => {
    if (disposed) return false;
    backgroundShellUpdates.flush();
    if (shellSnapshotSequence >= minSequence) return true;
    const snapshot = await api.orchestration.getShellSnapshot();
    applyAuthoritativeShellSnapshot(snapshot);
    return !disposed && shellSnapshotSequence >= minSequence;
  });
  const unregisterEmptyRouteRestoreRefresh = registerEmptyRouteRestoreRefresh(() =>
    runEmptyRouteRestoreRefresh({
      getShellSnapshot: () => api.orchestration.getShellSnapshot(),
      getSnapshot: () => api.orchestration.getSnapshot(),
      repairState: () => api.orchestration.repairState(),
      applyShellSnapshot: applyQueriedShellSnapshot,
      hasThreads: () => (useStore.getState().threadIds?.length ?? 0) > 0,
    }),
  );

  let transportOpenCount = 0;
  let transportOpen = false;
  const unsubTransportOpenCount = addWsTransportStateListener(
    (state) => {
      if (state === "open" && !transportOpen) {
        transportOpenCount += 1;
        if (transportOpenCount > 1) {
          void refreshServerConfigAfterTransportOpen(queryClient).catch(() => undefined);
        }
      }
      transportOpen = state === "open";
    },
    { replayCurrent: true },
  );
  const currentTransportConnection = () =>
    transportOpen ? transportOpenCount : transportOpenCount + 1;
  let scopedSubscriptionConnection: number | null = null;
  let awaitingInitialWelcome = true;

  let scopedSubscriptionRefresh: Promise<void> | null = null;
  const ensureScopedSubscriptions = () => {
    if (scopedSubscriptionRefresh) {
      return scopedSubscriptionRefresh;
    }
    scopedSubscriptionConnection = currentTransportConnection();
    shellSubscriptionGeneration += 1;
    const generation = shellSubscriptionGeneration;
    if (shellSnapshotFallbackTimer !== null) {
      window.clearTimeout(shellSnapshotFallbackTimer);
      shellSnapshotFallbackTimer = null;
    }
    scheduleShellSnapshotFallback(generation);
    const refresh = settleAfter(
      async () => {
        backgroundShellUpdates.flush();
        // Keep the applied shellSnapshotSequence so a same-server `replay` applies without the 1.5s snapshot fallback.
        awaitingShellFence = true;
        pendingShellEvents = [];
        const subscribeShellPromise = api.orchestration
          .subscribeShell()
          .catch(() => loadBootstrapShellSnapshotIfMissing(generation));
        const reconcileThreadsPromise = enqueueThreadSubscriptionOperation(async () => {
          const previousThreadIds = threadStates.resetForReconnect();
          releaseOrphanedThreadDetail({
            releasedThreadIds: previousThreadIds,
            keptThreadIds: new Set(visibleThreadIdsRef.current),
          });
          await Promise.all(
            previousThreadIds.map((threadId) =>
              api.orchestration.unsubscribeThread({ threadId }).catch(() => undefined),
            ),
          );
          if (!disposed) await reconcileThreadSubscriptions(visibleThreadIdsRef.current);
        });
        await Promise.all([subscribeShellPromise, reconcileThreadsPromise]);
      },
      () => {
        if (scopedSubscriptionRefresh === refresh) {
          scopedSubscriptionRefresh = null;
        }
      },
    );
    scopedSubscriptionRefresh = refresh;
    return refresh;
  };

  // Null means the replay was skipped; callers driving the poll backoff must not count a skip as an empty poll.
  const replayThreadEvents = async (
    threadId: ThreadId,
    targetSequence?: number,
  ): Promise<number | null> => {
    const generation = threadStates.get(threadId, "subscriptionGeneration");
    if (
      disposed ||
      generation === undefined ||
      threadStates.get(threadId, "replayRequestInFlight")
    ) {
      return null;
    }
    const fromSequence = threadStates.get(threadId, "snapshotSequence");
    if (
      fromSequence === undefined ||
      (targetSequence !== undefined && fromSequence >= targetSequence)
    ) {
      return null;
    }
    const ownsReplay = () =>
      !disposed && threadStates.get(threadId, "subscriptionGeneration") === generation;
    threadStates.set(threadId, "replayRequestInFlight", true);
    return await api.orchestration
      .replayEvents(fromSequence, threadId)
      .then((replayedEvents) => {
        if (!ownsReplay()) return null;
        let appliedEventCount = 0;
        for (const event of replayedEvents
          .filter((candidate) => isThreadDetailEventForThread(candidate, threadId))
          .filter(
            (candidate) => targetSequence === undefined || candidate.sequence <= targetSequence,
          )
          .toSorted((left, right) => left.sequence - right.sequence)) {
          const latestThreadSequence = threadStates.get(threadId, "snapshotSequence");
          // A fault or eviction can invalidate the replay base without releasing the lease.
          if (latestThreadSequence === undefined || latestThreadSequence < fromSequence) {
            return null;
          }
          if (event.sequence <= latestThreadSequence) {
            continue;
          }
          if (!applyFencedThreadEvent(threadId, event, "replay")) {
            break;
          }
          appliedEventCount += 1;
        }
        if (appliedEventCount === 0) {
          // An empty replay raced by live events must not feed the no-op backoff.
          return threadStates.get(threadId, "snapshotSequence") === fromSequence ? 0 : null;
        }
        return appliedEventCount;
      })
      .finally(() => {
        if (ownsReplay()) threadStates.clear(threadId, "replayRequestInFlight");
      });
  };

  const reconcileThreadProjection = async (
    threadId: ThreadId,
    options?: { readonly queueIfInFlight?: boolean },
  ): Promise<void> => {
    const subscriptionGeneration = threadStates.get(threadId, "subscriptionGeneration");
    if (disposed || !threadStates.isSubscribed(threadId) || subscriptionGeneration === undefined) {
      return;
    }
    if (threadStates.get(threadId, "projectionReconcileInFlight") !== undefined) {
      if (options?.queueIfInFlight === true) {
        threadStates.set(threadId, "projectionReconcilePending", subscriptionGeneration);
      }
      return;
    }
    threadStates.set(threadId, "projectionReconcileInFlight", subscriptionGeneration);
    let projectionConfirmed = false;
    let projectionSatisfiesTerminalFence = false;
    let projectionAttemptFailed = false;
    try {
      const snapshot = await api.orchestration.getThreadDetailSnapshot({ threadId });
      if (
        disposed ||
        threadStates.get(threadId, "subscriptionGeneration") !== subscriptionGeneration ||
        !canApplyThreadSnapshot({ threadId, leasedThreadIds: threadStates.leasedThreadIds() })
      ) {
        return;
      }
      if (snapshot === null) {
        if (isDraftThreadAwaitingProjection(threadId)) {
          noteThreadReconcileResult(threadId, true);
        }
        return;
      }
      const currentSequence = threadStates.get(threadId, "snapshotSequence") ?? -1;
      // An older projection is authoritative only for its own fence; applying it after the cursor advanced would roll the thread back.
      if (snapshot.snapshotSequence < currentSequence) {
        return;
      }
      const currentThread = getThreadFromState(useStore.getState(), threadId);
      const projectionRepairsTerminalFence =
        threadStates.get(threadId, "terminalFence") !== undefined;
      const projectionSettlesCurrentTurn =
        currentThread?.latestTurn?.state === "running" &&
        snapshot.thread.latestTurn !== null &&
        snapshot.thread.latestTurn.turnId === currentThread.latestTurn.turnId &&
        snapshot.thread.latestTurn.state !== "running" &&
        snapshot.thread.latestTurn.completedAt !== null;
      const terminalFence = threadStates.get(threadId, "terminalFence");
      const fenceIsPending = terminalFence !== undefined;
      const fenceSequence = terminalFence?.sequence ?? -1;
      const fenceArmedAtMs = terminalFence?.armedAt ?? Date.now();
      projectionSatisfiesTerminalFence =
        fenceIsPending &&
        doesSnapshotSatisfyTerminalFence({
          snapshotSequence: snapshot.snapshotSequence,
          fenceSequence,
          sessionStatus: snapshot.thread.session?.status,
          latestTurn: snapshot.thread.latestTurn,
          messages: snapshot.thread.messages,
          armedAtMs: fenceArmedAtMs,
          nowMs: Date.now(),
        });
      threadStates.set(
        threadId,
        "snapshotSequence",
        Math.max(currentSequence, snapshot.snapshotSequence),
      );
      advanceThreadDetailResumeCursor(threadId, snapshot.snapshotSequence);
      // Resolve before applying: if this snapshot starts the next turn, the resync belongs to the turn that requested it.
      const catchupEntryBeforeApply = resolveThreadCatchupBackoff(threadId);
      domainQueue.flushQueuedDomainEventsBeforeSnapshot();
      // Apply even without cursor advance: the projection can repair a client that dropped a live event.
      const stateBeforeProjectionApply = useStore.getState();
      syncServerThreadDetailHotPath(
        snapshot.thread,
        snapshot.snapshotSequence,
        snapshot.historyRevisionSequence,
      );
      threadStates.clear(threadId, "resumeSeedSequence");
      reconcilePromotedDraftFromThreadDetail(snapshot.thread);
      flushThreadBuffer(threadId, snapshot.snapshotSequence);
      projectionConfirmed = true;
      catchupEntryBeforeApply.lastProjectionReconciledAt = Date.now();
      catchupEntryBeforeApply.liveDeferralAnchorAt = null;
      noteThreadReconcileResult(
        threadId,
        snapshot.snapshotSequence <= currentSequence &&
          useStore.getState() === stateBeforeProjectionApply,
      );
      if (projectionSettlesCurrentTurn || projectionRepairsTerminalFence) {
        domainQueue.scheduleThreadSettledInvalidations(threadId);
      }
    } catch (error) {
      projectionAttemptFailed = true;
      throw error;
    } finally {
      if (threadStates.get(threadId, "projectionReconcileInFlight") === subscriptionGeneration) {
        threadStates.clear(threadId, "projectionReconcileInFlight");
      }
      if (threadStates.get(threadId, "subscriptionGeneration") === subscriptionGeneration) {
        if (threadStates.get(threadId, "projectionReconcilePending") === subscriptionGeneration) {
          threadStates.clear(threadId, "projectionReconcilePending");
          void reconcileThreadProjection(threadId).catch(() => undefined);
        } else {
          if (projectionAttemptFailed) {
            // A failed reconcile is not evidence of a quiet stream; retry at base cadence but keep backoff when merely superseded.
            resolveThreadCatchupBackoff(threadId).reconcileNoopStreak = 0;
          }
          // Never retire the fence on a still-running snapshot or one taken at
          // the exact session-set sequence before buffered assistant finals land.
          if (projectionConfirmed && projectionSatisfiesTerminalFence) {
            clearThreadProjectionTerminalFence(threadId);
          }
          if (
            threadStates.get(threadId, "terminalFence") !== undefined ||
            shouldReconcileThreadProjection(threadId) ||
            isDraftThreadAwaitingProjection(threadId)
          ) {
            threadStates.set(
              threadId,
              "nextProjectionReconcileAt",
              Date.now() + nextThreadProjectionReconcileDelayMs(threadId),
            );
          } else {
            threadStates.clear(threadId, "nextProjectionReconcileAt");
          }
        }
      }
    }
  };

  // Subscribe as soon as navigation begins so snapshot IO overlaps React rendering instead of waiting for the post-commit effect.
  const unsubRouterBeforeLoad = router.subscribe("onBeforeLoad", ({ toLocation, pathChanged }) => {
    if (disposed || !pathChanged) {
      return;
    }
    const match = /^\/([^/]+)$/.exec(toLocation.pathname);
    if (!match) {
      return;
    }
    let candidateId: ThreadId;
    try {
      candidateId = ThreadId.makeUnsafe(decodeURIComponent(match[1]!));
    } catch {
      return;
    }
    const state = useStore.getState();
    if (!state.threadShellById?.[candidateId] || threadStates.isSubscribed(candidateId)) {
      return;
    }
    const nextIds = resolveThreadDetailSubscriptionLeaseIds({
      visibleThreadIds: [candidateId, ...currentVisibleThreadIdsRef.current],
      retainedThreadIds: getRetainedThreadDetailIdsSnapshot().filter(
        (id) => !isSidechatThread(state.sidebarThreadSummaryById[id] ?? {}),
      ),
      serverThreadIds: new Set(state.threadIds ?? EMPTY_THREAD_IDS),
    });
    void enqueueThreadSubscriptionReconcile(nextIds);
  });

  const unsubExecutionGeneration = onExecutionGenerationChanged(() => {
    backgroundShellUpdates.flush();
    shellSnapshotSequence = -1;
    awaitingShellFence = true;
    pendingShellEvents = [];
    domainQueue.flushQueuedDomainEventsBeforeSnapshot();
    for (const threadId of threadStates.subscribedThreadIds()) beginThreadSubscription(threadId);
    useStore.setState({ awaitingNewServerSnapshot: true });
  });
  const unsubShellEvent = api.orchestration.onShellEvent((item) => {
    if (item.kind === "replay") backgroundShellUpdates.flush();
    if (item.kind === "snapshot") {
      if (disposed) return;
      toastManager.close("stream-overflow:shell");
      shellSnapshotReceivedGeneration = shellSubscriptionGeneration;
      if (!applyAuthoritativeShellSnapshot(item.snapshot)) {
        // A lagging stream snapshot still ends bootstrap. Resume live events at the newer fence.
        awaitingShellFence = false;
        shellSnapshotSequence = Math.max(
          shellSnapshotSequence,
          useStore.getState().shellSnapshotSequence ?? 0,
        );
        flushShellBuffer(shellSnapshotSequence);
        return;
      }
      if (pathnameRef.current === "/") {
        const rawSearch = window.location.hash.includes("?")
          ? window.location.hash.slice(window.location.hash.indexOf("?"))
          : window.location.search;
        const splitViewState = useSplitViewStore.getState();
        const storeState = useStore.getState();
        const threadIds = storeState.threadIds ?? EMPTY_THREAD_IDS;
        const lastThreadRoute = readSidebarUiState().lastThreadRoute;
        if (
          !new URLSearchParams(rawSearch).has("space") &&
          splitViewState.hasHydrated &&
          threadIds.length > 0 &&
          lastThreadRoute
        ) {
          const workspacePaths = useWorkspacePathsStore.getState();
          const groupProjectIds = collectGroupProjectIds(storeState.projects, workspacePaths);
          const draftProjectIdByThreadId = new Map<string, ProjectId>();
          for (const [draftThreadId, draft] of Object.entries(
            useComposerDraftStore.getState().draftThreadsByThreadId,
          )) {
            if (draft.entryPoint === "chat" && draft.promotedTo === undefined) {
              draftProjectIdByThreadId.set(draftThreadId, draft.projectId);
            }
          }
          const availableSplitViewIds = new Set(
            Object.keys(splitViewState.splitViewsById).filter(
              (splitViewId) => splitViewState.splitViewsById[splitViewId],
            ),
          );
          const rememberedSplitView = lastThreadRoute.splitViewId
            ? splitViewState.splitViewsById[lastThreadRoute.splitViewId]
            : undefined;
          const restorableRoute = resolveChatIndexRestoreRoute({
            lastThreadRoute,
            availableSplitViewIds,
            threadIds,
            sidebarThreadSummaryById: storeState.sidebarThreadSummaryById,
            groupProjectIds,
            summariesByProjectId: useProjectAgentSummariesStore.getState().summariesByProjectId,
            draftProjectIdByThreadId,
            rememberedSplitViewThreadIds: rememberedSplitView
              ? resolveSplitViewThreadIds(rememberedSplitView)
              : undefined,
            landingSpace: null,
          });
          if (restorableRoute) {
            void navigate({
              to: "/$threadId",
              params: { threadId: ThreadId.makeUnsafe(restorableRoute.threadId) },
              replace: true,
              search: () => ({ splitViewId: restorableRoute.splitViewId }),
            });
          }
        }
      }
      return;
    }

    if (item.kind === "replay") {
      toastManager.close("stream-overflow:shell");
      if (shellSnapshotSequence < 0) {
        for (const event of item.events) {
          appendBounded(pendingShellEvents, event, PENDING_SHELL_EVENT_BUFFER_LIMIT);
        }
        return;
      }
      awaitingShellFence = false;
      shellSnapshotReceivedGeneration = shellSubscriptionGeneration;
      const replay: OrchestrationShellStreamEvent[] = [];
      for (const event of item.events) {
        if (event.sequence <= shellSnapshotSequence) {
          continue;
        }
        shellSnapshotSequence = event.sequence;
        replay.push(event);
      }
      applyShellEvents(replay);
      forgetRemovedThreadPanels(replay);
      if (item.highWaterSequence > shellSnapshotSequence) {
        shellSnapshotSequence = item.highWaterSequence;
      }
      flushShellBuffer(shellSnapshotSequence);
      removeOrphanedTerminalsForCurrentState();
      return;
    }

    if (awaitingShellFence || shellSnapshotSequence < 0) {
      appendBounded(pendingShellEvents, item, PENDING_SHELL_EVENT_BUFFER_LIMIT);
      return;
    }
    if (item.sequence <= shellSnapshotSequence) {
      return;
    }
    shellSnapshotSequence = item.sequence;
    toastManager.close("stream-overflow:shell");
    // A subscribed thread needs each session transition for its terminal fence. Draft promotion is also synchronous.
    if (
      item.kind === "thread-upserted" &&
      !threadStates.isSubscribed(item.thread.id) &&
      !isThreadDetailVisible(item.thread.id) &&
      !useComposerDraftStore.getState().draftThreadsByThreadId[item.thread.id] &&
      canBatchBackgroundShell(useStore.getState(), item.thread)
    ) {
      backgroundShellUpdates.push(item);
      return;
    }
    backgroundShellUpdates.flush();
    const previousSessionStatus =
      item.kind === "thread-upserted"
        ? (useStore.getState().threadSessionById?.[item.thread.id]?.status ?? null)
        : null;
    applyShellEvent(item);
    forgetRemovedThreadPanels([item]);
    if (item.kind === "thread-upserted") {
      reconcilePromotedDraftsFromShellThreads([item.thread]);
    }
    if (
      item.kind === "thread-removed" ||
      item.kind === "project-removed" ||
      (item.kind === "thread-upserted" && item.thread.archivedAt != null)
    ) {
      removeOrphanedTerminalsForCurrentState();
    }
    if (
      item.kind === "thread-upserted" &&
      threadStates.isSubscribed(item.thread.id) &&
      item.thread.session !== null &&
      isTerminalThreadSessionStatus(item.thread.session.status)
    ) {
      if (previousSessionStatus === null || !isTerminalThreadSessionStatus(previousSessionStatus)) {
        armThreadProjectionTerminalFence(item.thread.id, item.sequence);
      }
    } else if (
      item.kind === "thread-upserted" &&
      threadStates.isSubscribed(item.thread.id) &&
      item.thread.session !== null
    ) {
      // A new turn needs its own fence and hold clock; an unresolved fence from the previous turn must not carry over.
      clearThreadProjectionTerminalFence(item.thread.id);
    }
    if (
      item.kind === "thread-upserted" &&
      threadStates.isSubscribed(item.thread.id) &&
      threadStates.get(item.thread.id, "snapshotSequence") === undefined
    ) {
      // A draft's stream may wait on a snapshot started before the projection existed; read the projection directly, not restart the stream.
      void reconcileThreadProjection(item.thread.id).catch(() => undefined);
    }
    if (
      item.kind === "thread-upserted" &&
      threadStates.isSubscribed(item.thread.id) &&
      isPendingInteractionDetailMissing(item.thread.id)
    ) {
      // A shell summary can expose an approval before its detail event arrives (orchestrator-created threads); fetch detail at once.
      void reconcileThreadProjection(item.thread.id, { queueIfInFlight: true }).catch(
        () => undefined,
      );
    }
    if (item.kind === "thread-upserted" && threadStates.isSubscribed(item.thread.id)) {
      void replayThreadEvents(item.thread.id, item.sequence).catch(() => undefined);
    }
  });
  const applyThreadStreamEvent = (event: OrchestrationEvent) => {
    const threadId = ThreadId.makeUnsafe(String(event.aggregateId));
    const latestThreadSequence = threadStates.get(threadId, "snapshotSequence");
    if (latestThreadSequence === undefined) {
      const pendingThreadEvents =
        threadStates.get(threadId, "pendingEvents") ?? createPreSnapshotThreadEventBuffer();
      bufferPreSnapshotThreadEvent(pendingThreadEvents, event, PENDING_THREAD_EVENT_BUFFER_LIMIT);
      threadStates.set(threadId, "pendingEvents", pendingThreadEvents);
      if (
        event.type === "thread.session-set" &&
        isTerminalThreadSessionStatus(event.payload.session.status)
      ) {
        // Arm even while buffered: the immediate reconcile below may return a
        // premature session-set snapshot, and the fence must outlive it (#548).
        armThreadProjectionTerminalFence(threadId, event.sequence);
      } else if (event.type === "thread.session-set") {
        clearThreadProjectionTerminalFence(threadId);
      }
      if (threadStates.isSubscribed(threadId)) {
        void reconcileThreadProjection(threadId).catch(() => undefined);
      }
      return;
    }
    if (event.sequence <= latestThreadSequence) {
      return;
    }
    if (!applyFencedThreadEvent(threadId, event, "stream")) {
      return;
    }
    if (
      event.type === "thread.session-set" &&
      isTerminalThreadSessionStatus(event.payload.session.status)
    ) {
      // Arm after the generic post-event schedule so the fast first-reconcile delay is not overwritten.
      armThreadProjectionTerminalFence(threadId, event.sequence);
    } else {
      if (event.type === "thread.session-set") {
        clearThreadProjectionTerminalFence(threadId);
      }
      threadStates.set(
        threadId,
        "nextProjectionReconcileAt",
        Date.now() + THREAD_DETAIL_PROJECTION_RECONCILE_INTERVAL_MS,
      );
    }
  };
  const unsubThreadEvent = api.orchestration.onThreadEvent((item) => {
    if (item.kind === "snapshot") {
      const threadId = item.snapshot.thread.id;
      threadStates.clear(threadId, "snapshotRequestInFlight");
      if (!canApplyThreadSnapshot({ threadId, leasedThreadIds: threadStates.leasedThreadIds() })) {
        threadStates.clear(threadId, "snapshotSequence");
        threadStates.clear(threadId, "pendingEvents");
        clearThreadDetailResumeCursor(threadId);
        return;
      }
      // A slower stream snapshot can land after a projection read or live events moved the cursor; applying it would roll the thread back.
      if (
        !shouldApplyThreadStreamSnapshot({
          snapshotSequence: item.snapshot.snapshotSequence,
          appliedSequence: threadStates.get(threadId, "snapshotSequence"),
          resumeSeedSequence: threadStates.get(threadId, "resumeSeedSequence"),
        })
      ) {
        return;
      }
      domainQueue.flushQueuedDomainEventsBeforeSnapshot();
      syncServerThreadDetailHotPath(
        item.snapshot.thread,
        item.snapshot.snapshotSequence,
        item.snapshot.historyRevisionSequence,
      );
      // The projection can discard a tombstoned snapshot; committing the cursor first would vouch for detail that was never stored.
      if (useStore.getState().threadDetailSyncById?.[threadId] !== "synced") {
        threadStates.clear(threadId, "snapshotSequence");
        threadStates.clear(threadId, "pendingEvents");
        clearThreadDetailResumeCursor(threadId);
        return;
      }
      threadStates.set(threadId, "snapshotSequence", item.snapshot.snapshotSequence);
      threadStates.clear(threadId, "resumeSeedSequence");
      toastManager.close(threadOverflowToastId(threadId));
      threadStates.clear(threadId, "snapshotNotFoundRetryAttempted");
      // Snapshots replace cached detail wholesale, so overwrite the cursor
      // even when it is lower than the previous one (server-side reset).
      setThreadDetailResumeCursor(threadId, item.snapshot.snapshotSequence);
      threadStates.set(
        threadId,
        "nextProjectionReconcileAt",
        Date.now() + THREAD_DETAIL_PROJECTION_RECONCILE_INTERVAL_MS,
      );
      reconcilePromotedDraftFromThreadDetail(item.snapshot.thread);
      flushThreadBuffer(threadId, item.snapshot.snapshotSequence);
      return;
    }

    if (item.kind === "preview") {
      return;
    }
    if (item.kind === "replay") {
      domainQueue.runInReplayBatch(() => {
        for (const event of item.events) {
          applyThreadStreamEvent(event);
        }
      });
      return;
    }
    applyThreadStreamEvent(item.event);
  });
  const unsubShellStreamFailure = onShellStreamFailure(() => {
    if (disposed) return;
    const toastId = "stream-overflow:shell";
    toastManager.add({
      id: toastId,
      type: "error",
      title: t("common:workspaceUpdatesPaused"),
      description: t("common:theUpdateStreamCouldNotKeepUpAfterRepeated"),
      timeout: 0,
      actionProps: {
        children: "Retry updates",
        onClick: () => {
          toastManager.close(toastId);
          if (disposed) return;
          backgroundShellUpdates.flush();
          shellSnapshotSequence = -1;
          pendingShellEvents = [];
          const generation = shellSubscriptionGeneration;
          void api.orchestration.subscribeShell().catch(() => {
            if (disposed || shellSubscriptionGeneration !== generation) return;
            toastManager.add({
              id: "stream-overflow:shell:retry-failed",
              type: "error",
              title: t("common:unableToResumeWorkspaceUpdates"),
              description: t("common:tryAgainWhenTheServerResponds"),
            });
          });
        },
      },
    });
  });
  const unsubThreadStreamFailure = onThreadStreamFailure((failure) => {
    const threadId = ThreadId.makeUnsafe(failure.threadId);
    if (disposed || !threadStates.isSubscribed(threadId)) {
      return;
    }
    // Overflow retries preserve the last applied cursor, including exhaustion.
    // Other terminal faults still request a fresh snapshot on resubscribe.
    if (failure.code !== ORCHESTRATION_STREAM_OVERFLOW_CODE) {
      clearThreadDetailResumeCursor(threadId);
      threadStates.clear(threadId, "snapshotSequence");
    }
    threadStates.clear(threadId, "snapshotRequestInFlight");
    threadStates.clear(threadId, "snapshotRefreshPending");
    useStore.getState().markThreadDetailSyncFailed(threadId);
    if (failure.code === ORCHESTRATION_STREAM_OVERFLOW_CODE) {
      const toastId = threadOverflowToastId(threadId);
      const threadTitle = getThreadFromState(useStore.getState(), threadId)?.title;
      const threadLabel = threadTitle
        ? t("common:symbol4", { value0: threadTitle })
        : t("common:thisThread");
      toastManager.add({
        id: toastId,
        type: "error",
        title: t("common:threadUpdatesPaused"),
        description: t("common:theUpdateStreamForCouldNotKeepUpAfter", { value0: threadLabel }),
        timeout: 0,
        data: { threadId },
        actionProps: {
          children: "Retry updates",
          onClick: () => {
            toastManager.close(toastId);
            if (disposed || !threadStates.isSubscribed(threadId)) return;
            void retryThreadDetailSync(threadId).catch(() => undefined);
          },
        },
      });
    }

    if (
      failure.code === "THREAD_SNAPSHOT_NOT_FOUND" &&
      !threadStates.get(threadId, "snapshotNotFoundRetryAttempted") &&
      getThreadFromState(useStore.getState(), threadId)
    ) {
      threadStates.set(threadId, "snapshotNotFoundRetryAttempted", true);
      useStore.getState().clearThreadDetailSyncFailure(threadId);
      void refreshThreadSnapshot(threadId);
    }
  });
  // Restart an evicted thread's stream only if it is opened or retained again while still leased; a background one is about to lose its lease.
  const refreshEvictedLeasesStillInUse = () => {
    for (const threadId of threadStates.subscribedThreadIds()) {
      if (
        threadStates.get(threadId, "evictedLease") &&
        (isThreadDetailVisible(threadId) || isThreadDetailRetained(threadId))
      ) {
        threadStates.clear(threadId, "evictedLease");
        void refreshThreadSnapshot(threadId);
      }
    }
  };
  const unsubThreadDetailEviction = subscribeThreadDetailEvictions((threadId) => {
    if (disposed || !threadStates.isSubscribed(threadId)) {
      return;
    }
    threadStates.clear(threadId, "snapshotSequence");
    threadStates.set(threadId, "pendingEvents", createPreSnapshotThreadEventBuffer());
    threadStates.set(threadId, "evictedLease", true);
    refreshEvictedLeasesStillInUse();
  });
  const unsubRetainedThreadDetailIds = subscribeRetainedThreadDetailIds(() => {
    if (!disposed) refreshEvictedLeasesStillInUse();
  });
  const pendingHibernatedTerminalAckBytes = new Map<
    string,
    { threadId: string; terminalId: string; bytes: number }
  >();
  let hibernatedTerminalAckTimer: number | null = null;
  const flushHibernatedTerminalAcks = () => {
    if (hibernatedTerminalAckTimer !== null) {
      window.clearTimeout(hibernatedTerminalAckTimer);
      hibernatedTerminalAckTimer = null;
    }
    if (pendingHibernatedTerminalAckBytes.size === 0) return;
    const entries = [...pendingHibernatedTerminalAckBytes.values()];
    pendingHibernatedTerminalAckBytes.clear();
    const ackOutput = api.terminal.ackOutput;
    if (typeof ackOutput !== "function") return;
    for (const entry of entries) {
      void ackOutput(entry).catch(() => undefined);
    }
  };
  const unsubTerminalEvent = api.terminal.onEvent((event) => {
    if (
      event.type === "output" &&
      !terminalEventDispatcher.hasListeners(event.threadId, event.terminalId)
    ) {
      // Keep backend PTY flow control moving when a background thread's xterm
      // runtime is hibernated/disposed so background commands never stall.
      const bytes = event.byteLength ?? event.data.length;
      if (bytes > 0) {
        const key = `${event.threadId}::${event.terminalId}`;
        const existing = pendingHibernatedTerminalAckBytes.get(key);
        if (existing) {
          existing.bytes += bytes;
        } else {
          pendingHibernatedTerminalAckBytes.set(key, {
            threadId: event.threadId,
            terminalId: event.terminalId,
            bytes,
          });
        }
        if ((existing?.bytes ?? bytes) >= 32_768) {
          flushHibernatedTerminalAcks();
        } else if (hibernatedTerminalAckTimer === null) {
          hibernatedTerminalAckTimer = window.setTimeout(flushHibernatedTerminalAcks, 200);
        }
      }
      return;
    }
    const terminalThreadId = ThreadId.makeUnsafe(event.threadId);
    if (event.type === "activity") {
      const terminalStore = useTerminalStateStore.getState();
      const currentCliKind =
        selectThreadTerminalState(terminalStore.terminalStateByThreadId, terminalThreadId)
          .terminalCliKindsById[event.terminalId] ?? null;
      if (event.cliKind || currentCliKind !== null) {
        terminalStore.setTerminalMetadata(terminalThreadId, event.terminalId, {
          cliKind: event.cliKind,
          label: event.cliKind
            ? defaultTerminalTitleForCliKind(event.cliKind)
            : t("workspace:viewportPane_terminal"),
        });
      }
    }
    const activity = terminalActivityFromEvent(event);
    if (activity === null) {
      return;
    }
    useTerminalStateStore.getState().setTerminalActivity(terminalThreadId, event.terminalId, {
      hasRunningSubprocess: activity.hasRunningSubprocess,
      agentState: activity.agentState,
    });
  });
  const invalidateLocalServers = () => {
    void queryClient.invalidateQueries({ queryKey: serverQueryKeys.localServers() });
  };
  const unsubDevServerEvent = api.projects.onDevServerEvent((event) => {
    const store = useProjectRunStore.getState();
    if (event.type === "snapshot") {
      store.replaceAll(event.servers);
    } else if (event.type === "upserted") {
      store.upsertRun(event.server);
    } else {
      store.removeRun(event.projectId);
    }
    invalidateLocalServers();
  });
  const seedDevServers = () => {
    // The initial snapshot may arrive before this listener registers, so seed from the authoritative registry.
    void api.projects
      .listDevServers()
      .then(({ servers }) => {
        if (disposed) {
          return;
        }
        useProjectRunStore.getState().replaceAll(servers);
        invalidateLocalServers();
      })
      .catch(() => undefined);
  };
  const unsubWelcome = onServerWelcome((payload) => {
    void (async () => {
      setServerWorkspacePaths({
        homeDir: payload.homeDir,
        chatWorkspaceRoot: payload.chatWorkspaceRoot,
        studioWorkspaceRoot: payload.studioWorkspaceRoot,
        groupsWorkspaceRoot: payload.groupsWorkspaceRoot,
      });
      // The first welcome on the connection the mount-time bootstrap subscribed carries nothing new; resubscribing would load the open chat twice.
      const coveredByBootstrap =
        awaitingInitialWelcome && scopedSubscriptionConnection === currentTransportConnection();
      awaitingInitialWelcome = false;
      if (coveredByBootstrap) {
        await scopedSubscriptionRefresh;
      } else {
        await ensureScopedSubscriptions();
      }
      if (disposed) {
        return;
      }

      if (!payload.bootstrapProjectId || !payload.bootstrapThreadId) {
        return;
      }
      setProjectExpanded(payload.bootstrapProjectId, true);

      if (pathnameRef.current !== "/") {
        return;
      }
      if (handledBootstrapThreadIdRef.current === payload.bootstrapThreadId) {
        return;
      }
      await navigate({
        to: "/$threadId",
        params: { threadId: payload.bootstrapThreadId },
        replace: true,
      });
      handledBootstrapThreadIdRef.current = payload.bootstrapThreadId;
    })().catch(() => undefined);
  });
  // onServerConfigUpdated replays the cached value synchronously on subscribe; skip that replay so effect re-runs do not toast twice.
  const unsubWorkspaceKeybindings = subscribeWorkspaceKeybindings(
    queryClient,
    serverQueryKeys.config(),
  );
  let subscribed = false;
  const unsubServerConfigUpdated = onServerConfigUpdated((payload) => {
    const streamSnapshot = readLatestServerConfigSnapshot();
    if (streamSnapshot !== null) {
      queryClient.setQueryData<ServerConfig>(serverQueryKeys.config(), (current) => {
        const hydrated = withWorkspaceKeybindings(streamSnapshot);
        return current ? { ...hydrated, providers: current.providers } : hydrated;
      });
    } else {
      void queryClient.invalidateQueries({ queryKey: serverQueryKeys.config() });
    }
    if (!subscribed) return;
    const issue = payload.issues.find((entry) => entry.kind.startsWith("keybindings."));
    if (!issue) {
      return;
    }

    toastManager.add({
      type: "warning",
      title: t("common:common_invalidKeybindingsConfig"),
      description: issue.message,
      actionProps: {
        children: "Open keybindings.json",
        onClick: () => {
          void queryClient
            .ensureQueryData(serverConfigQueryOptions())
            .then((config) => {
              const editor = resolveAndPersistPreferredEditor(config.availableEditors);
              if (!editor) {
                throw new Error("No available editors found.");
              }
              return api.shell.openInEditor(config.keybindingsConfigPath, editor);
            })
            .catch((error) => {
              toastManager.add({
                type: "error",
                title: t("common:advanced_unableToOpenKeybindings"),
                description:
                  error instanceof Error
                    ? error.message
                    : t("common:common_unknownErrorOpeningFile"),
              });
            });
        },
      },
    });
  });
  const unsubProviderStatusesUpdated = onServerProviderStatusesUpdated((payload) => {
    const nextProviderDiscoveryFingerprint = providerModelDiscoveryInvalidationFingerprint(
      payload.providers,
    );
    const currentConfig = queryClient.getQueryData<ServerConfig>(serverQueryKeys.config());
    const previousProviderDiscoveryFingerprint =
      providerDiscoveryInvalidationFingerprint ??
      (currentConfig
        ? providerModelDiscoveryInvalidationFingerprint(currentConfig.providers)
        : null);
    const shouldInvalidateProviderDiscovery =
      previousProviderDiscoveryFingerprint !== null &&
      previousProviderDiscoveryFingerprint !== nextProviderDiscoveryFingerprint;
    providerDiscoveryInvalidationFingerprint = nextProviderDiscoveryFingerprint;

    void reconcileServerProviderStatuses(queryClient, payload.providers).catch(() => undefined);
    if (shouldInvalidateProviderDiscovery) {
      void queryClient.invalidateQueries({
        queryKey: ["provider-discovery", "models", "opencode"],
      });
      void queryClient.invalidateQueries({
        queryKey: ["provider-discovery", "models", "cursor"],
      });
      void queryClient.invalidateQueries({
        queryKey: ["provider-discovery", "models", "claudeAgent"],
      });
      void queryClient.invalidateQueries({
        queryKey: providerDiscoveryQueryKeys.agentsForProvider("opencode"),
      });
    }
  });
  const unsubControllerState = onControllerStateChange((state) => {
    if (state === "open") void invalidateAccountStatus(queryClient).catch(() => undefined);
  });
  const unsubServerSettingsUpdated = onServerSettingsUpdated((payload) => {
    const previousSettings = queryClient.getQueryData<ServerSettingsView>(
      serverQueryKeys.settings(),
    );
    queryClient.setQueryData(serverQueryKeys.settings(), payload.settings);
    if (didProviderEnablementChange(previousSettings, payload.settings)) {
      void queryClient.invalidateQueries({ queryKey: providerDiscoveryQueryKeys.all });
      void invalidateProviderUsageQueries(queryClient);
    } else if (didProviderCommandDiscoverySettingsChange(previousSettings, payload.settings)) {
      void queryClient.invalidateQueries({ queryKey: providerDiscoveryQueryKeys.all });
    }
    // A composer pick only moves new-chat defaults, which the push already carries whole; hydration already cached the snapshot.
    if (
      previousSettings !== undefined &&
      settingsChangedBeyondNewThreadDefaults(previousSettings, payload.settings)
    ) {
      void queryClient.invalidateQueries({
        queryKey: serverSettingsQueryOptions().queryKey,
      });
    }
  });
  subscribed = true;
  void ensureScopedSubscriptions().finally(() => {
    if (!disposed) {
      seedDevServers();
    }
  });
  const unsubscribeVisibleThreads = subscribeVisibleThreadDetailIds(() => {
    if (disposed) return;
    backgroundShellUpdates.flush();
    domainQueue.flushPendingBackgroundDomainEvents(true);
    refreshEvictedLeasesStillInUse();
  });
  let hiddenCatchupTickCount = 0;
  let threadDetailCatchupTimer: number | null = null;
  let threadDetailCatchupSleepingIdle = false;

  const hasActiveThreadDetailCatchupWork = (): boolean => {
    for (const threadId of threadStates.subscribedThreadIds()) {
      if (
        shouldPollThreadDetailCatchup(threadId) ||
        threadStates.get(threadId, "terminalFence") !== undefined ||
        shouldReconcileThreadProjection(threadId) ||
        isDraftThreadAwaitingProjection(threadId)
      ) {
        return true;
      }
    }
    return false;
  };

  const scheduleThreadDetailCatchupTick = (forceActive = false) => {
    if (disposed) return;
    const hasWork = forceActive || hasActiveThreadDetailCatchupWork();
    if (threadDetailCatchupTimer !== null) {
      if (threadDetailCatchupSleepingIdle === !hasWork) return;
      window.clearInterval(threadDetailCatchupTimer);
    }
    threadDetailCatchupSleepingIdle = !hasWork;
    const delayMs = hasWork
      ? THREAD_DETAIL_CATCHUP_INTERVAL_MS
      : THREAD_DETAIL_CATCHUP_IDLE_INTERVAL_MS;
    threadDetailCatchupTimer = window.setInterval(() => {
      if (disposed) return;
      runThreadDetailCatchupTick();
      scheduleThreadDetailCatchupTick();
    }, delayMs);
  };

  const wakeThreadDetailCatchupIfIdle = () => {
    if (disposed || !threadDetailCatchupSleepingIdle) return;
    if (hasActiveThreadDetailCatchupWork()) {
      scheduleThreadDetailCatchupTick(true);
    }
  };

  const unsubscribeCatchupStoreWake = useStore.subscribe(wakeThreadDetailCatchupIfIdle);
  const unsubscribeDispatchWake = subscribePendingTurnDispatch(wakeThreadDetailCatchupIfIdle);

  const handleDocumentVisibilityChange = () => {
    if (disposed || document.visibilityState !== "visible") return;
    hiddenCatchupTickCount = 0;
    backgroundShellUpdates.flush();
    domainQueue.flushPendingBackgroundDomainEvents(true);
    wakeThreadDetailCatchupIfIdle();
  };
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleDocumentVisibilityChange);
  }
  const runThreadDetailCatchupTick = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      hiddenCatchupTickCount += 1;
      let hasUrgentPendingDispatch = false;
      for (const threadId of threadStates.subscribedThreadIds()) {
        if (hasPendingTurnDispatch(threadId)) {
          hasUrgentPendingDispatch = true;
          break;
        }
      }
      // Throttle non-urgent catch-up ticks while hidden: agent work runs server-side and Remote/iOS clients connect directly.
      if (!hasUrgentPendingDispatch && hiddenCatchupTickCount % 5 !== 0) {
        return;
      }
    } else {
      hiddenCatchupTickCount = 0;
    }
    const now = Date.now();
    let availableProjectionReconcileSlots = Math.max(
      0,
      THREAD_DETAIL_PROJECTION_RECONCILE_MAX_CONCURRENCY -
        threadStates.countProjectionReconcilesInFlight(),
    );
    for (const threadId of threadStates.subscribedThreadIds()) {
      const draftThreadAwaitingProjection = isDraftThreadAwaitingProjection(threadId);
      if (shouldPollThreadDetailCatchup(threadId)) {
        if (threadStates.get(threadId, "snapshotSequence") === undefined) {
          void reconcileThreadProjection(threadId).catch(() => undefined);
        } else if (
          // A pending dispatch is the lost-event failure this poll repairs, so it always polls at base cadence.
          hasPendingTurnDispatch(threadId) ||
          (now >= resolveThreadCatchupBackoff(threadId).nextReplayAt &&
            !isLiveThreadStreamDelivering(
              threadStates.get(threadId, "lastLiveEventAt") ?? null,
              now,
              THREAD_DETAIL_CATCHUP_INTERVAL_MS,
            ))
        ) {
          // A late replay result must not recreate backoff state for a thread whose lease was dropped or re-leased.
          const replaySubscriptionGeneration = threadStates.get(threadId, "subscriptionGeneration");
          void replayThreadEvents(threadId)
            .then((appliedEventCount) => {
              if (
                appliedEventCount !== null &&
                threadStates.get(threadId, "subscriptionGeneration") ===
                  replaySubscriptionGeneration
              ) {
                noteThreadReplayResult(threadId, appliedEventCount);
              }
            })
            .catch(() => undefined);
        }
      }
      if (
        threadStates.get(threadId, "terminalFence") === undefined &&
        !shouldReconcileThreadProjection(threadId) &&
        !draftThreadAwaitingProjection
      ) {
        threadStates.clear(threadId, "nextProjectionReconcileAt");
        continue;
      }
      const nextProjectionReconcileAt =
        threadStates.get(threadId, "nextProjectionReconcileAt") ?? now;
      const catchupBackoff = resolveThreadCatchupBackoff(threadId);
      if (
        now >= nextProjectionReconcileAt &&
        threadStates.get(threadId, "projectionReconcileInFlight") === undefined &&
        !hasThreadProjectionRepairPending(threadId) &&
        catchupBackoff.lastProjectionReconciledAt !== null &&
        now <
          catchupBackoff.lastProjectionReconciledAt +
            THREAD_DETAIL_PROJECTION_RECONCILE_MAX_INTERVAL_MS &&
        catchupBackoff.reconcileNoopStreak < THREAD_DETAIL_PROJECTION_RECONCILE_MAX_NOOP_STREAK &&
        isThreadDetailVerifiedInSync(catchupBackoff)
      ) {
        noteThreadReconcileResult(threadId, true);
        threadStates.set(
          threadId,
          "nextProjectionReconcileAt",
          Math.min(
            now + nextThreadProjectionReconcileDelayMs(threadId),
            catchupBackoff.lastProjectionReconciledAt +
              THREAD_DETAIL_PROJECTION_RECONCILE_MAX_INTERVAL_MS,
          ),
        );
        continue;
      }
      if (
        now >= nextProjectionReconcileAt &&
        threadStates.get(threadId, "projectionReconcileInFlight") === undefined &&
        shouldDeferProjectionReconcileForActiveLiveStream({
          hasSnapshot: threadStates.get(threadId, "snapshotSequence") !== undefined,
          hasRepairPending: hasThreadProjectionRepairPending(threadId),
          draftAwaitingProjection: draftThreadAwaitingProjection,
          lastLiveEventAt: threadStates.get(threadId, "lastLiveEventAt") ?? null,
          nowMs: now,
          liveWindowMs: THREAD_DETAIL_CATCHUP_INTERVAL_MS,
          lastProjectionReconciledAt: catchupBackoff.lastProjectionReconciledAt,
          deferralAnchorAt: catchupBackoff.liveDeferralAnchorAt,
          maxIntervalMs: THREAD_DETAIL_PROJECTION_RECONCILE_MAX_INTERVAL_MS,
        })
      ) {
        catchupBackoff.liveDeferralAnchorAt ??= now;
        const deadlineAnchorAt =
          catchupBackoff.lastProjectionReconciledAt ?? catchupBackoff.liveDeferralAnchorAt;
        threadStates.set(
          threadId,
          "nextProjectionReconcileAt",
          Math.min(
            now + nextThreadProjectionReconcileDelayMs(threadId),
            deadlineAnchorAt + THREAD_DETAIL_PROJECTION_RECONCILE_MAX_INTERVAL_MS,
          ),
        );
        continue;
      }
      if (
        availableProjectionReconcileSlots > 0 &&
        threadStates.get(threadId, "projectionReconcileInFlight") === undefined &&
        now >= nextProjectionReconcileAt
      ) {
        availableProjectionReconcileSlots -= 1;
        void reconcileThreadProjection(threadId).catch(() => undefined);
      }
    }
  };
  scheduleThreadDetailCatchupTick();

  const dispose = () => {
    backgroundShellUpdates.flush();
    domainQueue.flushOnDispose();
    disposed = true;
    domainQueue.dispose();
    flushHibernatedTerminalAcks();
    unsubscribeVisibleThreads();
    unsubscribeCatchupStoreWake();
    unsubscribeDispatchWake();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", handleDocumentVisibilityChange);
    }
    if (shellSnapshotFallbackTimer !== null) {
      window.clearTimeout(shellSnapshotFallbackTimer);
      shellSnapshotFallbackTimer = null;
    }
    if (threadDetailCatchupTimer !== null) {
      window.clearInterval(threadDetailCatchupTimer);
      threadDetailCatchupTimer = null;
    }
    threadStates.resetForDispose();
    unregisterEmptyRouteRestoreRefresh();
    unregisterShellSnapshotRefresh();
    unregisterThreadDetailSyncRetry();
    void api.orchestration.unsubscribeShell().catch(() => undefined);
    releaseOrphanedThreadDetail({
      releasedThreadIds: threadStates.subscribedThreadIds(),
      keptThreadIds: new Set(visibleThreadIdsRef.current),
    });
    void Promise.all(
      threadStates
        .subscribedThreadIds()
        .map((threadId) =>
          api.orchestration.unsubscribeThread({ threadId }).catch(() => undefined),
        ),
    );
    unsubShellEvent();
    unsubThreadEvent();
    unsubRouterBeforeLoad();
    unsubThreadStreamFailure();
    unsubExecutionGeneration();
    unsubShellStreamFailure();
    unsubThreadDetailEviction();
    unsubRetainedThreadDetailIds();
    unsubTerminalEvent();
    unsubDevServerEvent();
    unsubWelcome();
    unsubServerConfigUpdated();
    unsubWorkspaceKeybindings?.();
    unsubProviderStatusesUpdated();
    unsubControllerState();
    unsubTransportOpenCount();
    unsubServerSettingsUpdated();
  };

  return {
    reconcileThreadSubscriptions: enqueueThreadSubscriptionReconcile,
    dispose,
  };
}
