import { type ProjectAgentSummary, type ProjectId, type SpaceId, ThreadId } from "@qooqi/contracts";
import { type useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useTranslation } from "~/i18n";
import { checkoutKey } from "~/lib/projectCatalog/model";
import type { AppSettings } from "../appSettings";
import { buildRailSpacesSections, resolveRailShortcuts } from "../appRail.logic";
import type { LastThreadRoute } from "../chatRouteRestore";
import {
  agentCreatedAncestorIds,
  derivePinnedProjectIdsForSidebar,
  deriveSidebarProjectData,
  excludeHiddenProjectAgentCoordinatorThreads,
  filterSidebarThreadsBySpace,
  getPinnedThreadsForSidebar,
  getSidebarThreadIdsToPrewarm,
  getVisibleSidebarEntriesForPreview,
  groupAgentCreatedChildren,
  groupSidebarThreadFamilies,
  groupSidebarThreadsByProjectId,
  mergeGroupMemberThreadsIntoProjectBuckets,
  nestAgentCreatedThreadEntries,
  orderPinnedProjectsForSidebar,
  partitionSidebarThreadsByProjectIds,
  pruneProjectThreadListPagingForCollapsedProjects,
  resolveProjectEmptyState,
  resolveProjectStatusIndicator,
  resolveSettingsBackTarget,
  resolveSidebarRootThreadId,
  resolveSidebarThreadListPaging,
  shouldPrunePinnedThreads,
  sortProjectsForSidebar,
  sortThreadsForSidebar,
  type SettingsBackTarget,
  type SidebarDerivedProjectData,
  type SidebarProjectEntry,
  type SidebarView,
  type ThreadStatusPill,
} from "../components/Sidebar.logic";
import { normalizeSidebarProjectThreadListCwd } from "../components/Sidebar.uiState";
import {
  buildActivityViewModel,
  collectUnreadActivityThreads,
  hasActivityNeedingAttention,
  type ActivityPriorityTier,
} from "../components/SidebarActivityView.logic";
import { isGroupThreadRoute } from "../components/SidebarGroupsSurface.logic";
import type { ThreadSortMenuProps } from "../components/SidebarSortMenu";
import {
  EMPTY_PROJECT_SIDEBAR_DATA,
  THREAD_PREVIEW_LIMIT,
  THREAD_PREVIEW_PAGE_SIZE,
} from "../components/SidebarThreadMeta";
import type { SpaceActivityTone } from "../components/SpaceSwitcher";
import type { DraftThreadState } from "../composerDraftStore";
import { isHomeChatContainerProject, prewarmHomeChatProject } from "../lib/chatProjects";
import { isGroupContainerProject } from "../lib/groupProjects";
import { executionKey, readExecutionContext } from "../lib/hosts/executionContext";
import { openWorkspacePath } from "../lib/hosts/workspaceCommands";
import { type WorkspaceSession } from "../lib/hosts/workspaceSessions";
import {
  deriveWorkspaceProjectThreadRows,
  mergeSidebarChats,
  mergeSidebarProjects,
  remoteSidebarProjects,
  workspaceActivityRows,
  workspaceThreadKey,
  type WorkspaceProjectEntry,
  type WorkspaceThreadEntry,
} from "../lib/hosts/workspaceSidebar";
import { isOrdinarySpaceProject } from "../lib/spaces";
import { type VoidSpacePresentation } from "../lib/spaceGrouping";
import { type StartContainerChatResult } from "../lib/startContainerChat";
import { withoutMateHubs, type MateProjectIds } from "../mates/mateHubs";
import { useRemoteProjectSpacesStore } from "../remoteProjectSpacesStore";
import type { SplitView, SplitViewId } from "../splitViewStore";
import { collectSnoozedThreadIds, isSidebarThreadVisible } from "../storeSelectors";
import { createThreadDetailPrewarmController } from "../threadDetailPrewarm";
import type { Project, SidebarThreadSummary, Space } from "../types";
import { useLocalStorage } from "./useLocalStorage";
import { useHeldSidebarThreadSortKeys, useIsPointerWithin } from "./useSidebarThreadOrderHold";
import { useThreadPullRequests } from "./useThreadPullRequests";

export interface UseSidebarDerivationsInput {
  readonly appSettings: AppSettings;
  readonly updateSettings: (patch: Partial<AppSettings>) => void;
  readonly projects: readonly Project[];
  readonly projectById: ReadonlyMap<ProjectId, Project>;
  readonly spaces: readonly Space[];
  readonly activeSpaceId: SpaceId | null;
  readonly voidSpace: VoidSpacePresentation;
  readonly homeDir: string | null;
  readonly chatWorkspaceRoot: string | null;
  readonly studioWorkspaceRoot: string | null;
  readonly groupsWorkspaceRoot: string | null;
  readonly threadsHydrated: boolean;
  readonly pathname: string;
  readonly activeWorkspaceSearch: string;
  readonly isOnSettings: boolean;
  readonly isOnGroupsRoute: boolean;
  readonly isOnAutomations: boolean;
  readonly isOnMates: boolean;
  readonly railPanelView: "home" | "spaces";
  readonly railSpacesProjectId: ProjectId | null;
  readonly reconcileRailShell: (input: {
    pathname: string;
    onStudioSurface: boolean;
    projectIds: ReadonlySet<ProjectId> | null;
  }) => void;
  readonly workspaceSessions: readonly WorkspaceSession[];
  readonly navigate: ReturnType<typeof useNavigate>;
  readonly splitViewsById: Record<SplitViewId, SplitView | undefined>;
  readonly routeThreadId: ThreadId | null;
  readonly routeActiveSidebarThreadId: ThreadId | null;
  readonly activeSidebarThreadId: ThreadId | null;
  readonly visualActiveSidebarThreadId: ThreadId | null;
  readonly activeRouteProjectId: ProjectId | null;
  readonly activeRouteProject: Project | null;
  readonly ordinarySpaceProjects: readonly Project[];
  readonly sidebarThreads: readonly SidebarThreadSummary[];
  readonly displaySidebarThreads: readonly SidebarThreadSummary[];
  readonly sidebarTreeThreads: readonly SidebarThreadSummary[];
  readonly sidebarThreadSummaryById: Record<string, SidebarThreadSummary>;
  readonly groupProjectIdSet: ReadonlySet<ProjectId>;
  readonly groupSidebarThreads: readonly SidebarThreadSummary[];
  readonly visibleNonGroupSidebarThreads: readonly SidebarThreadSummary[];
  readonly activityNonGroupSidebarThreads: readonly SidebarThreadSummary[];
  readonly summariesByProjectId: ReadonlyMap<ProjectId, ProjectAgentSummary>;
  readonly coordinatorThreadIds: ReadonlySet<string>;
  readonly mateProjectIds: MateProjectIds;
  readonly draftThreadsByThreadId: Record<string, DraftThreadState>;
  readonly pinnedThreadIds: readonly ThreadId[];
  readonly pinnedThreadIdSet: ReadonlySet<ThreadId>;
  readonly settledOverrideByThreadId: ReadonlyMap<ThreadId, boolean>;
  readonly persistedPinnedProjectIds: readonly ProjectId[];
  readonly optimisticPinnedStateByProjectId: ReadonlyMap<ProjectId, boolean>;
  readonly prunePinnedProjects: (validProjectIds: readonly ProjectId[]) => void;
  readonly pinnedProjectAgentIds: readonly ProjectId[];
  readonly prunePinnedProjectAgents: (validProjectIds: readonly ProjectId[]) => void;
  readonly createProjectDialogOpen: boolean;
  readonly chatsSectionVisible: boolean;
  readonly threadListExtraPagesByProjectCwd: ReadonlyMap<string, number>;
  readonly setThreadListExtraPagesByProjectCwd: React.Dispatch<
    React.SetStateAction<ReadonlyMap<string, number>>
  >;
  readonly chatSectionExpanded: boolean;
  readonly chatThreadListExtraPages: number;
  readonly activityViewEnabled: boolean;
  readonly activityOffscreenIds: ReadonlySet<ThreadId>;
  readonly activityVisibleThreadIds: readonly ThreadId[];
  readonly classicSnoozedVisibleThreadIds: readonly ThreadId[];
  readonly lastThreadRoute: LastThreadRoute | null;
  readonly handleActivityVisibleThreadIdsChange: (threadIds: readonly ThreadId[]) => void;
  readonly resolveThreadStatusForSidebar: (thread: SidebarThreadSummary) => ThreadStatusPill | null;
  readonly resolveActivityPriorityTierForSidebar: (
    thread: SidebarThreadSummary,
  ) => ActivityPriorityTier | null;
  readonly handleNewChat: (options?: { fresh?: boolean }) => Promise<StartContainerChatResult>;
  readonly activateThreadFromSidebarIntent: (threadId: ThreadId) => void;
}

export function useSidebarDerivations(input: UseSidebarDerivationsInput) {
  const { t } = useTranslation();
  const {
    appSettings,
    updateSettings,
    projects,
    projectById,
    spaces,
    activeSpaceId,
    voidSpace,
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
    routeActiveSidebarThreadId,
    activeSidebarThreadId,
    visualActiveSidebarThreadId,
    activeRouteProjectId,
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
    pinnedThreadIds,
    pinnedThreadIdSet,
    settledOverrideByThreadId,
    persistedPinnedProjectIds,
    optimisticPinnedStateByProjectId,
    prunePinnedProjects,
    pinnedProjectAgentIds,
    prunePinnedProjectAgents,
    createProjectDialogOpen,
    chatsSectionVisible,
    threadListExtraPagesByProjectCwd,
    setThreadListExtraPagesByProjectCwd,
    chatSectionExpanded,
    chatThreadListExtraPages,
    activityViewEnabled,
    activityOffscreenIds,
    activityVisibleThreadIds,
    classicSnoozedVisibleThreadIds,
    lastThreadRoute,
    handleActivityVisibleThreadIdsChange,
    resolveThreadStatusForSidebar,
    resolveActivityPriorityTierForSidebar,
    handleNewChat,
    activateThreadFromSidebarIntent,
  } = input;

  const hideAutomationRunThreads = !appSettings.showAutomationRunThreads;
  const nestChildThreads = appSettings.nestAgentCreatedThreads;
  const [collapsedChildParentIds, setCollapsedChildParentIds] = useState<ReadonlySet<ThreadId>>(
    () => new Set(),
  );
  const toggleChildParentCollapsed = useCallback((threadId: ThreadId) => {
    setCollapsedChildParentIds((previous) => {
      const next = new Set(previous);
      if (!next.delete(threadId)) next.add(threadId);
      return next;
    });
  }, []);

  const agentChildrenByThreadId = useMemo(
    () => (nestChildThreads ? groupAgentCreatedChildren(sidebarThreads) : null),
    [nestChildThreads, sidebarThreads],
  );
  const unfoldedForThreadIdRef = useRef<ThreadId | null>(null);
  useEffect(() => {
    const activeId = routeActiveSidebarThreadId;
    const alreadyUnfoldedForThisThread = !activeId || unfoldedForThreadIdRef.current === activeId;
    if (!nestChildThreads || alreadyUnfoldedForThisThread) {
      return;
    }
    if (!sidebarThreads.some((thread) => thread.id === activeId)) {
      return;
    }
    unfoldedForThreadIdRef.current = activeId;
    setCollapsedChildParentIds((previous) => {
      if (previous.size === 0) return previous;
      const ancestors = new Set(agentCreatedAncestorIds(activeId, sidebarThreads));
      return [...ancestors].some((id) => previous.has(id))
        ? new Set([...previous].filter((id) => !ancestors.has(id)))
        : previous;
    });
  }, [nestChildThreads, routeActiveSidebarThreadId, sidebarThreads]);

  const displaySidebarTreeThreads = useMemo(
    () => excludeHiddenProjectAgentCoordinatorThreads(sidebarTreeThreads, coordinatorThreadIds),
    [coordinatorThreadIds, sidebarTreeThreads],
  );
  const { nonGroupThreads: nonGroupSidebarTreeThreads, groupThreads: groupSidebarTreeThreads } =
    useMemo(
      () =>
        partitionSidebarThreadsByProjectIds(
          displaySidebarTreeThreads,
          groupProjectIdSet,
          summariesByProjectId,
          mateProjectIds,
        ),
      [displaySidebarTreeThreads, groupProjectIdSet, mateProjectIds, summariesByProjectId],
    );

  const hasUnreadActivity = useMemo(
    () =>
      hasActivityNeedingAttention(
        visibleNonGroupSidebarThreads,
        activeSidebarThreadId,
        resolveActivityPriorityTierForSidebar,
      ),
    [activeSidebarThreadId, resolveActivityPriorityTierForSidebar, visibleNonGroupSidebarThreads],
  );
  const unreadSidebarThreads = useMemo(
    () => collectUnreadActivityThreads(visibleNonGroupSidebarThreads),
    [visibleNonGroupSidebarThreads],
  );

  const snoozedSidebarThreads = useMemo(
    () =>
      buildActivityViewModel({
        threads: filterSidebarThreadsBySpace({
          threads: activityNonGroupSidebarThreads,
          projectById,
          spaceId: activeSpaceId,
          paths: { homeDir, chatWorkspaceRoot, studioWorkspaceRoot, groupsWorkspaceRoot },
        }),
        pinnedThreadIdSet,
      }).snoozed,
    [
      activeSpaceId,
      activityNonGroupSidebarThreads,
      chatWorkspaceRoot,
      groupsWorkspaceRoot,
      homeDir,
      pinnedThreadIdSet,
      projectById,
      studioWorkspaceRoot,
    ],
  );

  const remoteGroupActive = useMemo(() => {
    if (pathname !== "/remote") return false;
    const params = new URLSearchParams(activeWorkspaceSearch);
    const session = workspaceSessions.find(
      (entry) => entry.host.executionScope.environmentId === params.get("environment"),
    );
    const remotePath = params.get("path")?.split("?")[0];
    if (["/hubs", "/groups", "/studio"].includes(remotePath ?? "")) return true;
    const thread = session?.summary?.threads.find((entry) => `/${entry.id}` === remotePath);
    return (
      session?.summary?.projects.some(
        (project) => project.id === thread?.projectId && project.section === "studio",
      ) ?? false
    );
  }, [pathname, activeWorkspaceSearch, workspaceSessions]);

  // A hub worker's projectId points at its execution repo, so use the validated containers and member index; mate tasks open on Chats.
  const isOnGroups =
    remoteGroupActive ||
    isOnGroupsRoute ||
    isGroupThreadRoute({
      threadId: input.routeThreadId,
      projectId: activeRouteProjectId,
      groupProjectIds: groupProjectIdSet,
      summariesByProjectId,
      mateProjectIds,
    });

  useEffect(() => {
    reconcileRailShell({
      pathname,
      onStudioSurface: isOnGroups,
      projectIds: threadsHydrated ? new Set(projects.map((project) => project.id)) : null,
    });
  }, [isOnGroups, pathname, projects, reconcileRailShell, threadsHydrated]);

  const activeSpaceNonGroupSidebarTreeThreads = useMemo(
    () =>
      filterSidebarThreadsBySpace({
        threads: nonGroupSidebarTreeThreads,
        projectById,
        spaceId: activeSpaceId,
        paths: { homeDir, chatWorkspaceRoot, studioWorkspaceRoot, groupsWorkspaceRoot },
      }),
    [
      activeSpaceId,
      chatWorkspaceRoot,
      groupsWorkspaceRoot,
      homeDir,
      nonGroupSidebarTreeThreads,
      projectById,
      studioWorkspaceRoot,
    ],
  );
  const pinnedThreads = useMemo(
    () =>
      getPinnedThreadsForSidebar(
        isOnGroups ? groupSidebarTreeThreads : activeSpaceNonGroupSidebarTreeThreads,
        pinnedThreadIds,
      ),
    [activeSpaceNonGroupSidebarTreeThreads, isOnGroups, pinnedThreadIds, groupSidebarTreeThreads],
  );
  const visiblePinnedEntries = useMemo<SidebarProjectEntry[]>(() => {
    const pinnedEntry = (thread: SidebarThreadSummary): SidebarProjectEntry => ({
      kind: "thread",
      rowId: thread.id,
      thread,
    });
    if (!nestChildThreads || pinnedThreads.length === 0) {
      return pinnedThreads.map(pinnedEntry);
    }
    const pinned = new Set(pinnedThreadIds);
    const families = groupSidebarThreadFamiliesFromEntries(
      isOnGroups ? groupSidebarTreeThreads : activeSpaceNonGroupSidebarTreeThreads,
      collapsedChildParentIds,
      pinned,
    );
    const byRootId = new Map<ThreadId, SidebarProjectEntry[]>();
    for (const family of families) {
      const root = family[0];
      if (root && pinned.has(root.rowId)) {
        byRootId.set(root.rowId, family);
      }
    }
    return pinnedThreads.flatMap((thread) => byRootId.get(thread.id) ?? [pinnedEntry(thread)]);
  }, [
    activeSpaceNonGroupSidebarTreeThreads,
    collapsedChildParentIds,
    groupSidebarTreeThreads,
    isOnGroups,
    nestChildThreads,
    pinnedThreadIds,
    pinnedThreads,
  ]);

  const resolveBackTargetForThreads = useStableCallback(
    (threads: readonly SidebarThreadSummary[], extraAvailableThreadIds?: ReadonlySet<string>) => {
      const latestThread =
        sortThreadsForSidebar(threads, appSettings.sidebarThreadSortOrder, {
          attentionFirst: appSettings.sidebarThreadAttentionFirst,
        })[0] ?? null;
      const availableThreadIds = new Set<string>(threads.map((thread) => thread.id));
      if (extraAvailableThreadIds) {
        for (const threadId of extraAvailableThreadIds) {
          availableThreadIds.add(threadId);
        }
      }
      return resolveSettingsBackTarget({
        lastThreadRoute,
        availableThreadIds,
        availableSplitViewIds: new Set(
          Object.keys(splitViewsById).filter((splitViewId) => splitViewsById[splitViewId]),
        ),
        latestThreadId: latestThread?.id ?? null,
      });
    },
  );

  const groupDraftThreadIds = useMemo(() => {
    const draftThreadIds = new Set<string>();
    for (const [threadId, draft] of Object.entries(draftThreadsByThreadId)) {
      if (groupProjectIdSet.has(draft.projectId)) {
        draftThreadIds.add(threadId);
      }
    }
    return draftThreadIds;
  }, [draftThreadsByThreadId, groupProjectIdSet]);
  const nonGroupDraftThreadIds = useMemo(() => {
    const draftThreadIds = new Set<string>();
    for (const [threadId, draft] of Object.entries(draftThreadsByThreadId)) {
      if (!groupProjectIdSet.has(draft.projectId)) {
        draftThreadIds.add(threadId);
      }
    }
    return draftThreadIds;
  }, [draftThreadsByThreadId, groupProjectIdSet]);

  const activeGroupSidebarThreads = useMemo(
    () => groupSidebarThreads.filter((thread) => (thread.archivedAt ?? null) === null),
    [groupSidebarThreads],
  );
  const resolveBackToGroupsTarget = useStableCallback(() =>
    resolveBackTargetForThreads(activeGroupSidebarThreads, groupDraftThreadIds),
  );
  const resolveBackToThreadsTarget = useStableCallback(() =>
    resolveBackTargetForThreads(visibleNonGroupSidebarThreads, nonGroupDraftThreadIds),
  );

  const navigateToBackTarget = useCallback(
    (target: SettingsBackTarget) => {
      if (target.kind !== "thread") {
        return false;
      }
      startTransition(() => {
        void navigate({
          to: "/$threadId",
          params: { threadId: ThreadId.makeUnsafe(target.threadId) },
          search: () => ({
            splitViewId: target.splitViewId,
          }),
        });
      });
      return true;
    },
    [navigate],
  );

  // Settings can be reached from any segment or route, so remember the last active segment to keep back from bouncing across segments.
  const lastActiveSidebarSegmentRef = useRef<"groups" | "threads">("threads");
  useEffect(() => {
    if (isOnSettings) {
      return;
    }
    lastActiveSidebarSegmentRef.current = isOnGroups ? "groups" : "threads";
  }, [isOnSettings, isOnGroups]);

  const openGroupChatFallback = useCallback(() => {
    void navigate({ to: "/hubs" });
  }, [navigate]);

  const handleSidebarViewChange = useCallback(
    (view: SidebarView) => {
      if (view === "groups") {
        if (navigateToBackTarget(resolveBackToGroupsTarget())) {
          return;
        }
        openGroupChatFallback();
        return;
      }

      if (navigateToBackTarget(resolveBackToThreadsTarget())) {
        return;
      }

      void handleNewChat();
    },
    [
      handleNewChat,
      navigateToBackTarget,
      openGroupChatFallback,
      resolveBackToGroupsTarget,
      resolveBackToThreadsTarget,
    ],
  );

  // The /hubs route owns the hidden-section redirect; the sidebar must not bounce group threads opened from search, split view or a link.
  useEffect(() => {
    if (!threadsHydrated || !homeDir) {
      return;
    }
    prewarmHomeChatProject({ homeDir, chatWorkspaceRoot });
  }, [chatWorkspaceRoot, homeDir, threadsHydrated]);

  const sidebarThreadsByProjectId = useMemo(
    () => groupSidebarThreadsByProjectId(displaySidebarTreeThreads),
    [displaySidebarTreeThreads],
  );
  // Rows hold still while the pointer is over the list so an unread chat or one starting work never moves the row about to be clicked.
  const [sidebarContentElement, setSidebarContentElement] = useState<HTMLDivElement | null>(null);
  const isPointerOverSidebarContent = useIsPointerWithin(sidebarContentElement);
  const sidebarThreadAttentionFirst = appSettings.sidebarThreadAttentionFirst;
  const heldSidebarThreadSortKeys = useHeldSidebarThreadSortKeys({
    threads: displaySidebarTreeThreads,
    sortOrder: appSettings.sidebarThreadSortOrder,
    attentionFirst: sidebarThreadAttentionFirst,
    hold: isPointerOverSidebarContent,
  });
  const threadSortMenuProps = useMemo<ThreadSortMenuProps>(
    () => ({
      threadSortOrder: appSettings.sidebarThreadSortOrder,
      onThreadSortOrderChange: (sortOrder) => {
        updateSettings({ sidebarThreadSortOrder: sortOrder });
      },
      threadAttentionFirst: sidebarThreadAttentionFirst,
      onThreadAttentionFirstChange: (attentionFirst) => {
        updateSettings({ sidebarThreadAttentionFirst: attentionFirst });
      },
    }),
    [appSettings.sidebarThreadSortOrder, sidebarThreadAttentionFirst, updateSettings],
  );
  const sortedSidebarThreadsByProjectId = useMemo(() => {
    const byProjectId = new Map<ProjectId, SidebarThreadSummary[]>();
    for (const [projectId, projectThreads] of sidebarThreadsByProjectId) {
      byProjectId.set(
        projectId,
        sortThreadsForSidebar(projectThreads, appSettings.sidebarThreadSortOrder, {
          attentionFirst: sidebarThreadAttentionFirst,
          heldKeys: heldSidebarThreadSortKeys,
        }),
      );
    }
    return byProjectId;
  }, [
    appSettings.sidebarThreadSortOrder,
    heldSidebarThreadSortKeys,
    sidebarThreadAttentionFirst,
    sidebarThreadsByProjectId,
  ]);

  const savedRemoteProjectSpaces = useRemoteProjectSpacesStore((state) => state.spaceByCheckout);
  const remoteProjectSpaces = useMemo(() => {
    const spaceIds = new Set(spaces.map((space) => space.id));
    return new Map(
      Object.entries(savedRemoteProjectSpaces).map(
        ([key, spaceId]) =>
          [key, spaceId !== null && spaceIds.has(spaceId) ? spaceId : null] as const,
      ),
    );
  }, [spaces, savedRemoteProjectSpaces]);
  const remotePinnedThreads = useMemo<WorkspaceThreadEntry[]>(() => {
    return workspaceSessions.flatMap((session) => {
      const environmentId = session.host.executionScope.environmentId;
      const sectionByProjectId = new Map(
        session.summary?.projects.map((project) => [project.id, project.section] as const),
      );
      return (session.summary?.threads ?? []).flatMap((thread) => {
        const section = sectionByProjectId.get(thread.projectId);
        if (
          thread.archivedAt ||
          thread.parentThreadId ||
          !thread.isPinned ||
          (isOnGroups
            ? section !== "studio"
            : section === undefined ||
              section === "studio" ||
              (remoteProjectSpaces.get(
                checkoutKey({ environmentId, projectId: thread.projectId }),
              ) ?? null) !== activeSpaceId)
        )
          return [];
        return [
          {
            key: workspaceThreadKey(session.host.executionScope.environmentId, thread.id),
            thread,
            session,
          },
        ];
      });
    });
  }, [activeSpaceId, isOnGroups, remoteProjectSpaces, workspaceSessions]);
  const localEnvironmentId = readExecutionContext()?.controller.environmentId ?? "local";
  const [workspaceProjectOrder, setWorkspaceProjectOrder] = useLocalStorage(
    executionKey("sidebar-project-order:v1"),
    [] as readonly string[],
    Schema.Array(Schema.String),
  );
  const [collapsedWorkspaceProjects, setCollapsedWorkspaceProjects] = useLocalStorage(
    executionKey("sidebar-collapsed-projects:v1"),
    [] as readonly string[],
    Schema.Array(Schema.String),
  );
  const collapsedWorkspaceProjectKeys = useMemo(
    () => new Set(collapsedWorkspaceProjects),
    [collapsedWorkspaceProjects],
  );
  const [workspaceProjectExtraPages, setWorkspaceProjectExtraPages] = useState<
    ReadonlyMap<string, number>
  >(() => new Map());
  const remoteProjects = useMemo(
    () => remoteSidebarProjects(workspaceSessions, "projects", remoteProjectSpaces),
    [remoteProjectSpaces, workspaceSessions],
  );
  const remoteProjectsBySpace = useMemo(() => {
    const projectsBySpace = new Map<SpaceId | null, WorkspaceProjectEntry[]>();
    for (const entry of remoteProjects) {
      const spaceId = remoteProjectSpaces.get(entry.key) ?? null;
      const entries = projectsBySpace.get(spaceId);
      if (entries) entries.push(entry);
      else projectsBySpace.set(spaceId, [entry]);
    }
    return projectsBySpace;
  }, [remoteProjects, remoteProjectSpaces]);
  const remoteGroupProjects = useMemo(
    () => remoteSidebarProjects(workspaceSessions, "studio"),
    [workspaceSessions],
  );
  const sortedProjects = useMemo(
    () =>
      sortProjectsForSidebar(projects, displaySidebarThreads, appSettings.sidebarProjectSortOrder),
    [appSettings.sidebarProjectSortOrder, displaySidebarThreads, projects],
  );
  const chatProjects = useMemo(
    () =>
      sortedProjects.filter((project) =>
        isHomeChatContainerProject(project, { homeDir, chatWorkspaceRoot }),
      ),
    [chatWorkspaceRoot, homeDir, sortedProjects],
  );
  const groupProjects = useMemo(
    () =>
      withoutMateHubs(
        sortedProjects.filter((project) =>
          isGroupContainerProject(project, {
            homeDir,
            chatWorkspaceRoot,
            studioWorkspaceRoot,
            groupsWorkspaceRoot,
          }),
        ),
        mateProjectIds,
      ),
    [
      mateProjectIds,
      chatWorkspaceRoot,
      groupsWorkspaceRoot,
      homeDir,
      sortedProjects,
      studioWorkspaceRoot,
    ],
  );
  const showRailAutomationsPanel = isOnAutomations;
  const showRailMatesPanel = isOnMates;
  const showRailSpacesPanel =
    railPanelView === "spaces" && !isOnGroups && !isOnSettings && !activityViewEnabled;
  const showProjectTree =
    !isOnSettings &&
    !showRailAutomationsPanel &&
    !showRailMatesPanel &&
    !isOnGroups &&
    !activityViewEnabled &&
    !showRailSpacesPanel;

  const visibleChatThreads = useMemo(() => {
    if (!showProjectTree || !chatsSectionVisible || !chatSectionExpanded) {
      return [];
    }
    if (chatProjects.length === 1) {
      return sortedSidebarThreadsByProjectId.get(chatProjects[0]!.id) ?? [];
    }
    return sortThreadsForSidebar(
      chatProjects.flatMap((project) => sortedSidebarThreadsByProjectId.get(project.id) ?? []),
      appSettings.sidebarThreadSortOrder,
      { attentionFirst: sidebarThreadAttentionFirst, heldKeys: heldSidebarThreadSortKeys },
    );
  }, [
    appSettings.sidebarThreadSortOrder,
    chatSectionExpanded,
    showProjectTree,
    chatsSectionVisible,
    chatProjects,
    heldSidebarThreadSortKeys,
    sidebarThreadAttentionFirst,
    sortedSidebarThreadsByProjectId,
  ]);
  const visibleChatThreadIds = useMemo(
    () => visibleChatThreads.map((thread) => thread.id),
    [visibleChatThreads],
  );
  const selectedByEnvironment = useMemo(() => {
    const selected = new Map<string, ThreadId>();
    const params = new URLSearchParams(activeWorkspaceSearch);
    const environmentId = params.get("environment");
    const remotePath = params.get("path")?.split("?")[0];
    if (
      pathname === "/remote" &&
      environmentId &&
      remotePath?.startsWith("/") &&
      remotePath.length > 1
    ) {
      const hostThreads =
        workspaceSessions.find(
          (session) => session.host.executionScope.environmentId === environmentId,
        )?.summary?.threads ?? [];
      const rootId = resolveSidebarRootThreadId(
        ThreadId.makeUnsafe(remotePath.slice(1)),
        Object.fromEntries(hostThreads.map((thread) => [thread.id, thread])),
      );
      if (rootId) selected.set(environmentId, rootId);
    } else if (routeActiveSidebarThreadId) {
      selected.set(localEnvironmentId, routeActiveSidebarThreadId);
    }
    return selected;
  }, [
    activeWorkspaceSearch,
    pathname,
    routeActiveSidebarThreadId,
    localEnvironmentId,
    workspaceSessions,
  ]);
  const mergedChatRows = useMemo(
    () =>
      mergeSidebarChats({
        localEnvironmentId,
        threads: visibleChatThreads,
        sessions: workspaceSessions,
        section: "chats",
        sortOrder: appSettings.sidebarThreadSortOrder,
        sortOptions: {
          attentionFirst: sidebarThreadAttentionFirst,
          heldKeys: heldSidebarThreadSortKeys,
        },
      }),
    [
      localEnvironmentId,
      visibleChatThreads,
      workspaceSessions,
      appSettings.sidebarThreadSortOrder,
      sidebarThreadAttentionFirst,
      heldSidebarThreadSortKeys,
    ],
  );
  const visibleChatPreviewEntries = useMemo(
    () =>
      mergedChatRows.map((entry) => ({
        rowId: entry.key,
        row: {
          thread: entry.thread,
          workspaceEntry: entry,
        },
      })),
    [mergedChatRows],
  );
  const remoteActiveThreadKey = useMemo(() => {
    if (pathname !== "/remote") return undefined;
    const environmentId = new URLSearchParams(activeWorkspaceSearch).get("environment");
    const threadId = environmentId ? selectedByEnvironment.get(environmentId) : undefined;
    return environmentId && threadId ? workspaceThreadKey(environmentId, threadId) : undefined;
  }, [pathname, activeWorkspaceSearch, selectedByEnvironment]);
  const activeChatPreviewEntryId =
    pathname === "/remote"
      ? remoteActiveThreadKey
      : routeActiveSidebarThreadId
        ? workspaceThreadKey(localEnvironmentId, routeActiveSidebarThreadId)
        : undefined;
  const chatPaging = resolveSidebarThreadListPaging({
    totalCount: visibleChatPreviewEntries.length,
    baseLimit: THREAD_PREVIEW_LIMIT,
    pageSize: THREAD_PREVIEW_PAGE_SIZE,
    requestedExtraPages: chatThreadListExtraPages,
  });
  const { visibleEntries: renderedChatEntries } = useMemo(
    () =>
      getVisibleSidebarEntriesForPreview({
        entries: visibleChatPreviewEntries,
        activeEntryId: activeChatPreviewEntryId,
        previewLimit: chatPaging.previewLimit,
      }),
    [visibleChatPreviewEntries, activeChatPreviewEntryId, chatPaging.previewLimit],
  );
  const canShowMoreChatThreads =
    chatPaging.canShowMore && renderedChatEntries.length < visibleChatPreviewEntries.length;
  const canShowLessChatThreads = chatPaging.canShowLess;
  const chatThreadListEffectiveExtraPages = chatPaging.effectiveExtraPages;

  const workspaceActivity = useMemo(
    () => workspaceActivityRows(workspaceSessions),
    [workspaceSessions],
  );
  const activitySettledOverrideByThreadId = useMemo(
    () =>
      workspaceActivity.settledOverrideByThreadId.size === 0
        ? settledOverrideByThreadId
        : new Map([...settledOverrideByThreadId, ...workspaceActivity.settledOverrideByThreadId]),
    [settledOverrideByThreadId, workspaceActivity],
  );
  const activityPinnedThreadIdSet = useMemo(
    () =>
      new Set([
        ...pinnedThreadIdSet,
        ...[...workspaceActivity.remoteById]
          .filter(([, entry]) => entry.thread.isPinned)
          .map(([id]) => id),
      ]),
    [pinnedThreadIdSet, workspaceActivity],
  );
  const activityThreads = useMemo(
    () => [
      ...activityNonGroupSidebarThreads,
      ...workspaceActivity.threads.filter((thread) =>
        isSidebarThreadVisible(thread, { hideAutomationRunThreads, includeSnoozed: true }),
      ),
    ],
    [activityNonGroupSidebarThreads, workspaceActivity, hideAutomationRunThreads],
  );
  const activityProjectById = useMemo(
    () => new Map([...projectById, ...workspaceActivity.projectById]),
    [projectById, workspaceActivity],
  );
  const workspaceActivityThreadById = useMemo(
    () =>
      Object.fromEntries(workspaceActivity.threads.map((thread) => [thread.id, thread] as const)),
    [workspaceActivity],
  );
  const externalActivityRows = useMemo(
    () =>
      new Map(
        [...workspaceActivity.remoteById].map(([id, entry]) => [
          id,
          {
            entry,
            hostName: entry.session!.host.hostName,
            status: entry.thread.status,
            onOpen: () => openWorkspacePath(entry.session!, `/${entry.thread.id}`),
          },
        ]),
      ),
    [workspaceActivity],
  );
  const handleWorkspaceActivityVisibleThreadIdsChange = useCallback(
    (ids: readonly ThreadId[]) => handleActivityVisibleThreadIdsChange(ids),
    [handleActivityVisibleThreadIdsChange],
  );
  const activityActiveThreadId = useMemo(() => {
    if (pathname !== "/remote") return activeSidebarThreadId;
    const params = new URLSearchParams(activeWorkspaceSearch);
    const environment = params.get("environment");
    const path = params.get("path")?.split("?")[0];
    if (!environment || !path?.startsWith("/")) return null;
    const id = ThreadId.makeUnsafe(`workspace:${workspaceThreadKey(environment, path.slice(1))}`);
    return workspaceActivity.remoteById.has(id) ? id : null;
  }, [pathname, activeSidebarThreadId, activeWorkspaceSearch, workspaceActivity]);
  const activityChildThreadNesting = useMemo(
    () =>
      nestChildThreads
        ? {
            collapsedParentIds: collapsedChildParentIds,
            onToggleCollapsed: toggleChildParentCollapsed,
          }
        : null,
    [collapsedChildParentIds, nestChildThreads, toggleChildParentCollapsed],
  );
  const activityVisualActiveThreadId = resolveSidebarRootThreadId(
    activityActiveThreadId,
    pathname === "/remote" ? workspaceActivityThreadById : sidebarThreadSummaryById,
  );

  const allStandardProjectsBase = useMemo(
    () =>
      sortedProjects.filter((project) =>
        isOrdinarySpaceProject(project, {
          homeDir,
          chatWorkspaceRoot,
          studioWorkspaceRoot,
          groupsWorkspaceRoot,
        }),
      ),
    [chatWorkspaceRoot, groupsWorkspaceRoot, homeDir, sortedProjects, studioWorkspaceRoot],
  );
  const statusThreadsByProjectId = useMemo(() => {
    const snoozedIds = collectSnoozedThreadIds(displaySidebarThreads);
    return groupSidebarThreadsByProjectId(
      displaySidebarThreads.filter(
        (thread) =>
          thread.archivedAt == null &&
          !snoozedIds.has(thread.id) &&
          isSidebarThreadVisible(thread, { hideAutomationRunThreads, includeSubagents: true }),
      ),
    );
  }, [displaySidebarThreads, hideAutomationRunThreads]);
  const spaceActivityById = useMemo(() => {
    if (!showProjectTree) return new Map<SpaceId | null, SpaceActivityTone>();
    const priority: Record<SpaceActivityTone, number> = {
      attention: 3,
      running: 2,
      completed: 1,
    };
    const activity = new Map<SpaceId | null, SpaceActivityTone>();
    for (const project of allStandardProjectsBase) {
      const status = resolveProjectStatusIndicator(
        (statusThreadsByProjectId.get(project.id) ?? []).map(resolveThreadStatusForSidebar),
      );
      if (!status) continue;
      const tone: SpaceActivityTone =
        status.label === "Working" ||
        status.label === "Connecting" ||
        status.label === "In Background" ||
        status.label === "Preparing worktree"
          ? "running"
          : status.label === "Completed"
            ? "completed"
            : "attention";
      const projectSpaceId = project.spaceId ?? null;
      const current = activity.get(projectSpaceId);
      if (!current || priority[tone] > priority[current]) {
        activity.set(projectSpaceId, tone);
      }
    }
    return activity;
  }, [
    showProjectTree,
    allStandardProjectsBase,
    resolveThreadStatusForSidebar,
    statusThreadsByProjectId,
  ]);
  const standardProjectsBase = useMemo(
    () => allStandardProjectsBase.filter((project) => (project.spaceId ?? null) === activeSpaceId),
    [activeSpaceId, allStandardProjectsBase],
  );
  const pinnedProjectIds = useMemo(
    () =>
      derivePinnedProjectIdsForSidebar({
        projects: standardProjectsBase,
        persistedPinnedProjectIds,
        optimisticPinnedStateByProjectId,
      }),
    [optimisticPinnedStateByProjectId, persistedPinnedProjectIds, standardProjectsBase],
  );
  const pinnedProjectIdSet = useMemo(() => new Set(pinnedProjectIds), [pinnedProjectIds]);
  const pinnedProjectAgentIdSet = useMemo(
    () => new Set(pinnedProjectAgentIds),
    [pinnedProjectAgentIds],
  );
  const standardProjects = useMemo(
    () => orderPinnedProjectsForSidebar(standardProjectsBase, pinnedProjectIds),
    [pinnedProjectIds, standardProjectsBase],
  );
  const projectSortThreads =
    appSettings.sidebarProjectSortOrder === "manual" ? null : sidebarThreads;
  const workspaceProjects = useMemo(
    () =>
      mergeSidebarProjects({
        localEnvironmentId,
        projects: standardProjects.map((project) => ({
          ...project,
          isPinned: pinnedProjectIdSet.has(project.id),
        })),
        threads: projectSortThreads ?? [],
        remote: remoteProjectsBySpace.get(activeSpaceId) ?? [],
        sortOrder: appSettings.sidebarProjectSortOrder,
        preferredOrder: workspaceProjectOrder,
      }),
    [
      localEnvironmentId,
      standardProjects,
      pinnedProjectIdSet,
      projectSortThreads,
      activeSpaceId,
      remoteProjectsBySpace,
      appSettings.sidebarProjectSortOrder,
      workspaceProjectOrder,
    ],
  );
  const toggleWorkspaceProject = useCallback(
    (key: string) =>
      setCollapsedWorkspaceProjects((previous) =>
        previous.includes(key) ? previous.filter((item) => item !== key) : [...previous, key],
      ),
    [setCollapsedWorkspaceProjects],
  );
  const projectEmptyState = resolveProjectEmptyState({
    projectCount: workspaceProjects.length,
    shouldShowProjectPathEntry: createProjectDialogOpen,
    threadsHydrated,
  });
  const standardProjectSidebarDataById = useMemo<
    ReadonlyMap<ProjectId, SidebarDerivedProjectData>
  >(() => {
    if (!showProjectTree) return new Map<ProjectId, SidebarDerivedProjectData>();
    return deriveSidebarProjectData({
      projects: standardProjects,
      sortedSidebarThreadsByProjectId,
      pinnedThreadIds,
      threadListExtraPagesByProjectCwd,
      normalizeProjectCwd: normalizeSidebarProjectThreadListCwd,
      activeSidebarThreadId: routeActiveSidebarThreadId ?? undefined,
      previewLimit: THREAD_PREVIEW_LIMIT,
      previewPageSize: THREAD_PREVIEW_PAGE_SIZE,
      statusThreadsByProjectId,
      resolveThreadStatus: resolveThreadStatusForSidebar,
      nestChildThreads,
      collapsedChildParentIds,
    });
  }, [
    showProjectTree,
    nestChildThreads,
    collapsedChildParentIds,
    routeActiveSidebarThreadId,
    threadListExtraPagesByProjectCwd,
    pinnedThreadIds,
    sortedSidebarThreadsByProjectId,
    standardProjects,
    resolveThreadStatusForSidebar,
    statusThreadsByProjectId,
  ]);

  const sidebarThreadSortOrder = appSettings.sidebarThreadSortOrder;
  const groupMemberThreadIdsByProjectId = useMemo(() => {
    const memberThreadIdsByProjectId = new Map<ProjectId, ReadonlySet<ThreadId>>();
    for (const project of groupProjects) {
      const memberIds = summariesByProjectId.get(project.id)?.memberThreadIds;
      if (memberIds && memberIds.length > 0) {
        memberThreadIdsByProjectId.set(project.id, new Set(memberIds));
      }
    }
    return memberThreadIdsByProjectId;
  }, [groupProjects, summariesByProjectId]);
  const groupScopedStatusThreadsByProjectId = useMemo(() => {
    if (!isOnGroups) return statusThreadsByProjectId;
    const statusThreads = [...statusThreadsByProjectId.values()].flat();
    return mergeGroupMemberThreadsIntoProjectBuckets({
      sortedSidebarThreadsByProjectId: statusThreadsByProjectId,
      threads: statusThreads,
      memberThreadIdsByProjectId: groupMemberThreadIdsByProjectId,
      includeSubagentDescendants: true,
      sortThreads: (threads) => threads,
    });
  }, [groupMemberThreadIdsByProjectId, isOnGroups, statusThreadsByProjectId]);
  const groupScopedSortedSidebarThreadsByProjectId = useMemo(() => {
    if (!isOnGroups) return sortedSidebarThreadsByProjectId;
    return mergeGroupMemberThreadsIntoProjectBuckets({
      sortedSidebarThreadsByProjectId,
      threads: displaySidebarTreeThreads,
      memberThreadIdsByProjectId: groupMemberThreadIdsByProjectId,
      sortThreads: (threads) =>
        sortThreadsForSidebar(threads, sidebarThreadSortOrder, {
          attentionFirst: sidebarThreadAttentionFirst,
          heldKeys: heldSidebarThreadSortKeys,
        }),
    });
  }, [
    displaySidebarTreeThreads,
    groupMemberThreadIdsByProjectId,
    heldSidebarThreadSortKeys,
    isOnGroups,
    sidebarThreadAttentionFirst,
    sidebarThreadSortOrder,
    sortedSidebarThreadsByProjectId,
  ]);
  const groupProjectSidebarDataById = useMemo<
    ReadonlyMap<ProjectId, SidebarDerivedProjectData>
  >(() => {
    if (!isOnGroups) {
      return EMPTY_PROJECT_SIDEBAR_DATA;
    }
    return deriveSidebarProjectData({
      projects: groupProjects,
      sortedSidebarThreadsByProjectId: groupScopedSortedSidebarThreadsByProjectId,
      pinnedThreadIds,
      threadListExtraPagesByProjectCwd,
      normalizeProjectCwd: normalizeSidebarProjectThreadListCwd,
      activeSidebarThreadId: routeActiveSidebarThreadId ?? undefined,
      previewLimit: THREAD_PREVIEW_LIMIT,
      previewPageSize: THREAD_PREVIEW_PAGE_SIZE,
      statusThreadsByProjectId: groupScopedStatusThreadsByProjectId,
      resolveThreadStatus: resolveThreadStatusForSidebar,
      nestChildThreads,
      collapsedChildParentIds,
    });
  }, [
    nestChildThreads,
    collapsedChildParentIds,
    routeActiveSidebarThreadId,
    isOnGroups,
    threadListExtraPagesByProjectCwd,
    pinnedThreadIds,
    groupScopedSortedSidebarThreadsByProjectId,
    groupProjects,
    resolveThreadStatusForSidebar,
    groupScopedStatusThreadsByProjectId,
  ]);
  const surfaceProjectSidebarDataById = isOnGroups
    ? groupProjectSidebarDataById
    : standardProjectSidebarDataById;
  const allProjectsExpanded = useMemo(
    () =>
      workspaceProjects.length > 0 &&
      workspaceProjects.every((entry) =>
        entry.session
          ? !collapsedWorkspaceProjectKeys.has(entry.key)
          : projectById.get(entry.project.id)?.expanded,
      ),
    [workspaceProjects, collapsedWorkspaceProjectKeys, projectById],
  );
  const railSpacesSections = useMemo(
    () =>
      buildRailSpacesSections(
        {
          items: [
            ...allStandardProjectsBase.map((project) => ({ kind: "local" as const, project })),
            ...remoteProjects.map((entry) => ({ kind: "remote" as const, entry })),
          ],
          spaces,
          activeSpaceId,
          spaceIdOf: (item) =>
            item.kind === "local"
              ? (item.project.spaceId ?? null)
              : (remoteProjectSpaces.get(item.entry.key) ?? null),
          voidSpace,
        },
        t,
      ),
    [
      activeSpaceId,
      allStandardProjectsBase,
      remoteProjects,
      remoteProjectSpaces,
      spaces,
      voidSpace,
      t,
    ],
  );
  const railShortcuts = useMemo(
    () =>
      resolveRailShortcuts({
        keys: appSettings.railShortcuts,
        spaceIds: new Set(spaces.map((space) => space.id)),
        projectIds: new Set(allStandardProjectsBase.map((project) => project.id)),
      }),
    [allStandardProjectsBase, appSettings.railShortcuts, spaces],
  );
  const railSpacesProject =
    railSpacesProjectId !== null ? (projectById.get(railSpacesProjectId) ?? null) : null;
  const railSpacesProjectSidebarData = useMemo(() => {
    if (!railSpacesProject) {
      return null;
    }
    return (
      deriveSidebarProjectData({
        projects: [{ id: railSpacesProject.id, cwd: railSpacesProject.cwd, expanded: true }],
        sortedSidebarThreadsByProjectId,
        pinnedThreadIds,
        threadListExtraPagesByProjectCwd,
        normalizeProjectCwd: normalizeSidebarProjectThreadListCwd,
        activeSidebarThreadId: routeActiveSidebarThreadId ?? undefined,
        previewLimit: THREAD_PREVIEW_LIMIT,
        previewPageSize: THREAD_PREVIEW_PAGE_SIZE,
        statusThreadsByProjectId,
        resolveThreadStatus: resolveThreadStatusForSidebar,
      }).get(railSpacesProject.id) ?? null
    );
  }, [
    pinnedThreadIds,
    railSpacesProject,
    routeActiveSidebarThreadId,
    resolveThreadStatusForSidebar,
    statusThreadsByProjectId,
    sortedSidebarThreadsByProjectId,
    threadListExtraPagesByProjectCwd,
  ]);
  const railSpacesPagedProjectId = railSpacesProject?.id ?? null;

  useEffect(() => {
    const settle = window.setTimeout(() => {
      setThreadListExtraPagesByProjectCwd((current) =>
        pruneProjectThreadListPagingForCollapsedProjects({
          threadListExtraPagesByProjectCwd: current,
          projects:
            railSpacesPagedProjectId === null
              ? standardProjects
              : standardProjects.filter((project) => project.id !== railSpacesPagedProjectId),
          normalizeProjectCwd: normalizeSidebarProjectThreadListCwd,
        }),
      );
    }, 0);
    return () => window.clearTimeout(settle);
  }, [railSpacesPagedProjectId, setThreadListExtraPagesByProjectCwd, standardProjects]);

  useEffect(() => {
    if (!shouldPrunePinnedThreads({ threadsHydrated })) {
      return;
    }
    prunePinnedProjects(allStandardProjectsBase.map((project) => project.id));
    prunePinnedProjectAgents(projects.map((project) => project.id));
  }, [
    allStandardProjectsBase,
    projects,
    prunePinnedProjectAgents,
    prunePinnedProjects,
    threadsHydrated,
  ]);

  const workspaceProjectThreadData = useMemo(
    () =>
      new Map(
        (showRailSpacesPanel
          ? remoteProjects
          : [...workspaceProjects, ...remoteGroupProjects]
        ).flatMap((entry) =>
          entry.session
            ? [
                [
                  entry.key,
                  deriveWorkspaceProjectThreadRows({
                    entry,
                    sortOrder: appSettings.sidebarThreadSortOrder,
                    activeThreadId: selectedByEnvironment.get(
                      entry.session.host.executionScope.environmentId,
                    ),
                    extraPages: workspaceProjectExtraPages.get(entry.key) ?? 0,
                    includePinned: showRailSpacesPanel,
                  }),
                ] as const,
              ]
            : [],
        ),
      ),
    [
      showRailSpacesPanel,
      remoteProjects,
      workspaceProjects,
      remoteGroupProjects,
      appSettings.sidebarThreadSortOrder,
      selectedByEnvironment,
      workspaceProjectExtraPages,
    ],
  );
  const visibleWorkspaceThreads = useMemo(() => {
    const rows = new Map<
      string,
      { threadId: ThreadId; session: WorkspaceThreadEntry["session"]; projectRow: boolean }
    >();
    const add = (
      threadId: ThreadId,
      session: WorkspaceThreadEntry["session"],
      projectRow = false,
    ) => {
      if (session && (session.error || session.summary?.state !== "open" || !session.navigation))
        return;
      rows.set(
        workspaceThreadKey(
          session?.host.executionScope.environmentId ?? localEnvironmentId,
          threadId,
        ),
        { threadId, session, projectRow },
      );
    };
    if (isOnSettings || showRailAutomationsPanel || showRailMatesPanel) return rows;
    if (activityViewEnabled && !isOnGroups) {
      const localActivityThreadIds = new Set(
        activityNonGroupSidebarThreads.map((thread) => thread.id),
      );
      for (const id of activityVisibleThreadIds) {
        const remote = workspaceActivity.remoteById.get(id);
        if (remote) add(remote.thread.id, remote.session);
        else if (localActivityThreadIds.has(id)) add(id, null);
      }
      return rows;
    }
    if (showRailSpacesPanel) {
      if (railSpacesProjectSidebarData) {
        for (const entry of railSpacesProjectSidebarData.visibleEntries) add(entry.rowId, null);
      } else {
        for (const section of railSpacesSections) {
          for (const item of section.items) {
            if (item.kind !== "remote" || collapsedWorkspaceProjectKeys.has(item.entry.key))
              continue;
            for (const child of workspaceProjectThreadData.get(item.entry.key)?.visibleEntries ??
              [])
              add(child.row.thread.id, item.entry.session);
          }
        }
      }
      return rows;
    }
    for (const entry of visiblePinnedEntries) add(entry.rowId, null);
    for (const entry of remotePinnedThreads) add(entry.thread.id, entry.session);
    if (isOnGroups) {
      for (const entry of remoteGroupProjects) {
        if (collapsedWorkspaceProjectKeys.has(entry.key)) continue;
        for (const child of workspaceProjectThreadData.get(entry.key)?.visibleEntries ?? [])
          add(child.row.thread.id, entry.session);
      }
      for (const project of groupProjects) {
        const data = groupProjectSidebarDataById.get(project.id);
        if (!data) continue;
        if (!project.expanded) {
          if (data.activeEntryId) add(data.activeEntryId, null);
        } else {
          for (const entry of data.visibleEntries) add(entry.rowId, null);
        }
      }
      return rows;
    }
    for (const entry of workspaceProjects) {
      if (entry.session) {
        if (collapsedWorkspaceProjectKeys.has(entry.key)) continue;
        for (const child of workspaceProjectThreadData.get(entry.key)?.visibleEntries ?? [])
          add(child.row.thread.id, entry.session);
      } else {
        const data = standardProjectSidebarDataById.get(entry.project.id);
        if (!data) continue;
        if (!projectById.get(entry.project.id)?.expanded) {
          if (data.activeEntryId) add(data.activeEntryId, null, true);
        } else {
          for (const child of data.visibleEntries) add(child.rowId, null, true);
        }
      }
    }
    for (const threadId of classicSnoozedVisibleThreadIds) add(threadId, null);
    if (chatsSectionVisible && chatSectionExpanded) {
      for (const entry of renderedChatEntries)
        add(entry.row.thread.id, entry.row.workspaceEntry.session);
    }
    return rows;
  }, [
    localEnvironmentId,
    classicSnoozedVisibleThreadIds,
    isOnSettings,
    showRailAutomationsPanel,
    showRailMatesPanel,
    activityViewEnabled,
    isOnGroups,
    activityVisibleThreadIds,
    activityNonGroupSidebarThreads,
    workspaceActivity,
    showRailSpacesPanel,
    railSpacesProjectSidebarData,
    railSpacesSections,
    visiblePinnedEntries,
    remotePinnedThreads,
    groupProjectSidebarDataById,
    groupProjects,
    remoteGroupProjects,
    workspaceProjects,
    collapsedWorkspaceProjectKeys,
    workspaceProjectThreadData,
    standardProjectSidebarDataById,
    projectById,
    chatsSectionVisible,
    chatSectionExpanded,
    renderedChatEntries,
  ]);
  const visibleWorkspaceThreadKeys = useMemo(
    () => [...visibleWorkspaceThreads.keys()],
    [visibleWorkspaceThreads],
  );
  const activeWorkspaceThreadKey =
    pathname === "/remote"
      ? remoteActiveThreadKey
      : visualActiveSidebarThreadId
        ? workspaceThreadKey(localEnvironmentId, visualActiveSidebarThreadId)
        : undefined;
  const activateWorkspaceThread = useCallback(
    (key: string) => {
      const target = visibleWorkspaceThreads.get(key);
      if (!target) return;
      if (target.session) openWorkspacePath(target.session, `/${target.threadId}`);
      else activateThreadFromSidebarIntent(target.threadId);
    },
    [visibleWorkspaceThreads, activateThreadFromSidebarIntent],
  );
  const visibleSidebarThreadIds = useMemo(
    () =>
      [...visibleWorkspaceThreads.values()]
        .filter((entry) => !entry.session)
        .map((entry) => entry.threadId),
    [visibleWorkspaceThreads],
  );
  const visibleSidebarThreads = useMemo(
    () =>
      [...visibleWorkspaceThreads.values()].flatMap((entry) =>
        entry.session ||
        entry.projectRow ||
        (activityViewEnabled && !isOnGroups && activityOffscreenIds.has(entry.threadId))
          ? []
          : (sidebarThreadSummaryById[entry.threadId] ?? []),
      ),
    [
      sidebarThreadSummaryById,
      visibleWorkspaceThreads,
      activityViewEnabled,
      isOnGroups,
      activityOffscreenIds,
    ],
  );
  const projectCwdById = useMemo(
    () => new Map(projects.map((project) => [project.id, project.cwd] as const)),
    [projects],
  );
  const prByThreadId = useThreadPullRequests({
    threads: visibleSidebarThreads,
    projectCwdById,
  });

  useEffect(() => {
    const threadIdsToPrewarm = getSidebarThreadIdsToPrewarm({
      visibleThreadIds: visibleSidebarThreadIds,
      activeThreadId: activeSidebarThreadId,
    });
    // A permanent hold for a sidebar row would exempt its transcript from idle cache eviction.
    const prewarm = createThreadDetailPrewarmController({
      maxRetainedThreads: threadIdsToPrewarm.length,
    });
    prewarm.prewarmThreadDetails(threadIdsToPrewarm);
    return prewarm.dispose;
  }, [activeSidebarThreadId, visibleSidebarThreadIds]);

  return {
    ordinarySpaceProjects,
    projectCwdById,
    collapsedChildParentIds,
    toggleChildParentCollapsed,
    agentChildrenByThreadId,
    displaySidebarTreeThreads,
    nonGroupSidebarTreeThreads,
    groupSidebarTreeThreads,
    hasUnreadActivity,
    unreadSidebarThreads,
    snoozedSidebarThreads,
    isOnGroups,
    activeSpaceNonGroupSidebarTreeThreads,
    pinnedThreads,
    visiblePinnedEntries,
    resolveBackToGroupsTarget,
    resolveBackToThreadsTarget,
    handleSidebarViewChange,
    setSidebarContentElement,
    threadSortMenuProps,
    sortedSidebarThreadsByProjectId,
    remoteProjectSpaces,
    remotePinnedThreads,
    setWorkspaceProjectOrder,
    setCollapsedWorkspaceProjects,
    collapsedWorkspaceProjectKeys,
    setWorkspaceProjectExtraPages,
    remoteProjects,
    remoteGroupProjects,
    sortedProjects,
    groupProjects,
    showRailAutomationsPanel,
    showRailMatesPanel,
    showRailSpacesPanel,
    showProjectTree,
    visibleChatThreadIds,
    mergedChatRows,
    renderedChatEntries,
    canShowMoreChatThreads,
    canShowLessChatThreads,
    chatThreadListEffectiveExtraPages,
    workspaceActivity,
    activitySettledOverrideByThreadId,
    activityPinnedThreadIdSet,
    activityThreads,
    activityProjectById,
    workspaceActivityThreadById,
    externalActivityRows,
    handleWorkspaceActivityVisibleThreadIdsChange,
    activityActiveThreadId,
    activityChildThreadNesting,
    activityVisualActiveThreadId,
    allStandardProjectsBase,
    spaceActivityById,
    pinnedProjectIds,
    pinnedProjectIdSet,
    pinnedProjectAgentIdSet,
    workspaceProjects,
    toggleWorkspaceProject,
    projectEmptyState,
    standardProjectSidebarDataById,
    groupProjectSidebarDataById,
    surfaceProjectSidebarDataById,
    allProjectsExpanded,
    railSpacesSections,
    railShortcuts,
    railSpacesProject,
    railSpacesProjectSidebarData,
    workspaceProjectThreadData,
    visibleWorkspaceThreads,
    visibleWorkspaceThreadKeys,
    activeWorkspaceThreadKey,
    activateWorkspaceThread,
    visibleSidebarThreads,
    prByThreadId,
  };
}

function groupSidebarThreadFamiliesFromEntries(
  threads: readonly SidebarThreadSummary[],
  collapsedChildParentIds: ReadonlySet<ThreadId>,
  pinned: ReadonlySet<ThreadId>,
) {
  return groupSidebarThreadFamilies(
    nestAgentCreatedThreadEntries(threads, collapsedChildParentIds, pinned),
  );
}
