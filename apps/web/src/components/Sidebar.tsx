import { ProjectId, type SpaceId, ThreadId } from "@qooqi/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useTranslation } from "~/i18n";
import { pluralize } from "~/i18n/pluralize";
import { cn } from "~/lib/utils";
import { getProviderInstanceOptions, useAppSettings } from "../appSettings";
import { GROUPS_ON, INBOX_ON } from "../betaFeatures";
import { useChatRecapsUnreadCount, useReadOpenChatRecap } from "../chatRecaps/useChatRecapsSidebar";
import { useThreadIdsWithPendingDraft, useComposerDraftStore } from "../composerDraftStore";
import { useCreateProjectDialogStore } from "../createProjectDialogStore";
import { useFeedbackDialogStore } from "../feedbackDialogStore";
import { useFocusedChatContext } from "../focusedChatContext";
import { useActivityThreads } from "../hooks/useActivityThreads";
import { useCommittedPathname } from "../hooks/useCommittedPathname";
import { useDiffRouteSearch } from "../hooks/useDiffRouteSearch";
import { useHandleNewChat } from "../hooks/useHandleNewChat";
import { useHandleNewGroupChat } from "../hooks/useHandleNewGroupChat";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useIsMobile } from "../hooks/useMediaQuery";
import { useNewChatDefault } from "../hooks/useNewChatDefault";
import { useWarmAfterHydration } from "../hooks/usePreloadRouteChunks";
import { useProviderStatusesForLocalConfig } from "../hooks/useProviderStatusesForLocalConfig";
import { useSidebarContextMenus } from "../hooks/useSidebarContextMenus";
import { useSidebarDerivations } from "../hooks/useSidebarDerivations";
import { useSidebarDesktopUpdates } from "../hooks/useSidebarDesktopUpdates";
import { useSidebarKeyboardShortcuts } from "../hooks/useSidebarKeyboardShortcuts";
import { useSidebarProjectActions } from "../hooks/useSidebarProjectActions";
import { useSidebarProjectRunController } from "../hooks/useSidebarProjectRunController";
import { useSidebarRailAndSearchConfig } from "../hooks/useSidebarRailAndSearchConfig";
import { useSidebarThreadActions } from "../hooks/useSidebarThreadActions";
import { useSidebarThreadLifecycle } from "../hooks/useSidebarThreadLifecycle";
import { useSidebarUiState } from "../hooks/useSidebarUiState";
import { useThreadActionShortcuts } from "../hooks/useThreadActionShortcuts";
import { useThreadActivationController } from "../hooks/useThreadActivationController";
import { useThreadHandoff } from "../hooks/useThreadHandoff";
import { shortcutLabelForCommand, spaceJumpCommandForIndex } from "../keybindings";
import { useLatestProjectStore } from "../latestProjectStore";
import { OPEN_CREATE_PROJECT_EVENT } from "../lib/hosts/workspaceFrame";
import { useWorkspaceSessions } from "../lib/hosts/workspaceSessions";
import { summarizeProviderAccounts } from "../lib/providerAccountSummary";
import {
  githubInboxQueryKeys,
  githubInboxReviewBadgeQueryOptions,
  pullRequestQueryKeys,
} from "../lib/pullRequestReactQuery";
import { serverConfigQueryOptions } from "../lib/serverReactQuery";
import { resolveActiveSpaceId } from "../lib/spaceGrouping";
import { isOrdinarySpaceProject } from "../lib/spaces";
import { isMacNavigatorPlatform } from "../lib/utils";
import { useMateProjectIds } from "../mates/mateHubs";
import { useMatesLiveSync, useMatesStore } from "../mates/matesStore";
import { matesNeedsYouCount } from "../mates/matesState.logic";
import { readNativeApi } from "../nativeApi";
import { usePinnedProjectAgentsStore } from "../pinnedProjectAgentsStore";
import { usePinnedProjectsStore } from "../pinnedProjectsStore";
import { useRailShellStore } from "../railShellStore";
import { useRightDockStore } from "../rightDockStore";
import {
  useAutomationList,
  groupAutomationsByContinuedThread,
} from "../routes/-automations.shared";
import { normalizeSettingsSection } from "../settingsNavigation";
import { SIDEBAR_SECTION_LABEL_CLASS_NAME } from "../sidebarRowStyles";
import { useSpacesUiStore } from "../spacesUiStore";
import { selectSplitView, useSplitViewStore } from "../splitViewStore";
import { useStore } from "../store";
import {
  createProjectLastActivityAtSelector,
  createSidebarDisplayThreadsSelector,
} from "../storeSelectors";
import { useTasksSurfaceEnabled } from "../tasksSurface";
import { useTemporaryThreadStore } from "../temporaryThreadStore";
import { selectThreadTerminalState, useTerminalStateStore } from "../terminalStateStore";
import { useThreadDetailPrewarm } from "../threadDetailPrewarm";
import { useThreadSelectionStore } from "../threadSelectionStore";
import type { SidebarThreadSummary } from "../types";
import { useWorkspacePathsStore } from "../workspacePathsStore";
import { shouldRenderTerminalWorkspace } from "./ChatView.logic";
import {
  canSnoozeSidebarThread,
  DEBUG_FEATURE_FLAGS_MENU_STORAGE_KEY,
  filterSidebarThreadsBySpace,
  pullRequestRepositoryConfigFingerprint,
  resolveAutomationCountBadge,
  resolvePullRequestReviewBadge,
  resolveSidebarRootThreadId,
  shouldShowDebugFeatureFlagsMenu,
} from "./Sidebar.logic";
import { SidebarDialogs } from "./SidebarDialogs";
import { useSidebarRowRenderers } from "./SidebarRowRenderers";
import { type SidebarSearchPaletteMode } from "./SidebarSearchPalette";
import { SidebarSectionToolbar } from "./SidebarSectionToolbar";
import { SidebarShellLayout } from "./SidebarShellLayout";
import {
  EMPTY_KEYBINDINGS,
  readDebugFeatureFlagsMenuVisibility,
  readGitHubProvisioningCapability,
  readGitHubProvisioningServerCapability,
  subscribeGitHubProvisioningCapability,
  type DebugFeatureFlagsWindow,
  type ProjectContextMenuState,
} from "./SidebarThreadMeta";
import { useProjectAgentSummaries } from "./chat/project/useProjectAgentSummaries";
import { countNeedsYouActions } from "./inbox/inbox.logic";
import { warmSidebarChunks } from "./sidebarLazy";
import { useMateEditor } from "./mates/editor/mateEditorStore";
import { useOpenMate } from "./mates/matesNav";
import { useTasksNeedingAttentionCount, useTodoEventSubscription } from "./tasks/useTodos";
import { useSpacesController } from "./useSpacesController";

export { SidebarActivityBellButton, SidebarSurfacePicker } from "./SidebarThreadMeta";

function renderListSectionHeader(
  label: string,
  toolbar: ReactNode,
  options?: { revealOnHover?: boolean },
) {
  return (
    <div className="group/project-header relative my-1">
      <div
        className={cn(
          "flex h-7 w-full min-w-0 items-center px-2 py-0.5 pr-[4.75rem]",
          SIDEBAR_SECTION_LABEL_CLASS_NAME,
        )}
      >
        <span className="truncate">{label}</span>
      </div>
      <SidebarSectionToolbar placement="overlay" revealOnHover={options?.revealOnHover ?? true}>
        {toolbar}
      </SidebarSectionToolbar>
    </div>
  );
}

export default function Sidebar() {
  const { t, formatLocale } = useTranslation();

  const githubProvisioningAvailable = useSyncExternalStore(
    subscribeGitHubProvisioningCapability,
    readGitHubProvisioningCapability,
    readGitHubProvisioningServerCapability,
  );
  const [showDebugFeatureFlagsMenu, setShowDebugFeatureFlagsMenu] = useState(
    readDebugFeatureFlagsMenuVisibility,
  );
  const projects = useStore((store) => store.projects);
  const spaces = useStore((store) => store.spaces);
  const storedActiveSpaceId = useSpacesUiStore((store) => store.activeSpaceId);
  const pendingActiveSpaceId = useSpacesUiStore(
    (store) => store.pendingActiveSpace?.spaceId ?? null,
  );
  const activeSpaceId = resolveActiveSpaceId(storedActiveSpaceId, spaces, pendingActiveSpaceId);
  const threadsHydrated = useStore((store) => store.threadsHydrated);
  const isMobile = useIsMobile();
  const railActiveItem = useRailShellStore((store) => store.activeItem);
  const railPanelView = useRailShellStore((store) => store.panelView);
  const railSpacesProjectId = useRailShellStore((store) => store.spacesProjectId);
  const selectRailPanelItem = useRailShellStore((store) => store.selectPanelItem);
  const selectRailRouteItem = useRailShellStore((store) => store.selectRouteItem);
  const openRailSpacesProject = useRailShellStore((store) => store.openSpacesProject);
  const closeRailSpacesProject = useRailShellStore((store) => store.closeSpacesProject);
  const reconcileRailShell = useRailShellStore((store) => store.reconcile);
  const sidebarThreadSummaryById = useStore((store) => store.sidebarThreadSummaryById);
  const syncServerShellSnapshot = useStore((store) => store.syncServerShellSnapshot);
  const markThreadVisited = useStore((store) => store.markThreadVisited);
  const markThreadUnread = useStore((store) => store.markThreadUnread);
  const toggleProject = useStore((store) => store.toggleProject);
  const setProjectExpanded = useStore((store) => store.setProjectExpanded);
  const setAllProjectsExpanded = useStore((store) => store.setAllProjectsExpanded);
  const collapseProjectsExcept = useStore((store) => store.collapseProjectsExcept);
  const reorderProjects = useStore((store) => store.reorderProjects);
  const renameProjectLocally = useStore((store) => store.renameProjectLocally);
  const setProjectAppearanceLocally = useStore((store) => store.setProjectAppearanceLocally);
  const removeDeletedProjectFromClientState = useStore(
    (store) => store.removeDeletedProjectFromClientState,
  );
  const terminalStateByThreadId = useTerminalStateStore((state) => state.terminalStateByThreadId);
  const clearTerminalState = useTerminalStateStore((state) => state.clearTerminalState);
  const openChatThreadPage = useTerminalStateStore((state) => state.openChatThreadPage);
  const openTerminalThreadPage = useTerminalStateStore((state) => state.openTerminalThreadPage);
  const clearProjectDraftThreads = useComposerDraftStore((store) => store.clearProjectDraftThreads);
  const draftThreadsByThreadId = useComposerDraftStore((store) => store.draftThreadsByThreadId);
  const temporaryThreadIds = useTemporaryThreadStore((store) => store.temporaryThreadIds);
  const persistedPinnedProjectIds = usePinnedProjectsStore((store) => store.pinnedProjectIds);
  const prunePinnedProjects = usePinnedProjectsStore((store) => store.prunePinnedProjects);
  const pinnedProjectAgentIds = usePinnedProjectAgentsStore((store) => store.pinnedProjectAgentIds);
  const toggleProjectAgentPinned = usePinnedProjectAgentsStore(
    (store) => store.toggleProjectAgentPinned,
  );
  const prunePinnedProjectAgents = usePinnedProjectAgentsStore(
    (store) => store.prunePinnedProjectAgents,
  );
  const homeDir = useWorkspacePathsStore((store) => store.homeDir);
  const chatWorkspaceRoot = useWorkspacePathsStore((store) => store.chatWorkspaceRoot);
  const studioWorkspaceRoot = useWorkspacePathsStore((store) => store.studioWorkspaceRoot);
  const groupsWorkspaceRoot = useWorkspacePathsStore((store) => store.groupsWorkspaceRoot);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const pathname = useCommittedPathname();
  const isOnGroupsRoute = pathname.startsWith("/hubs") || pathname.startsWith("/groups");
  const activeWorkspaceSearch = useLocation({ select: (location) => location.searchStr });
  const workspaceSurfaceHref =
    pathname === "/remote" ? (new URLSearchParams(activeWorkspaceSearch).get("path") ?? "") : null;
  const workspaceSurfacePath =
    workspaceSurfaceHref === null ? pathname : workspaceSurfaceHref.split("?")[0]!;
  const isOnSettings = workspaceSurfacePath === "/settings";
  const isOnKanban = workspaceSurfacePath.startsWith("/kanban");
  const isOnTasks = workspaceSurfacePath.startsWith("/tasks");
  const isOnAutomations = workspaceSurfacePath.startsWith("/automations");
  const isOnPullRequests = workspaceSurfacePath.startsWith("/pull-requests");
  const isOnCanvas =
    workspaceSurfacePath === "/canvas" || workspaceSurfacePath.startsWith("/canvas/");
  const isOnInfinity = workspaceSurfacePath.startsWith("/infinity");
  const isOnInbox = workspaceSurfacePath.startsWith("/inbox");
  const isOnMates = workspaceSurfacePath.startsWith("/mates");
  const matesNeedsYou = useMatesStore((store) => matesNeedsYouCount(store.data));
  const matesMates = useMatesStore((store) => store.data.mates);
  const openMate = useOpenMate();
  const openMateCreate = useMateEditor((store) => store.openCreate);
  useMatesLiveSync();
  const automationListQuery = useAutomationList();
  const automationCountBadge = useMemo(
    () => resolveAutomationCountBadge(automationListQuery.data?.definitions.length, t),
    [automationListQuery.data, t],
  );
  const tasksSurfaceEnabled = useTasksSurfaceEnabled();
  useTodoEventSubscription(tasksSurfaceEnabled);
  const tasksNeedingAttentionCount = useTasksNeedingAttentionCount(tasksSurfaceEnabled);
  const tasksAttentionBadge = useMemo(
    () =>
      tasksNeedingAttentionCount > 0
        ? {
            text: String(tasksNeedingAttentionCount),
            accessibleLabel: t("workspace:tasksNeedYou", { count: tasksNeedingAttentionCount }),
          }
        : null,
    [tasksNeedingAttentionCount, t],
  );
  const pullRequestRepositoryConfig = useMemo(
    () => pullRequestRepositoryConfigFingerprint(projects),
    [projects],
  );
  const previousPullRequestRepositoryConfigRef = useRef(pullRequestRepositoryConfig);
  useEffect(() => {
    if (previousPullRequestRepositoryConfigRef.current === pullRequestRepositoryConfig) return;
    previousPullRequestRepositoryConfigRef.current = pullRequestRepositoryConfig;
    void queryClient.invalidateQueries({ queryKey: githubInboxQueryKeys.all });
    void queryClient.invalidateQueries({ queryKey: pullRequestQueryKeys.all });
  }, [pullRequestRepositoryConfig, queryClient]);
  const { settings: appSettings, serverSettings, updateSettings } = useAppSettings();
  // The badge shares the open inbox list's server snapshot, so an open inbox makes it free; closed, it refreshes every 15 minutes.
  const pullRequestsReviewingQuery = useQuery({
    ...githubInboxReviewBadgeQueryOptions(appSettings.githubInboxSort),
    enabled: projects.some((project) => project.kind === "project"),
  });
  const pullRequestsReviewBadge = resolvePullRequestReviewBadge(pullRequestsReviewingQuery.data, t);
  const automationsByThreadId = useMemo(
    () => groupAutomationsByContinuedThread(automationListQuery.data?.definitions ?? []),
    [automationListQuery.data],
  );
  const sidebarProviderInstances = useMemo(
    () => getProviderInstanceOptions(appSettings),
    [appSettings],
  );
  const newChatDefault = useNewChatDefault(appSettings);
  const chatsSectionVisible = appSettings.showChatsSection;
  const groupsSectionVisible = GROUPS_ON && appSettings.showGroupsSection;
  const mateProjectIds = useMateProjectIds();
  // All closures here share one context per render: handlers that capture each other but change on different renders would keep every past render alive.
  const handleNewThread = useStableCallback(useHandleNewThread().handleNewThread);
  const handleNewChat = useStableCallback(useHandleNewChat().handleNewChat);
  const handleNewGroupChat = useStableCallback(useHandleNewGroupChat().handleNewGroupChat);
  const { continueThreadHandoff, createThreadHandoff } = useThreadHandoff();
  const routeThreadId = useParams({
    strict: false,
    select: (params) => (params.threadId ? ThreadId.makeUnsafe(params.threadId) : null),
  });
  const routeProjectId = useParams({
    strict: false,
    select: (params) =>
      typeof params.projectId === "string" ? ProjectId.makeUnsafe(params.projectId) : null,
  });
  const routeSearch = useDiffRouteSearch();
  const settingsSectionSearch = useSearch({ strict: false }) as Record<string, unknown>;
  const activeSettingsSection = normalizeSettingsSection(
    workspaceSurfaceHref === null
      ? settingsSectionSearch.section
      : new URLSearchParams(workspaceSurfaceHref.split("?")[1] ?? "").get("section"),
  );
  const activeSplitView = useSplitViewStore(
    useMemo(() => selectSplitView(routeSearch.splitViewId ?? null), [routeSearch.splitViewId]),
  );
  const splitViewsById = useSplitViewStore((store) => store.splitViewsById);

  useEffect(() => {
    const api = readNativeApi();
    if (!api || !threadsHydrated || projects.length > 0) {
      return;
    }

    let cancelled = false;
    void api.orchestration
      .getShellSnapshot()
      .then((snapshot) => {
        if (
          cancelled ||
          (snapshot.spaces.length === 0 &&
            snapshot.projects.length === 0 &&
            snapshot.threads.length === 0)
        ) {
          return;
        }
        syncServerShellSnapshot(snapshot);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [projects.length, syncServerShellSnapshot, threadsHydrated]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const canInstallConsoleCommand = shouldShowDebugFeatureFlagsMenu({
      isDev: import.meta.env.DEV,
      hostname: window.location.hostname,
      storageValue: "true",
    });
    if (!canInstallConsoleCommand) {
      return;
    }

    const debugWindow = window as DebugFeatureFlagsWindow;
    const updateVisibility = () => {
      setShowDebugFeatureFlagsMenu(readDebugFeatureFlagsMenuVisibility());
    };
    const showFeatureFlags = () => {
      window.localStorage.setItem(DEBUG_FEATURE_FLAGS_MENU_STORAGE_KEY, "true");
      updateVisibility();
    };
    const hideFeatureFlags = () => {
      window.localStorage.removeItem(DEBUG_FEATURE_FLAGS_MENU_STORAGE_KEY);
      updateVisibility();
    };

    debugWindow.qooqiShowFeatureFlags = showFeatureFlags;
    debugWindow.qooqiHideFeatureFlags = hideFeatureFlags;
    window.addEventListener("storage", updateVisibility);
    updateVisibility();

    return () => {
      window.removeEventListener("storage", updateVisibility);
      if (debugWindow.qooqiShowFeatureFlags === showFeatureFlags) {
        delete debugWindow.qooqiShowFeatureFlags;
      }
      if (debugWindow.qooqiHideFeatureFlags === hideFeatureFlags) {
        delete debugWindow.qooqiHideFeatureFlags;
      }
    };
  }, []);

  const setSplitFocusedPane = useSplitViewStore((store) => store.setFocusedPane);
  const openRightDockPane = useRightDockStore((store) => store.openPane);
  // Query defaults are applied after destructuring: a default inside the destructuring
  // pattern makes React Compiler bail out on the whole Sidebar component.
  const keybindingsQuery = useQuery({
    ...serverConfigQueryOptions(),
    select: (config) => config.keybindings,
  });
  const keybindings = keybindingsQuery.data ?? EMPTY_KEYBINDINGS;
  const serverCwdQuery = useQuery({
    ...serverConfigQueryOptions(),
    select: (config) => config.cwd ?? null,
  });
  const serverCwd = serverCwdQuery.data ?? null;
  const providerStatuses = useProviderStatusesForLocalConfig();
  const settingsAccountSummary = isOnSettings
    ? summarizeProviderAccounts(appSettings, providerStatuses)
    : null;
  // Declared before the closures that capture it: a later const widens its mutable range and React Compiler drops hook memoization.
  const newThreadShortcutLabel =
    shortcutLabelForCommand(keybindings, "chat.new") ??
    shortcutLabelForCommand(keybindings, "chat.newLatestProject");
  const newChatShortcutLabel =
    shortcutLabelForCommand(keybindings, "chat.newChat") ??
    shortcutLabelForCommand(keybindings, "chat.newLocal");
  const newTerminalThreadShortcutLabel = shortcutLabelForCommand(keybindings, "chat.newTerminal");
  const searchShortcutLabel =
    shortcutLabelForCommand(keybindings, "sidebar.search") ??
    (isMacNavigatorPlatform() ? t("workspace:k") : t("workspace:ctrlK"));
  const activityShortcutLabel = shortcutLabelForCommand(keybindings, "sidebar.activity");
  const importThreadShortcutLabel =
    shortcutLabelForCommand(keybindings, "sidebar.importThread") ??
    (isMacNavigatorPlatform() ? t("workspace:i") : t("workspace:ctrlI"));
  const addProjectShortcutLabel =
    shortcutLabelForCommand(keybindings, "sidebar.addProject") ??
    (isMacNavigatorPlatform() ? t("workspace:o") : t("workspace:ctrlShiftO"));
  const usageSettingsShortcutLabel = shortcutLabelForCommand(keybindings, "settings.usage");
  const { activeProjectId: focusedProjectId } = useFocusedChatContext();
  const latestProjectId = useLatestProjectStore((state) => state.latestProjectId);
  const createProjectDialogOpen = useCreateProjectDialogStore((state) => state.isOpen);
  const setCreateProjectDialogOpen = useCreateProjectDialogStore((state) => state.setOpen);
  // The open flag lives in a module store, so close the dialog on unmount or a remounted sidebar reopens a stale modal.
  useEffect(() => () => setCreateProjectDialogOpen(false), [setCreateProjectDialogOpen]);
  useEffect(() => {
    const open = () => setCreateProjectDialogOpen(true);
    window.addEventListener(OPEN_CREATE_PROJECT_EVENT, open);
    return () => window.removeEventListener(OPEN_CREATE_PROJECT_EVENT, open);
  }, [setCreateProjectDialogOpen]);
  const [createProjectSpaceId, setCreateProjectSpaceId] = useState<SpaceId | null | undefined>();
  const [searchPaletteOpen, setSearchPaletteOpen] = useState(false);
  const [automationCreateOpen, setAutomationCreateOpen] = useState(false);
  if (!isOnAutomations && automationCreateOpen) setAutomationCreateOpen(false);
  const openFeedbackDialog = useFeedbackDialogStore((state) => state.openDialog);
  const openBugReport = useFeedbackDialogStore((state) => state.openBugReport);
  const [searchPaletteMode, setSearchPaletteMode] = useState<SidebarSearchPaletteMode>("search");
  const [renameDialogThreadId, setRenameDialogThreadId] = useState<ThreadId | null>(null);
  const [snoozeDialogThreadId, setSnoozeDialogThreadId] = useState<ThreadId | null>(null);
  const [snoozeDialogMounted, setSnoozeDialogMounted] = useState(false);
  useEffect(() => {
    if (snoozeDialogThreadId !== null) setSnoozeDialogMounted(true);
  }, [snoozeDialogThreadId]);
  useWarmAfterHydration(warmSidebarChunks);
  const [projectAgentDialogState, setProjectAgentDialogState] = useState<{
    projectId: ProjectId;
    mode: "onboarding" | "edit";
    firstMessage?: string;
    discardable?: boolean;
  } | null>(null);
  // The project stays set after close so the dialog can play its exit transition.
  const [editProjectDialog, setEditProjectDialog] = useState<{
    projectId: ProjectId;
    open: boolean;
  } | null>(null);
  const [relocateProjectDialogId, setRelocateProjectDialogId] = useState<ProjectId | null>(null);
  const [projectContextMenuState, setProjectContextMenuState] =
    useState<ProjectContextMenuState | null>(null);
  const [optimisticActiveThreadId, setOptimisticActiveThreadId] = useState<ThreadId | null>(null);
  const [optimisticPinnedStateByProjectId, setOptimisticPinnedStateByProjectId] = useState<
    ReadonlyMap<ProjectId, boolean>
  >(() => new Map());
  const [isCustomizingNav, setIsCustomizingNav] = useState(false);
  const [mobileRailElement, setMobileRailElement] = useState<HTMLDivElement | null>(null);
  const [navCustomizeMenuPosition, setNavCustomizeMenuPosition] = useState<{
    x: number;
    y: number;
  } | null>(null);

  const selectedThreadIds = useThreadSelectionStore((s) => s.selectedThreadIds);
  const toggleThreadSelection = useThreadSelectionStore((s) => s.toggleThread);
  const rangeSelectTo = useThreadSelectionStore((s) => s.rangeSelectTo);
  const clearSelection = useThreadSelectionStore((s) => s.clearSelection);
  const removeFromSelection = useThreadSelectionStore((s) => s.removeFromSelection);
  const setSelectionAnchor = useThreadSelectionStore((s) => s.setAnchor);

  const uiState = useSidebarUiState({
    isOnSettings,
    routeSplitViewId: routeSearch.splitViewId,
    routeThreadId,
    sidebarThreadSummaryById,
    markThreadUnread,
  });

  // Layout follows the route, not the pointer-down id: rebuilding the list between press and release moves the row and the click never fires.
  const routeActiveSidebarThreadId = resolveSidebarRootThreadId(
    routeThreadId,
    sidebarThreadSummaryById,
  );
  const activeSidebarThreadId = optimisticActiveThreadId ?? routeThreadId;
  const visualActiveSidebarThreadId =
    pathname === "/remote" ? null : (optimisticActiveThreadId ?? routeActiveSidebarThreadId);
  const hideAutomationRunThreads = !appSettings.showAutomationRunThreads;
  const selectSidebarTreeThreads = useMemo(
    () => createSidebarDisplayThreadsSelector({ hideAutomationRunThreads }),
    [hideAutomationRunThreads],
  );
  const sidebarTreeThreads = useStore(selectSidebarTreeThreads);
  const selectProjectLastActivityAt = useMemo(() => createProjectLastActivityAtSelector(), []);
  const projectLastActivityAt = useStore(selectProjectLastActivityAt);
  const { summaryFor, summariesByProjectId, coordinatorThreadIds, membersLoaded } =
    useProjectAgentSummaries();
  const {
    sidebarThreads,
    displaySidebarThreads,
    groupProjectIdSet,
    groupThreads: groupSidebarThreads,
    visibleNonGroupThreads: visibleNonGroupSidebarThreads,
    activityNonGroupThreads: activityNonGroupSidebarThreads,
  } = useActivityThreads({ hideAutomationRunThreads });

  const inboxAvailable = INBOX_ON;
  const unreadChatRecaps = useChatRecapsUnreadCount();
  useReadOpenChatRecap(activeSidebarThreadId);
  const inboxBadge = useMemo(() => {
    if (!INBOX_ON) return null;
    const count = countNeedsYouActions(
      visibleNonGroupSidebarThreads,
      activeSidebarThreadId,
      uiState.dismissedThreadStatusKeyByThreadId,
    );
    const labels = [
      ...(count > 0
        ? [
            t("workspace:you", {
              value0: count,
              value1: pluralize(count, "thread needs", "threads need"),
            }),
          ]
        : []),
      ...(unreadChatRecaps > 0
        ? [t("workspace:inboxChat_unreadCount", { count: unreadChatRecaps })]
        : []),
    ];
    return labels.length > 0
      ? { text: String(count + unreadChatRecaps), accessibleLabel: labels.join(", ") }
      : null;
  }, [
    activeSidebarThreadId,
    uiState.dismissedThreadStatusKeyByThreadId,
    unreadChatRecaps,
    visibleNonGroupSidebarThreads,
    t,
  ]);
  const canSnoozeThread = useStableCallback(
    (
      thread: Pick<
        SidebarThreadSummary,
        | "id"
        | "projectId"
        | "creationSource"
        | "sourceThreadId"
        | "parentThreadId"
        | "sidechatSourceThreadId"
        | "sidechatContext"
      >,
    ) =>
      canSnoozeSidebarThread({
        thread,
        groupProjectIds: groupProjectIdSet,
        summariesByProjectId,
        coordinatorThreadIds,
        membersLoaded,
      }),
  );

  const routeTerminalState = routeThreadId
    ? selectThreadTerminalState(terminalStateByThreadId, routeThreadId)
    : null;
  const terminalOpen = routeTerminalState?.terminalOpen ?? false;
  const terminalWorkspaceOpen = shouldRenderTerminalWorkspace({
    presentationMode: routeTerminalState?.presentationMode ?? "drawer",
    terminalOpen,
  });
  const projectById = useMemo(
    () => new Map(projects.map((project) => [project.id, project] as const)),
    [projects],
  );
  const filterThreadsToActiveSpace = useCallback(
    (threads: readonly SidebarThreadSummary[]) => {
      const state = useStore.getState();
      const selection = useSpacesUiStore.getState();
      return filterSidebarThreadsBySpace({
        threads,
        projectById: new Map(state.projects.map((project) => [project.id, project])),
        spaceId: resolveActiveSpaceId(
          selection.activeSpaceId,
          state.spaces,
          selection.pendingActiveSpace?.spaceId,
        ),
        paths: { homeDir, chatWorkspaceRoot, studioWorkspaceRoot, groupsWorkspaceRoot },
      });
    },
    [chatWorkspaceRoot, groupsWorkspaceRoot, homeDir, studioWorkspaceRoot],
  );

  const threadActions = useSidebarThreadActions({
    activeSplitView,
    appSettings,
    clearTerminalState,
    filterThreadsToActiveSpace,
    handleNewChat,
    projectById,
    routeSplitViewId: routeSearch.splitViewId ?? null,
    routeThreadId,
    sidebarThreads,
    sidebarTreeThreads,
    sidebarThreadSummaryById,
    threadsHydrated,
  });
  useThreadActionShortcuts({
    enabled: !isOnSettings,
    keybindings,
    routeThreadId,
    activeSplitView,
    threadById: sidebarThreadSummaryById,
    terminalStateByThreadId,
    canSnooze: canSnoozeThread,
    onArchive: threadActions.confirmAndArchiveThread,
    onSnooze: setSnoozeDialogThreadId,
    onMarkUnread: uiState.handleMarkThreadUnread,
  });

  const draftThreadIdSet = useThreadIdsWithPendingDraft();
  const [projectRunDiscoveryReady, setProjectRunDiscoveryReady] = useState(false);
  useEffect(() => {
    if (!threadsHydrated || projectRunDiscoveryReady) return;
    const timeoutId = window.setTimeout(() => {
      setProjectRunDiscoveryReady(true);
    }, 500);
    return () => window.clearTimeout(timeoutId);
  }, [projectRunDiscoveryReady, threadsHydrated]);
  const projectRunController = useSidebarProjectRunController({
    projects,
    projectById,
    homeDir,
    chatWorkspaceRoot,
    deferDiscovery: !projectRunDiscoveryReady,
    menuProjectId: projectContextMenuState?.projectId ?? null,
  });

  // Fresh draft threads have no summary yet; without the fallback a new group chat drops out of Groups and snaps the picker to Projects.
  const activeRouteProjectId = routeThreadId
    ? (sidebarThreadSummaryById[routeThreadId]?.projectId ??
      draftThreadsByThreadId[routeThreadId]?.projectId ??
      null)
    : null;
  const activeRouteProject = activeRouteProjectId
    ? (projectById.get(activeRouteProjectId) ?? null)
    : null;
  const workspaceSessions = useWorkspaceSessions();
  const ordinarySpaceProjects = useMemo(
    () =>
      projects.filter((project) =>
        isOrdinarySpaceProject(project, {
          homeDir,
          chatWorkspaceRoot,
          studioWorkspaceRoot,
          groupsWorkspaceRoot,
        }),
      ),
    [chatWorkspaceRoot, groupsWorkspaceRoot, homeDir, projects, studioWorkspaceRoot],
  );

  const { prewarmThreadDetailForActivation } = useThreadDetailPrewarm();
  const { activateThreadFromSidebarIntent } = useThreadActivationController({
    activeSplitView,
    clearSelection,
    navigate,
    openChatThreadPage,
    openSidechatDock: ({ sourceThreadId, sidechatThreadId }) =>
      openRightDockPane(sourceThreadId, {
        kind: "sidechat",
        threadId: sidechatThreadId,
      }),
    openTerminalThreadPage,
    prewarmThreadDetailForIntent: prewarmThreadDetailForActivation,
    rememberLastThreadRouteNow: uiState.rememberLastThreadRouteNow,
    routeSplitViewId: routeSearch.splitViewId,
    routeThreadId,
    selectedThreadCount: selectedThreadIds.size,
    setOptimisticActiveThreadId,
    setSelectionAnchor,
    setSplitFocusedPane,
    sidebarThreadSummaryById,
    splitViewsById,
    terminalStateByThreadId,
  });

  const handleCloseProjectContextMenu = useCallback(
    () => setProjectContextMenuState(null),
    [setProjectContextMenuState],
  );
  const spacesController = useSpacesController({
    ordinarySpaceProjects,
    projectById,
    sidebarThreads: displaySidebarThreads,
    sidebarThreadSortOrder: appSettings.sidebarThreadSortOrder,
    sidebarThreadAttentionFirst: appSettings.sidebarThreadAttentionFirst,
    routeThreadId,
    routeProjectId,
    isOnKanban: pathname.startsWith("/kanban"),
    activeRouteProject,
    activeRouteProjectId,
    activateThreadFromSidebarIntent,
    onCloseProjectContextMenu: handleCloseProjectContextMenu,
  });

  const derivations = useSidebarDerivations({
    appSettings,
    updateSettings,
    projects,
    projectById,
    spaces,
    activeSpaceId,
    voidSpace: spacesController.voidSpace,
    homeDir,
    chatWorkspaceRoot,
    studioWorkspaceRoot,
    groupsWorkspaceRoot,
    threadsHydrated,
    pathname,
    activeWorkspaceSearch,
    isOnSettings,
    isOnGroupsRoute,
    isOnAutomations,
    isOnMates,
    railPanelView,
    railSpacesProjectId,
    reconcileRailShell,
    workspaceSessions,
    navigate,
    splitViewsById,
    routeThreadId,
    routeActiveSidebarThreadId,
    activeSidebarThreadId,
    visualActiveSidebarThreadId,
    activeRouteProjectId,
    activeRouteProject,
    ordinarySpaceProjects,
    sidebarThreads,
    displaySidebarThreads,
    sidebarTreeThreads,
    sidebarThreadSummaryById,
    groupProjectIdSet,
    groupSidebarThreads,
    visibleNonGroupSidebarThreads,
    activityNonGroupSidebarThreads,
    summariesByProjectId,
    coordinatorThreadIds,
    mateProjectIds,
    draftThreadsByThreadId,
    pinnedThreadIds: threadActions.pinnedThreadIds,
    pinnedThreadIdSet: threadActions.pinnedThreadIdSet,
    settledOverrideByThreadId: threadActions.settledOverrideByThreadId,
    persistedPinnedProjectIds,
    optimisticPinnedStateByProjectId,
    prunePinnedProjects,
    pinnedProjectAgentIds,
    prunePinnedProjectAgents,
    createProjectDialogOpen,
    chatsSectionVisible,
    threadListExtraPagesByProjectCwd: uiState.threadListExtraPagesByProjectCwd,
    setThreadListExtraPagesByProjectCwd: uiState.setThreadListExtraPagesByProjectCwd,
    chatSectionExpanded: uiState.chatSectionExpanded,
    chatThreadListExtraPages: uiState.chatThreadListExtraPages,
    activityViewEnabled: uiState.activityViewEnabled,
    activityOffscreenIds: uiState.activityOffscreenIds,
    activityVisibleThreadIds: uiState.activityVisibleThreadIds,
    classicSnoozedVisibleThreadIds: uiState.classicSnoozedVisibleThreadIds,
    lastThreadRoute: uiState.lastThreadRoute,
    handleActivityVisibleThreadIdsChange: uiState.handleActivityVisibleThreadIdsChange,
    resolveThreadStatusForSidebar: uiState.resolveThreadStatusForSidebar,
    resolveActivityPriorityTierForSidebar: uiState.resolveActivityPriorityTierForSidebar,
    handleNewChat,
    activateThreadFromSidebarIntent,
  });

  const projectActions = useSidebarProjectActions({
    projects,
    projectById,
    activeRouteProject,
    activeSpaceId,
    ordinarySpaceProjects,
    groupProjects: derivations.groupProjects,
    remoteProjects: derivations.remoteProjects,
    workspaceProjects: derivations.workspaceProjects,
    allProjectsExpanded: derivations.allProjectsExpanded,
    focusedProjectId,
    latestProjectId,
    projectLastActivityAt,
    displaySidebarThreads,
    sidebarThreads,
    appSettings,
    serverSettings,
    newChatDefault,
    providerStatuses,
    serverCwd,
    pathname,
    activeWorkspaceSearch,
    workspaceSessions,
    isOnGroups: derivations.isOnGroups,
    threadsHydrated,
    selectedThreadCount: selectedThreadIds.size,
    clearSelection,
    toggleProject,
    setProjectExpanded,
    setAllProjectsExpanded,
    collapseProjectsExcept,
    reorderProjects,
    renameProjectLocally,
    setProjectAppearanceLocally,
    syncServerShellSnapshot,
    handleSelectSpaceForIncomingProject: spacesController.handleSelectSpaceForIncomingProject,
    handleNewThread,
    handleNewChat,
    handleNewGroupChat,
    setCreateProjectDialogOpen,
    setWorkspaceProjectOrder: derivations.setWorkspaceProjectOrder,
    setCollapsedWorkspaceProjects: derivations.setCollapsedWorkspaceProjects,
    optimisticPinnedStateByProjectId,
    setOptimisticPinnedStateByProjectId,
    navigate,
    queryClient,
  });

  const threadLifecycle = useSidebarThreadLifecycle({
    appSettings,
    projects,
    projectCwdById: derivations.projectCwdById,
    currentProjectShortcutTargetId: projectActions.currentProjectShortcutTargetId,
    optimisticActiveThreadId,
    activeSidebarThreadId,
    routeThreadId,
    pathname,
    navigate,
    queryClient,
    syncServerShellSnapshot,
    createThreadHandoff,
    continueThreadHandoff,
    resolveBackToGroupsTarget: derivations.resolveBackToGroupsTarget,
    resolveBackToThreadsTarget: derivations.resolveBackToThreadsTarget,
    activateThreadFromSidebarIntent,
    openChatThreadPage,
    openRightDockPane,
    rememberLastThreadRouteNow: uiState.rememberLastThreadRouteNow,
    setOptimisticActiveThreadId,
    setSelectionAnchor,
    setRenameDialogThreadId,
    setProjectAgentDialogState,
    toggleThreadSelection,
    rangeSelectTo,
  });

  const contextMenus = useSidebarContextMenus({
    appSettings,
    projects,
    projectById,
    projectCwdById: derivations.projectCwdById,
    providerStatuses,
    sidebarThreads,
    displaySidebarThreads,
    sidebarThreadSummaryById,
    pinnedThreadIdSet: threadActions.pinnedThreadIdSet,
    pinnedProjectIdSet: derivations.pinnedProjectIdSet,
    selectedThreadIds,
    clearSelection,
    removeFromSelection,
    groupProjectIdSet,
    mateProjectIds,
    summariesByProjectId,
    summaryFor,
    coordinatorThreadIds,
    membersLoaded,
    projectRunsByProjectId: projectRunController.projectRunsByProjectId,
    projectRunServerByProjectId: projectRunController.projectRunServerByProjectId,
    projectContextMenuState,
    setProjectContextMenuState,
    navCustomizeMenuPosition,
    setNavCustomizeMenuPosition,
    navigate,
    markThreadVisited,
    dismissThreadStatus: uiState.dismissThreadStatus,
    handleMarkThreadUnread: uiState.handleMarkThreadUnread,
    canSnoozeThread,
    resolveThreadStatusForSidebar: uiState.resolveThreadStatusForSidebar,
    toggleThreadPinned: threadActions.toggleThreadPinned,
    setThreadSnoozedUntil: threadActions.setThreadSnoozedUntil,
    snoozeThread: threadActions.snoozeThread,
    confirmAndArchiveThread: threadActions.confirmAndArchiveThread,
    confirmAndDeleteThread: threadActions.confirmAndDeleteThread,
    archiveThread: threadActions.archiveThread,
    deleteThread: threadActions.deleteThread,
    archiveAllThreadsInProject: threadActions.archiveAllThreadsInProject,
    deleteProjectThreads: threadActions.deleteProjectThreads,
    openProjectRunDialog: projectRunController.openProjectRunDialog,
    handleStopProjectRun: projectRunController.handleStopProjectRun,
    handleOpenProjectRunServer: projectRunController.handleOpenProjectRunServer,
    toggleProjectPinned: projectActions.toggleProjectPinned,
    toggleProjectAgentPinned,
    removeDeletedProjectFromClientState,
    clearProjectDraftThreads,
    openRenameThreadDialog: threadLifecycle.openRenameThreadDialog,
    handoffThread: threadLifecycle.handoffThread,
    continueHandoffInThread: threadLifecycle.continueHandoffInThread,
    forkThread: threadLifecycle.forkThread,
    continueThreadAsGroup: threadLifecycle.continueThreadAsGroup,
    moveThreadToGroup: threadLifecycle.moveThreadToGroup,
    setSnoozeDialogThreadId,
    setRelocateProjectDialogId,
    setEditProjectDialog,
    setProjectAgentDialogState,
  });

  const desktopUpdates = useSidebarDesktopUpdates();

  const railAndSearch = useSidebarRailAndSearchConfig({
    appSettings,
    updateSettings,
    navigate,
    projects,
    projectById,
    allStandardProjectsBase: derivations.allStandardProjectsBase,
    spaces,
    voidSpace: spacesController.voidSpace,
    activeSpaceId,
    homeDir,
    chatWorkspaceRoot,
    studioWorkspaceRoot,
    railActiveItem,
    railSpacesProjectId,
    railShortcuts: derivations.railShortcuts,
    selectRailPanelItem,
    selectRailRouteItem,
    openRailSpacesProject,
    railSpacesProject: derivations.railSpacesProject,
    showRailSpacesPanel: derivations.showRailSpacesPanel,
    activityViewEnabled: uiState.activityViewEnabled,
    isOnSettings,
    isOnGroups: derivations.isOnGroups,
    isOnKanban,
    isOnTasks,
    isOnPullRequests,
    isOnAutomations,
    isOnInbox,
    isOnInfinity,
    isOnMates,
    isOnCanvas,
    groupsSectionVisible,
    tasksSurfaceEnabled,
    inboxAvailable,
    inboxBadge,
    tasksAttentionBadge,
    pullRequestsReviewBadge,
    automationCountBadge,
    matesNeedsYou,
    matesMates,
    workspaceSessions,
    openMate,
    openMateCreate,
    newChatShortcutLabel,
    newThreadShortcutLabel,
    addProjectShortcutLabel,
    importThreadShortcutLabel,
    usageSettingsShortcutLabel,
    handlePrimaryNewThread: projectActions.handlePrimaryNewThread,
    prefetchModelsForPrimaryNewThread: projectActions.prefetchModelsForPrimaryNewThread,
    handleStartAddProject: projectActions.handleStartAddProject,
    openBugReport,
    openFeedbackDialog,
    openSpaceCreator: spacesController.openSpaceCreator,
    handleSelectSpace: spacesController.handleSelectSpace,
    handleSidebarViewChange: derivations.handleSidebarViewChange,
    setActivityViewEnabledSmoothly: uiState.setActivityViewEnabledSmoothly,
    setAutomationCreateOpen,
    setIsCustomizingNav,
    mobileRailElement,
  });

  const jumpHints = useSidebarKeyboardShortcuts({
    keybindings,
    terminalOpen,
    terminalWorkspaceOpen,
    visibleWorkspaceThreads: derivations.visibleWorkspaceThreads,
    visibleWorkspaceThreadKeys: derivations.visibleWorkspaceThreadKeys,
    activeWorkspaceThreadKey: derivations.activeWorkspaceThreadKey,
    activateWorkspaceThread: derivations.activateWorkspaceThread,
    visibleNonGroupSidebarThreads,
    activeSidebarThreadId,
    resolveActivityPriorityTierForSidebar: uiState.resolveActivityPriorityTierForSidebar,
    activateThreadFromSidebarIntent,
    activityViewEnabled: uiState.activityViewEnabled,
    setActivityViewEnabledSmoothly: uiState.setActivityViewEnabledSmoothly,
    handleSidebarViewChange: derivations.handleSidebarViewChange,
    isOnSettings,
    isOnGroups: derivations.isOnGroups,
    isOnMates,
    matesMates,
    openMate,
    spaces,
    activeSpaceId,
    handleSelectSpace: spacesController.handleSelectSpace,
    searchPaletteMode,
    setSearchPaletteMode,
    setSearchPaletteOpen,
    setCreateProjectDialogOpen,
    selectedThreadCount: selectedThreadIds.size,
    clearSelection,
    isCustomizingNav,
    setIsCustomizingNav,
    navigate,
  });

  const rowRenderers = useSidebarRowRenderers({
    appSettings,
    formatLocale,
    homeDir,
    serverCwd,
    projects,
    projectById,
    allStandardProjectsBase: derivations.allStandardProjectsBase,
    spaces,
    voidSpace: spacesController.voidSpace,
    navigate,
    threadsHydrated,
    terminalStateByThreadId,
    activeSidebarThreadId,
    visualActiveSidebarThreadId,
    pinnedThreadIdSet: threadActions.pinnedThreadIdSet,
    pinnedProjectIdSet: derivations.pinnedProjectIdSet,
    selectedThreadIds,
    clearSelection,
    temporaryThreadIds,
    draftThreadsByThreadId,
    draftThreadIdSet,
    automationsByThreadId,
    agentChildrenByThreadId: derivations.agentChildrenByThreadId,
    visiblePinnedEntries: derivations.visiblePinnedEntries,
    remotePinnedThreads: derivations.remotePinnedThreads,
    remoteProjectSpaces: derivations.remoteProjectSpaces,
    collapsedWorkspaceProjectKeys: derivations.collapsedWorkspaceProjectKeys,
    workspaceProjectThreadData: derivations.workspaceProjectThreadData,
    setWorkspaceProjectExtraPages: derivations.setWorkspaceProjectExtraPages,
    toggleWorkspaceProject: derivations.toggleWorkspaceProject,
    surfaceProjectSidebarDataById: derivations.surfaceProjectSidebarDataById,
    railSpacesProject: derivations.railSpacesProject,
    railSpacesProjectSidebarData: derivations.railSpacesProjectSidebarData,
    railSpacesSections: derivations.railSpacesSections,
    closeRailSpacesProject,
    openRailSpacesProject,
    openSpaceProjectPicker: spacesController.openSpaceProjectPicker,
    setCreateProjectSpaceId,
    setCreateProjectDialogOpen,
    externalActivityRows: derivations.externalActivityRows,
    activityProjectById: derivations.activityProjectById,
    workspaceActivityThreadById: derivations.workspaceActivityThreadById,
    prByThreadId: derivations.prByThreadId,
    visibleThreadJumpLabelByThreadId: jumpHints.visibleThreadJumpLabelByThreadId,
    visibleThreadJumpLabelByKey: jumpHints.visibleThreadJumpLabelByKey,
    projectRunsByProjectId: projectRunController.projectRunsByProjectId,
    projectRunServerByProjectId: projectRunController.projectRunServerByProjectId,
    newTerminalThreadShortcutLabel,
    newThreadShortcutLabel,
    dragInProgressRef: projectActions.dragInProgressRef,
    suppressProjectClickAfterDragRef: projectActions.suppressProjectClickAfterDragRef,
    resolveThreadStatusForSidebar: uiState.resolveThreadStatusForSidebar,
    toggleThreadPinned: threadActions.toggleThreadPinned,
    setThreadSettledWithToast: threadActions.setThreadSettledWithToast,
    setThreadSnoozedUntil: threadActions.setThreadSnoozedUntil,
    archiveThreadWithUndo: threadActions.archiveThreadWithUndo,
    activateThreadFromSidebarIntent,
    openThreadPullRequest: threadLifecycle.openThreadPullRequest,
    openPrLink: threadLifecycle.openPrLink,
    scheduleThreadHoverPrewarm: threadLifecycle.scheduleThreadHoverPrewarm,
    cancelHoverPrewarm: threadLifecycle.cancelHoverPrewarm,
    primeThreadActivation: threadLifecycle.primeThreadActivation,
    activateThreadRow: threadLifecycle.activateThreadRow,
    openRenameThreadDialog: threadLifecycle.openRenameThreadDialog,
    handleThreadRenamePointerUp: threadLifecycle.handleThreadRenamePointerUp,
    handleThreadClick: threadLifecycle.handleThreadClick,
    handleThreadContextMenu: contextMenus.handleThreadContextMenu,
    handleMultiSelectContextMenu: contextMenus.handleMultiSelectContextMenu,
    toggleChildParentCollapsed: derivations.toggleChildParentCollapsed,
    handleNewThread,
    prefetchModelsForProjectNewThread: projectActions.prefetchModelsForProjectNewThread,
    showMoreThreadsForProject: uiState.showMoreThreadsForProject,
    showLessThreadsForProject: uiState.showLessThreadsForProject,
    handleProjectTitlePointerDownCapture: projectActions.handleProjectTitlePointerDownCapture,
    handleProjectTitleClick: projectActions.handleProjectTitleClick,
    handleProjectTitleKeyDown: projectActions.handleProjectTitleKeyDown,
    handleProjectContextMenu: contextMenus.handleProjectContextMenu,
    toggleProjectPinned: projectActions.toggleProjectPinned,
    handleProjectContextMenuAction: contextMenus.handleProjectContextMenuAction,
    renderListSectionHeader,
  });

  const jumpShortcutLabelForSpaceTab = useCallback(
    (tabIndex: number) => {
      const command = spaceJumpCommandForIndex(tabIndex);
      if (!command) return null;
      return shortcutLabelForCommand(keybindings, command, { platform: navigator.platform });
    },
    [keybindings],
  );

  const relocateProjectDialogProject = relocateProjectDialogId
    ? (projectById.get(relocateProjectDialogId) ?? null)
    : null;
  const editProjectDialogProject = editProjectDialog
    ? (projectById.get(editProjectDialog.projectId) ?? null)
    : null;
  const projectAgentDialogProject = projectAgentDialogState
    ? (projectById.get(projectAgentDialogState.projectId) ?? null)
    : null;

  return (
    <>
      <SidebarShellLayout
        isMobile={isMobile}
        setSidebarContentElement={derivations.setSidebarContentElement}
        setMobileRailElement={setMobileRailElement}
        railCustomizeAnchor={railAndSearch.railCustomizeAnchor}
        isCustomizingNav={isCustomizingNav}
        setIsCustomizingNav={setIsCustomizingNav}
        railItems={railAndSearch.railItems}
        railShortcutItems={railAndSearch.railShortcutItems}
        railMoreMenuProps={railAndSearch.railMoreMenuProps}
        railCustomizeItems={railAndSearch.railCustomizeItems}
        handleRailItemReorder={railAndSearch.handleRailItemReorder}
        handleRailItemVisibleChange={railAndSearch.handleRailItemVisibleChange}
        railShortcutCustomizeItems={railAndSearch.railShortcutCustomizeItems}
        handleRailShortcutReorder={railAndSearch.handleRailShortcutReorder}
        handleRailShortcutVisibleChange={railAndSearch.handleRailShortcutVisibleChange}
        handleNavContextMenu={contextMenus.handleNavContextMenu}
        projectRunDiscoveryReady={projectRunDiscoveryReady}
        navigate={navigate}
        openBugReport={openBugReport}
        sidebarHelpMenuProps={railAndSearch.sidebarHelpMenuProps}
        showDesktopUpdateButton={desktopUpdates.showDesktopUpdateButton}
        desktopUpdateState={desktopUpdates.desktopUpdateState}
        installingDesktopUpdate={desktopUpdates.installingDesktopUpdate}
        handleDesktopUpdateButtonClick={desktopUpdates.handleDesktopUpdateButtonClick}
        showArm64IntelBuildWarning={desktopUpdates.showArm64IntelBuildWarning}
        arm64IntelBuildWarningDescription={desktopUpdates.arm64IntelBuildWarningDescription}
        desktopUpdateButtonAction={desktopUpdates.desktopUpdateButtonAction}
        desktopUpdateButtonDisabled={desktopUpdates.desktopUpdateButtonDisabled}
        isOnSettings={isOnSettings}
        activeSettingsSection={activeSettingsSection}
        settingsAccountSummary={settingsAccountSummary}
        workspaceSurfaceHref={workspaceSurfaceHref}
        settingsSectionSearch={settingsSectionSearch}
        showRailAutomationsPanel={derivations.showRailAutomationsPanel}
        automationCreateOpen={automationCreateOpen}
        setAutomationCreateOpen={setAutomationCreateOpen}
        showRailMatesPanel={derivations.showRailMatesPanel}
        groupsSectionVisible={groupsSectionVisible}
        isOnGroups={derivations.isOnGroups}
        handleSidebarViewChange={derivations.handleSidebarViewChange}
        prewarmSidebarViewTarget={threadLifecycle.prewarmSidebarViewTarget}
        searchShortcutLabel={searchShortcutLabel}
        setSearchPaletteOpen={setSearchPaletteOpen}
        activityViewEnabled={uiState.activityViewEnabled}
        hasUnreadActivity={derivations.hasUnreadActivity}
        activityShortcutLabel={activityShortcutLabel}
        setActivityViewEnabledSmoothly={uiState.setActivityViewEnabledSmoothly}
        sidebarSurfaceKey={railAndSearch.sidebarSurfaceKey}
        panelSidebarNavIds={railAndSearch.panelSidebarNavIds}
        sidebarNavDescriptors={railAndSearch.sidebarNavDescriptors}
        newChatDefault={newChatDefault}
        openNewCoordinator={threadLifecycle.openNewCoordinator}
        groupProjects={derivations.groupProjects}
        remoteGroupProjects={derivations.remoteGroupProjects}
        groupProjectSidebarDataById={derivations.groupProjectSidebarDataById}
        threadsHydrated={threadsHydrated}
        visualActiveSidebarThreadId={visualActiveSidebarThreadId}
        threadSortMenuProps={derivations.threadSortMenuProps}
        renderThreadRow={rowRenderers.renderThreadRow}
        renderListSectionHeader={renderListSectionHeader}
        renderPinnedThreadsSection={rowRenderers.renderPinnedThreadsSection}
        activateThreadFromSidebarIntent={activateThreadFromSidebarIntent}
        setProjectAgentDialogState={setProjectAgentDialogState}
        handleProjectContextMenu={contextMenus.handleProjectContextMenu}
        activityThreads={derivations.activityThreads}
        activityProjectById={derivations.activityProjectById}
        externalActivityRows={derivations.externalActivityRows}
        activityActiveThreadId={derivations.activityActiveThreadId}
        activityPinnedThreadIdSet={derivations.activityPinnedThreadIdSet}
        activityVisualActiveThreadId={derivations.activityVisualActiveThreadId}
        activitySettledOverrideByThreadId={derivations.activitySettledOverrideByThreadId}
        activityChildThreadNesting={derivations.activityChildThreadNesting}
        activityScope={uiState.activityScope}
        setActivityScope={uiState.setActivityScope}
        activityGroupMode={uiState.activityGroupMode}
        setActivityGroupMode={uiState.setActivityGroupMode}
        resolveThreadStatusForSidebar={uiState.resolveThreadStatusForSidebar}
        openThreadPullRequest={threadLifecycle.openThreadPullRequest}
        setThreadSettledWithToast={threadActions.setThreadSettledWithToast}
        setThreadSnoozedUntil={threadActions.setThreadSnoozedUntil}
        toggleThreadPinned={threadActions.toggleThreadPinned}
        archiveThreadWithUndo={threadActions.archiveThreadWithUndo}
        markThreadVisited={markThreadVisited}
        openRenameThreadDialog={threadLifecycle.openRenameThreadDialog}
        handleThreadRenamePointerUp={threadLifecycle.handleThreadRenamePointerUp}
        handleThreadContextMenu={contextMenus.handleThreadContextMenu}
        prByThreadId={derivations.prByThreadId}
        activityThreadJumpLabelByThreadId={jumpHints.activityThreadJumpLabelByThreadId}
        handleWorkspaceActivityVisibleThreadIdsChange={
          derivations.handleWorkspaceActivityVisibleThreadIdsChange
        }
        setActivityOffscreenIds={uiState.setActivityOffscreenIds}
        renderThreadHoverCardPopup={rowRenderers.renderThreadHoverCardPopup}
        handlePrimaryNewThread={projectActions.handlePrimaryNewThread}
        handleStartAddProject={projectActions.handleStartAddProject}
        showRailSpacesPanel={derivations.showRailSpacesPanel}
        renderRailSpacesPanel={rowRenderers.renderRailSpacesPanel}
        spaces={spaces}
        activeSpaceId={activeSpaceId}
        spaceActivityById={derivations.spaceActivityById}
        voidSpace={spacesController.voidSpace}
        handleSelectSpace={spacesController.handleSelectSpace}
        openSpaceCreator={spacesController.openSpaceCreator}
        openSpaceEditor={spacesController.openSpaceEditor}
        handleDeleteSpace={spacesController.handleDeleteSpace}
        handleReorderSpaces={spacesController.handleReorderSpaces}
        handleRenameSpace={spacesController.handleRenameSpace}
        openVoidEditor={spacesController.openVoidEditor}
        handleRenameVoid={spacesController.handleRenameVoid}
        resetVoidSpace={spacesController.resetVoidSpace}
        handleMoveProjectToSpace={spacesController.handleMoveProjectToSpace}
        jumpShortcutLabelForSpaceTab={jumpShortcutLabelForSpaceTab}
        workspaceProjects={derivations.workspaceProjects}
        allProjectsExpanded={derivations.allProjectsExpanded}
        focusedProjectId={focusedProjectId}
        handleToggleProjects={projectActions.handleToggleProjects}
        unreadSidebarThreads={derivations.unreadSidebarThreads}
        appSettings={appSettings}
        updateSettings={updateSettings}
        isManualProjectSorting={appSettings.sidebarProjectSortOrder === "manual"}
        projectDnDSensors={projectActions.projectDnDSensors}
        projectCollisionDetection={projectActions.projectCollisionDetection}
        handleProjectDragStart={projectActions.handleProjectDragStart}
        handleProjectDragEnd={projectActions.handleProjectDragEnd}
        handleProjectDragCancel={projectActions.handleProjectDragCancel}
        projectById={projectById}
        standardProjectSidebarDataById={derivations.standardProjectSidebarDataById}
        projectCwdById={derivations.projectCwdById}
        draggingProjectKey={projectActions.draggingProjectKey}
        renderWorkspaceProject={rowRenderers.renderWorkspaceProject}
        projectEmptyState={derivations.projectEmptyState}
        activeSpace={spacesController.activeSpace}
        allStandardProjectsBase={derivations.allStandardProjectsBase}
        openSpaceProjectPicker={spacesController.openSpaceProjectPicker}
        showProjectTree={derivations.showProjectTree}
        snoozedSidebarThreads={derivations.snoozedSidebarThreads}
        renderSnoozedThreadRow={rowRenderers.renderSnoozedThreadRow}
        setClassicSnoozedVisibleThreadIds={uiState.setClassicSnoozedVisibleThreadIds}
        chatsSectionVisible={chatsSectionVisible}
        chatSectionExpanded={uiState.chatSectionExpanded}
        setChatSectionExpanded={uiState.setChatSectionExpanded}
        handleCreateHomeChat={projectActions.handleCreateHomeChat}
        newChatShortcutLabel={newChatShortcutLabel}
        mergedChatRows={derivations.mergedChatRows}
        renderedChatEntries={derivations.renderedChatEntries}
        visibleThreadJumpLabelByKey={jumpHints.visibleThreadJumpLabelByKey}
        renderRemoteThreadHoverCard={rowRenderers.renderRemoteThreadHoverCard}
        visibleChatThreadIds={derivations.visibleChatThreadIds}
        canShowMoreChatThreads={derivations.canShowMoreChatThreads}
        canShowLessChatThreads={derivations.canShowLessChatThreads}
        chatThreadListEffectiveExtraPages={derivations.chatThreadListEffectiveExtraPages}
        setChatThreadListExtraPages={uiState.setChatThreadListExtraPages}
        showDebugFeatureFlagsMenu={showDebugFeatureFlagsMenu}
      />
      <SidebarDialogs
        navigate={navigate}
        homeDir={homeDir}
        chatWorkspaceRoot={chatWorkspaceRoot}
        studioWorkspaceRoot={studioWorkspaceRoot}
        groupsWorkspaceRoot={groupsWorkspaceRoot}
        projectById={projectById}
        allStandardProjectsBase={derivations.allStandardProjectsBase}
        spaces={spaces}
        activeSpaceId={activeSpaceId}
        voidSpace={spacesController.voidSpace}
        githubProvisioningAvailable={githubProvisioningAvailable}
        createProjectDialogOpen={createProjectDialogOpen}
        setCreateProjectDialogOpen={setCreateProjectDialogOpen}
        createProjectSpaceId={createProjectSpaceId}
        setCreateProjectSpaceId={setCreateProjectSpaceId}
        handleCreateProjectSubmit={projectActions.handleCreateProjectSubmit}
        spaceEditorOpen={spacesController.spaceEditorOpen}
        spaceEditorMode={spacesController.spaceEditorMode}
        spaceEditorInitialValue={spacesController.spaceEditorInitialValue}
        spaceEditorExistingNames={spacesController.spaceEditorExistingNames}
        closeSpaceEditor={spacesController.closeSpaceEditor}
        handleSpaceEditorSubmit={spacesController.handleSpaceEditorSubmit}
        spaceProjectPickerTarget={spacesController.spaceProjectPickerTarget}
        closeSpaceProjectPicker={spacesController.closeSpaceProjectPicker}
        handleBulkMoveProjects={spacesController.handleBulkMoveProjects}
        projectContextMenuState={projectContextMenuState}
        setProjectContextMenuState={setProjectContextMenuState}
        projectContextMenuProject={contextMenus.projectContextMenuProject}
        projectContextMenuAnchor={contextMenus.projectContextMenuAnchor}
        projectContextMenuIsRunning={contextMenus.projectContextMenuIsRunning}
        projectContextMenuHasOpenServer={contextMenus.projectContextMenuHasOpenServer}
        projectContextMenuIsPinned={contextMenus.projectContextMenuIsPinned}
        projectContextMenuHasArchivableThreads={contextMenus.projectContextMenuHasArchivableThreads}
        projectContextMenuHasAnyThreads={contextMenus.projectContextMenuHasAnyThreads}
        pinnedProjectAgentIdSet={derivations.pinnedProjectAgentIdSet}
        summaryFor={summaryFor}
        handleProjectContextMenuAction={contextMenus.handleProjectContextMenuAction}
        handleCloseProjectContextMenu={contextMenus.handleCloseProjectContextMenu}
        handleMoveProjectToSpace={spacesController.handleMoveProjectToSpace}
        openSpaceCreator={spacesController.openSpaceCreator}
        navCustomizeMenuPosition={navCustomizeMenuPosition}
        setNavCustomizeMenuPosition={setNavCustomizeMenuPosition}
        navCustomizeMenuAnchor={contextMenus.navCustomizeMenuAnchor}
        setIsCustomizingNav={setIsCustomizingNav}
        projectRunDialogProjectId={projectRunController.projectRunDialogProjectId}
        projectRunDialogProject={projectRunController.projectRunDialogProject}
        projectRunDialogExistingRun={projectRunController.projectRunDialogExistingRun}
        projectRunDialogCommandDraft={projectRunController.projectRunDialogCommandDraft}
        setProjectRunDialogCommandDraft={projectRunController.setProjectRunDialogCommandDraft}
        projectRunDialogCommandIsValid={projectRunController.projectRunDialogCommandIsValid}
        closeProjectRunDialog={projectRunController.closeProjectRunDialog}
        handleConfirmProjectRun={projectRunController.handleConfirmProjectRun}
        snoozeDialogThreadId={snoozeDialogThreadId}
        snoozeDialogMounted={snoozeDialogMounted}
        setSnoozeDialogThreadId={setSnoozeDialogThreadId}
        snoozeThread={threadActions.snoozeThread}
        sidebarThreadSummaryById={sidebarThreadSummaryById}
        renameDialogThreadId={renameDialogThreadId}
        setRenameDialogThreadId={setRenameDialogThreadId}
        commitRename={threadLifecycle.commitRename}
        relocateProjectDialogProject={relocateProjectDialogProject}
        setRelocateProjectDialogId={setRelocateProjectDialogId}
        editProjectDialog={editProjectDialog}
        setEditProjectDialog={setEditProjectDialog}
        editProjectDialogProject={editProjectDialogProject}
        handleEditProjectSave={projectActions.handleEditProjectSave}
        projectAgentDialogState={projectAgentDialogState}
        setProjectAgentDialogState={setProjectAgentDialogState}
        projectAgentDialogProject={projectAgentDialogProject}
        postGroupPickupMessage={threadLifecycle.postGroupPickupMessage}
        openNewCoordinator={threadLifecycle.openNewCoordinator}
        searchPaletteOpen={searchPaletteOpen}
        setSearchPaletteOpen={setSearchPaletteOpen}
        searchPaletteMode={searchPaletteMode}
        setSearchPaletteMode={setSearchPaletteMode}
        searchPaletteAllActions={railAndSearch.searchPaletteAllActions}
        searchPaletteProjects={railAndSearch.searchPaletteProjects}
        handleCreatePaletteChat={projectActions.handleCreatePaletteChat}
        handlePrimaryNewThread={projectActions.handlePrimaryNewThread}
        addProjectFromPath={projectActions.addProjectFromPath}
        openFeedbackDialog={openFeedbackDialog}
        handleOpenProjectFromSearch={projectActions.handleOpenProjectFromSearch}
        sidebarProviderInstances={sidebarProviderInstances}
        handleImportThread={threadLifecycle.handleImportThread}
        activateThreadFromSidebarIntent={activateThreadFromSidebarIntent}
      />
    </>
  );
}
