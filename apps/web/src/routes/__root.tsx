import { ThreadId, type WsCompatibilityError } from "@qooqi/contracts";
import { isSidechatThread } from "@qooqi/shared/sidechatThread";
import { QueryClient, useQueryClient } from "@tanstack/react-query";
import {
  Outlet,
  createRootRouteWithContext,
  useNavigate,
  useParams,
  useRouter,
  useSearch,
} from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { BrowserVaultDialog } from "~/components/BrowserVault";
import { useTranslation } from "~/i18n";
import { INFINITY_ON, MATES_ON } from "../betaFeatures";
import { APP_DISPLAY_NAME } from "../branding";
import { AppSnapCoordinator } from "../components/AppSnapCoordinator";
import { ComposerImageBlobCoordinator } from "../components/ComposerImageBlobCoordinator";
import { DesktopWindowControls } from "../components/DesktopWindowControls";
import { EditorDirtyRouteGuard } from "../components/EditorDirtyRouteGuard";
import { NewThreadDefaultsSyncCoordinator } from "../components/NewThreadDefaultsSyncCoordinator";
import { ProductAnalyticsAnnouncement } from "../components/ProductAnalyticsAnnouncement";
import { QueuedComposerDrainCoordinator } from "../components/QueuedComposerDrainCoordinator";
import { RunningChatsQuitCoordinator } from "../components/RunningChatsQuitCoordinator";
import { SafariAccessOnboarding } from "../components/SafariAccessOnboarding";
import { readSidebarUiState } from "../components/Sidebar.uiState";
import { AnchoredToastProvider, ToastProvider } from "../components/ui/toast";
import { GlobalAccountDialogs } from "../components/account/GlobalAccountDialogs";
import { CanvasEventBridge } from "../components/canvas/useCanvasLibrary";
import { HostDiscoverabilityPrompt } from "../components/hosts/HostDiscoverabilityPrompt";
import { InfinityAnnouncement } from "../components/infinity/InfinityAnnouncement";
import { InfinityChildPlacement } from "../components/infinity/InfinityChildPlacement";
import { MatesDesktopBridge } from "../components/mates/MatesDesktopBridge";
import { AgentCursorDesktopSync } from "../components/settings/agentCursorDesktopSync";
import { useAppDensity } from "../hooks/useAppDensity";
import { useAppTypography } from "../hooks/useAppTypography";
import { useChatWidth } from "../hooks/useChatWidth";
import { useCommittedPathname } from "../hooks/useCommittedPathname";
import { useComputerEventBridge } from "../hooks/useComputerEventBridge";
import { useDesktopAppIcon } from "../hooks/useDesktopAppIcon";
import { useSyncDesktopTopBarTrafficLightGutterZoom } from "../hooks/useDesktopTopBarGutter";
import { useDeviceEventBridge } from "../hooks/useDeviceEventBridge";
import { useDiffRouteSearch } from "../hooks/useDiffRouteSearch";
import { useNativeFontSmoothing } from "../hooks/useNativeFontSmoothing";
import { usePreloadRouteChunks } from "../hooks/usePreloadRouteChunks";
import { useTheme } from "../hooks/useTheme";
import { infinityLeasedThreadIds, infinityVisibleDockStates } from "../infinity.logic";
import { useInfinityStore } from "../infinityStore";
import { shouldRepairDesktopProjectSnapshot } from "../lib/desktopProjectRecovery";
import { readWorkspaceFrame } from "../lib/hosts/workspaceFrame";
import { productAnalyticsBridge } from "../lib/productAnalytics";
import { isMatesPagePath, matesPageThreadIds } from "../mates/matesState.logic";
import { useMatesStore } from "../mates/matesStore";
import { MiniChatHost } from "../miniChat/MiniChatHost";
import { isMiniChatAvailable } from "../miniChat/miniChatWindow";
import { readNativeApi } from "../nativeApi";
import { NotchIslandPublisher } from "../notchIsland/NotchIslandPublisher";
import { TaskCompletionNotifications } from "../notifications/taskCompletion";
import { RemoteAnnouncementDialog } from "../remoteAnnouncements/RemoteAnnouncementDialog";
import { useRightDockStore } from "../rightDockStore";
import {
  GITHUB_INBOX_DOCK_HOST_ID,
  canvasDockHostId,
  resolveVisibleDockSidechatThreadIds,
} from "../rightDockStore.logic";
import { resolveSplitViewThreadIds, selectSplitView, useSplitViewStore } from "../splitViewStore";
import { useStore } from "../store";
import { arraysShallowEqual } from "../storeNormalization";
import { EMPTY_THREAD_IDS } from "../storeState";
import { useTerminalStateStore } from "../terminalStateStore";
import {
  resolveThreadDetailSubscriptionLeaseIds,
  retainThreadDetailSubscription,
  setVisibleThreadDetailIds,
  useRetainedThreadDetailIds,
} from "../threadDetailSubscriptionRetention";
import { useWorkspacePathsStore } from "../workspacePathsStore";
import {
  addWsCompatibilityIssueListener,
  readLatestWsCompatibilityIssue,
} from "../wsTransportEvents";
import { createDesktopProjectRecoveryAttemptGate } from "./-desktopProjectRecoveryAttempt";
import { selectNeedsDesktopProjectRecovery } from "./-rootEventPredicates";
import { attachRootEventSession } from "./-rootEventStreamSession";
import {
  GitProgressToastPreviewDev,
  GlobalFeatureTourDialog,
  GlobalFeedbackDialog,
  GlobalOnboardingDialog,
  GlobalProjectImportDialog,
  GlobalShortcutsDialog,
  GlobalWhatsNewSurface,
  MatesPageToastThreads,
  ProviderModelDiscoveryWarmer,
  ProviderStatusRefreshCoordinator,
  RootRouteErrorView,
  TransportCompatibilityView,
} from "./-rootGlobalSurfaces";

export const Route = createRootRouteWithContext<{
  queryClient: QueryClient;
}>()({
  component: RootRouteView,
  errorComponent: RootRouteErrorView,
  head: () => ({
    meta: [{ name: "title", content: APP_DISPLAY_NAME }],
  }),
});

function RootRouteView() {
  const { t } = useTranslation();

  useAppTypography();
  useAppDensity();
  useChatWidth();
  useDesktopAppIcon();
  usePreloadRouteChunks();
  useNativeFontSmoothing();
  useSyncDesktopTopBarTrafficLightGutterZoom();
  useTheme();
  useEffect(() => {
    if (readWorkspaceFrame()) return;
    const bridge = productAnalyticsBridge();
    if (!bridge) return;
    let disposed = false;
    const reportOpening = async () => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      const sharing = await bridge.getState();
      if (!disposed && sharing.enabled && document.hasFocus()) {
        await readNativeApi()?.account.recordOpening();
      }
    };
    const onFocus = () => void reportOpening().catch(() => undefined);
    window.addEventListener("focus", onFocus);
    onFocus();
    return () => {
      disposed = true;
      window.removeEventListener("focus", onFocus);
    };
  }, []);
  const [compatibilityIssue, setCompatibilityIssue] = useState<WsCompatibilityError | null>(() =>
    readLatestWsCompatibilityIssue(),
  );
  useEffect(
    () =>
      addWsCompatibilityIssueListener(setCompatibilityIssue, {
        replayCurrent: true,
      }),
    [],
  );

  // Must render LAST: Electron builds the drag region in DOM order, so the no-drag rect must be subtracted after the drag rects.
  const desktopWindowControls = <DesktopWindowControls className="fixed top-0 z-[250]" />;
  const desktopChrome = (
    <>
      <RunningChatsQuitCoordinator />
      {desktopWindowControls}
    </>
  );

  if (compatibilityIssue) {
    return (
      <>
        <TransportCompatibilityView issue={compatibilityIssue} />
        {desktopChrome}
      </>
    );
  }

  if (!readNativeApi()) {
    return (
      <>
        <div className="flex h-screen flex-col bg-background text-foreground">
          <div className="flex flex-1 items-center justify-center">
            <p className="text-ui leading-snug text-muted-foreground">
              {t("common:connectingTo")} {APP_DISPLAY_NAME} {t("common:server2")}
            </p>
          </div>
        </div>
        {desktopChrome}
      </>
    );
  }

  return (
    <MatesPageToastThreads>
      <ToastProvider position="top-center">
        <AnchoredToastProvider>
          <GitProgressToastPreviewDev />
          <EventRouter />
          <EditorDirtyRouteGuard />
          <ProviderStatusRefreshCoordinator />
          <ProviderModelDiscoveryWarmer />
          <GlobalShortcutsDialog />
          <BrowserVaultDialog />
          <GlobalFeedbackDialog />
          <GlobalAccountDialogs />
          {!readWorkspaceFrame() && <HostDiscoverabilityPrompt />}
          {!readWorkspaceFrame() && <GlobalWhatsNewSurface />}
          <TaskCompletionNotifications />
          {MATES_ON && !readWorkspaceFrame() ? <MatesDesktopBridge /> : null}
          <CanvasEventBridge />
          {!readWorkspaceFrame() && <NotchIslandPublisher />}
          {!readWorkspaceFrame() && isMiniChatAvailable() ? <MiniChatHost /> : null}
          {/* Qooqi Infinity: new orchestration children join their parent's desktop. */}
          {INFINITY_ON ? <InfinityChildPlacement /> : null}
          <QueuedComposerDrainCoordinator />
          <NewThreadDefaultsSyncCoordinator />
          {!readWorkspaceFrame() && (
            <>
              <AgentCursorDesktopSync />
              <SafariAccessOnboarding />
              <GlobalFeatureTourDialog />
              <GlobalOnboardingDialog />
              {INFINITY_ON ? <InfinityAnnouncement /> : null}
              <ProductAnalyticsAnnouncement />
              <RemoteAnnouncementDialog />
            </>
          )}
          <GlobalProjectImportDialog />
          <AppSnapCoordinator />
          <ComposerImageBlobCoordinator />
          <DesktopProjectBootstrap />
          <Outlet />
        </AnchoredToastProvider>
      </ToastProvider>
      {desktopChrome}
    </MatesPageToastThreads>
  );
}

function EventRouter() {
  // Effects use the module-level `t`: it reads the current catalog when a toast fires,
  // so the subscription effect does not need to re-run for it.
  useDeviceEventBridge();
  useComputerEventBridge();
  const syncServerShellSnapshot = useStore((store) => store.syncServerShellSnapshot);
  const syncServerThreadDetailHotPath = useStore((store) => store.syncServerThreadDetailHotPath);
  const applyShellEvent = useStore((store) => store.applyShellEvent);
  const applyShellEvents = useStore((store) => store.applyShellEvents);
  const applyOrchestrationEventsHotPath = useStore(
    (store) => store.applyOrchestrationEventsHotPath,
  );
  const setProjectExpanded = useStore((store) => store.setProjectExpanded);
  const removeOrphanedTerminalStates = useTerminalStateStore(
    (store) => store.removeOrphanedTerminalStates,
  );
  const setServerWorkspacePaths = useWorkspacePathsStore((store) => store.setServerWorkspacePaths);
  const serverThreadIds = useStore((store) => store.threadIds ?? EMPTY_THREAD_IDS);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const router = useRouter();
  const pathname = useCommittedPathname();
  const canvasWorkId = useParams({ strict: false, select: (params) => params.workId ?? null });
  const routeThreadId = useParams({
    strict: false,
    select: (params) => (params.threadId ? ThreadId.makeUnsafe(params.threadId) : null),
  });
  const routeSearch = useDiffRouteSearch();
  const activeSplitView = useSplitViewStore(
    useMemo(() => selectSplitView(routeSearch.splitViewId ?? null), [routeSearch.splitViewId]),
  );
  // Qooqi Infinity mounts a ChatView per live pane on a thread-less route, so each needs
  // a detail lease like a split-view pane, and so does the thread its open inspector shows
  // (even with its pane off screen). Both are empty outside `/infinity`.
  const infinityLiveThreadIds = useInfinityStore((store) => store.liveThreadIds);
  const infinityInspectedThreadId = useInfinityStore((store) => store.inspectedThreadId);
  const infinityThreadIds = useMemo(
    () => infinityLeasedThreadIds(infinityLiveThreadIds, infinityInspectedThreadId),
    [infinityInspectedThreadId, infinityLiveThreadIds],
  );
  const hostThreadIds = useMemo(
    () =>
      activeSplitView
        ? resolveSplitViewThreadIds(activeSplitView)
        : routeThreadId
          ? [routeThreadId]
          : infinityThreadIds,
    [activeSplitView, infinityThreadIds, routeThreadId],
  );
  const dockStateByThreadId = useRightDockStore((store) => store.dockStateByThreadId);
  const isGitHubInboxRoute = pathname === "/pull-requests" || pathname === "/pull-requests/";
  const isMatesRoute = isMatesPagePath(pathname);
  const matesSearchMate = useSearch({
    strict: false,
    select: (search) => (typeof search.mate === "string" ? search.mate : null),
  });
  const matesSearchTask = useSearch({
    strict: false,
    select: (search) => (typeof search.task === "string" ? search.task : null),
  });
  const matesData = useMatesStore((store) => (isMatesRoute ? store.data : null));
  const matesPageThreads = useMemo(
    () =>
      isMatesRoute && matesData
        ? matesPageThreadIds(matesData, { mate: matesSearchMate, task: matesSearchTask })
        : EMPTY_THREAD_IDS,
    [isMatesRoute, matesData, matesSearchMate, matesSearchTask],
  );
  // Whose dock is on screen: the chat's (or the split panes'), or on `/infinity` only the
  // inspected thread's, shown open as the inspector shows it, not every live pane's saved
  // side-chat tab.
  const visibleDocks = useMemo(
    () =>
      activeSplitView || routeThreadId
        ? { hostThreadIds, dockStateByThreadId }
        : infinityVisibleDockStates(dockStateByThreadId, infinityInspectedThreadId),
    [activeSplitView, dockStateByThreadId, hostThreadIds, infinityInspectedThreadId, routeThreadId],
  );
  const visibleThreadIds = useMemo(
    () => [
      ...hostThreadIds,
      ...matesPageThreads,
      ...resolveVisibleDockSidechatThreadIds({
        dockRendered: routeSearch.view !== "editor",
        dockStateByThreadId: visibleDocks.dockStateByThreadId,
        hostThreadIds: isGitHubInboxRoute
          ? [...visibleDocks.hostThreadIds, GITHUB_INBOX_DOCK_HOST_ID]
          : canvasWorkId
            ? [...visibleDocks.hostThreadIds, canvasDockHostId(canvasWorkId)]
            : visibleDocks.hostThreadIds,
      }),
    ],
    [
      canvasWorkId,
      hostThreadIds,
      isGitHubInboxRoute,
      matesPageThreads,
      routeSearch.view,
      visibleDocks,
    ],
  );
  const retainedThreadIds = useRetainedThreadDetailIds();
  const threadsHydrated = useStore((store) => store.threadsHydrated);
  const serverThreadIdSet = useMemo(() => new Set(serverThreadIds), [serverThreadIds]);
  const isSpaceLanding = useSearch({
    strict: false,
    select: (search) => typeof search.space === "string" && search.space.length > 0,
  });
  const speculativeRestoredThreadId = useMemo(() => {
    if (pathname !== "/" || isSpaceLanding || hostThreadIds.length > 0) {
      return null;
    }
    const rememberedThreadId = readSidebarUiState().lastThreadRoute?.threadId?.trim();
    if (!rememberedThreadId) {
      return null;
    }
    const threadId = ThreadId.makeUnsafe(rememberedThreadId);
    if (threadsHydrated && !serverThreadIdSet.has(threadId)) {
      return null;
    }
    return threadId;
  }, [hostThreadIds.length, isSpaceLanding, pathname, serverThreadIdSet, threadsHydrated]);
  const effectiveVisibleThreadIds = useMemo(
    () =>
      speculativeRestoredThreadId
        ? [...visibleThreadIds, speculativeRestoredThreadId]
        : visibleThreadIds,
    [speculativeRestoredThreadId, visibleThreadIds],
  );
  const sidebarThreadSummaryById = useStore((store) => store.sidebarThreadSummaryById);
  const sidechatThreadIdSet = useMemo(
    () =>
      new Set(
        [...visibleThreadIds, ...retainedThreadIds].filter((threadId) =>
          isSidechatThread(sidebarThreadSummaryById[threadId] ?? {}),
        ),
      ),
    [visibleThreadIds, retainedThreadIds, sidebarThreadSummaryById],
  );
  const currentVisibleThreadIdsRef = useRef(visibleThreadIds);
  const nextRetainableVisibleThreadIds = useMemo(
    () =>
      visibleThreadIds.filter(
        (threadId) => serverThreadIdSet.has(threadId) && !sidechatThreadIdSet.has(threadId),
      ),
    [serverThreadIdSet, sidechatThreadIdSet, visibleThreadIds],
  );
  const [stableRetainableVisibleThreadIds, setStableRetainableVisibleThreadIds] = useState(
    nextRetainableVisibleThreadIds,
  );
  const retainableVisibleThreadIdsChanged = !arraysShallowEqual(
    stableRetainableVisibleThreadIds,
    nextRetainableVisibleThreadIds,
  );
  if (retainableVisibleThreadIdsChanged) {
    setStableRetainableVisibleThreadIds(nextRetainableVisibleThreadIds);
  }
  const retainableVisibleThreadIds = retainableVisibleThreadIdsChanged
    ? nextRetainableVisibleThreadIds
    : stableRetainableVisibleThreadIds;
  // serverThreads re-emits on every streaming update; an identity-changing lease list would enqueue a no-op reconcile per render.
  const nextSubscribedThreadIds = resolveThreadDetailSubscriptionLeaseIds({
    visibleThreadIds: effectiveVisibleThreadIds,
    retainedThreadIds,
    serverThreadIds: serverThreadIdSet,
    retentionExcludedThreadIds: sidechatThreadIdSet,
  });
  const [stableSubscribedThreadIds, setStableSubscribedThreadIds] =
    useState(nextSubscribedThreadIds);
  const subscribedThreadIdsChanged = !arraysShallowEqual(
    stableSubscribedThreadIds,
    nextSubscribedThreadIds,
  );
  if (subscribedThreadIdsChanged) {
    setStableSubscribedThreadIds(nextSubscribedThreadIds);
  }
  const subscribedThreadIds = subscribedThreadIdsChanged
    ? nextSubscribedThreadIds
    : stableSubscribedThreadIds;
  const pathnameRef = useRef(pathname);
  const handledBootstrapThreadIdRef = useRef<string | null>(null);
  const visibleThreadIdsRef = useRef(subscribedThreadIds);
  const reconcileThreadSubscriptionsRef = useRef<
    ((threadIds: readonly ThreadId[]) => Promise<void>) | null
  >(null);

  useEffect(() => {
    pathnameRef.current = pathname;
    visibleThreadIdsRef.current = subscribedThreadIds;
    currentVisibleThreadIdsRef.current = visibleThreadIds;
    // Retention must know what is on screen: an evicted visible thread keeps its shell row and renders empty.
    setVisibleThreadDetailIds(visibleThreadIds);
  }, [pathname, subscribedThreadIds, visibleThreadIds]);

  useLayoutEffect(() => {
    const releases = retainableVisibleThreadIds.map((threadId) =>
      retainThreadDetailSubscription(threadId),
    );
    return () => {
      for (const release of releases) {
        release();
      }
    };
  }, [retainableVisibleThreadIds]);

  useEffect(() => {
    const api = readNativeApi();
    if (!api) return;

    const session = attachRootEventSession({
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
    });
    reconcileThreadSubscriptionsRef.current = session.reconcileThreadSubscriptions;

    return () => {
      reconcileThreadSubscriptionsRef.current = null;
      session.dispose();
    };
  }, [
    applyOrchestrationEventsHotPath,
    applyShellEvent,
    applyShellEvents,
    navigate,
    queryClient,
    removeOrphanedTerminalStates,
    router,
    setProjectExpanded,
    setServerWorkspacePaths,
    syncServerShellSnapshot,
    syncServerThreadDetailHotPath,
  ]);

  useLayoutEffect(() => {
    const reconcile = reconcileThreadSubscriptionsRef.current;
    if (!reconcile) {
      return;
    }
    void reconcile(subscribedThreadIds);
  }, [subscribedThreadIds]);

  return null;
}

function DesktopProjectBootstrap() {
  const syncServerReadModel = useStore((store) => store.syncServerReadModel);
  const needsRecovery = useStore(selectNeedsDesktopProjectRecovery);
  const projects = useStore((store) => (needsRecovery ? store.projects : null));
  const threadIds = useStore((store) => (needsRecovery ? store.threadIds : null));
  const [recoveryAttemptGate] = useState(createDesktopProjectRecoveryAttemptGate);

  useEffect(() => {
    let disposed = false;
    const api = readNativeApi();
    if (!api || !needsRecovery) {
      return;
    }

    const attempt = recoveryAttemptGate.begin();
    if (!attempt) return;
    const ownsAttempt = () => !disposed && attempt.isCurrent();

    void api.orchestration
      .getShellSnapshot()
      .then((snapshot) => {
        if (!ownsAttempt()) return;
        const needsRepair = shouldRepairDesktopProjectSnapshot(snapshot);
        if (!needsRepair) {
          if (!ownsAttempt() || !attempt.complete()) return;
          useStore.getState().syncServerShellSnapshot(snapshot);
          return;
        }
        return api.orchestration.repairState().then((repairedSnapshot) => {
          if (!ownsAttempt() || !attempt.complete()) return;
          syncServerReadModel(repairedSnapshot);
        });
      })
      .catch(() => {
        attempt.release();
      });

    return () => {
      disposed = true;
      attempt.release();
    };
  }, [needsRecovery, projects, recoveryAttemptGate, syncServerReadModel, threadIds]);

  return null;
}
