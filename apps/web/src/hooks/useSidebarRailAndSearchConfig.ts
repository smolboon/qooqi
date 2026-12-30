import { arrayMove } from "@dnd-kit/sortable";
import { type Mate, type ProjectId, type SpaceId } from "@qooqi/contracts";
import { type useNavigate } from "@tanstack/react-router";
import { createElement, useMemo } from "react";
import {
  AddPlusIcon,
  BugReportIcon,
  ClockIcon,
  CodeReviewIcon,
  InboxIcon,
  InfinityIcon,
  KanbanIcon,
  NewThreadIcon,
  TasksIcon,
} from "~/lib/icons";
import { useTranslation } from "~/i18n";
import { CanvasIcon } from "~/lib/icons";
import type { AppSettings } from "../appSettings";
import {
  buildRailItemOrder,
  isRailItemAvailable,
  normalizeHiddenRailItems,
  normalizeRailItemOrder,
  railItemCanHide,
  railProjectShortcutKey,
  railSpaceShortcutKey,
  resolveActiveRailShortcutKey,
  toggleRailShortcutKey,
  type RailItemId,
  type RailOrderableItemId,
  type RailRouteItemId,
  type RailShortcut,
} from "../appRail.logic";
import { INFINITY_ON, MATES_ON } from "../betaFeatures";
import { inboxChatOpens } from "../chatRecaps/chatRecapsStore";
import {
  APP_RAIL_LABEL_KEYS,
  railCentralGlyphs,
  railItemGlyphs,
  railProjectGlyphs,
  useAppRailSlot,
  type AppRailItem,
} from "../components/AppRail";
import { type SidebarCustomizeItem } from "../components/SidebarCustomizeList";
import {
  type SidebarSearchAction,
  type SidebarSearchProject,
} from "../components/SidebarSearchPalette.logic";
import {
  type SidebarActionBadge,
  type SidebarView,
  resolveSidebarProjectRowLabel,
} from "../components/Sidebar.logic";
import { type SidebarNavItemDescriptor } from "../components/SidebarThreadMeta";
import { SpaceIcon } from "../components/SpaceIcon";
import { type WorkspaceSession } from "../lib/hosts/workspaceSessions";
import {
  spaceDisplayIcon,
  spaceDisplayName,
  type VoidSpacePresentation,
} from "../lib/spaceGrouping";
import { isOrdinarySpaceProject } from "../lib/spaces";
import { everySidebarMate, openSidebarMate } from "../mates/remoteMates.logic";
import { resolveTasksSurfaceSlot, type SidebarNavItemId } from "../sidebarNavOrdering";
import type { Project, Space } from "../types";

export interface UseSidebarRailAndSearchConfigInput {
  readonly appSettings: AppSettings;
  readonly updateSettings: (patch: Partial<AppSettings>) => void;
  readonly navigate: ReturnType<typeof useNavigate>;
  readonly projects: readonly Project[];
  readonly projectById: ReadonlyMap<ProjectId, Project>;
  readonly allStandardProjectsBase: readonly Project[];
  readonly spaces: readonly Space[];
  readonly voidSpace: VoidSpacePresentation;
  readonly activeSpaceId: SpaceId | null;
  readonly homeDir: string | null;
  readonly chatWorkspaceRoot: string | null;
  readonly studioWorkspaceRoot: string | null;
  readonly railActiveItem: RailItemId;
  readonly railSpacesProjectId: ProjectId | null;
  readonly railShortcuts: readonly RailShortcut[];
  readonly selectRailPanelItem: (item: "home" | "spaces") => void;
  readonly selectRailRouteItem: (item: RailRouteItemId) => void;
  readonly openRailSpacesProject: (projectId: ProjectId) => void;
  readonly railSpacesProject: Project | null;
  readonly showRailSpacesPanel: boolean;
  readonly activityViewEnabled: boolean;
  readonly isOnSettings: boolean;
  readonly isOnGroups: boolean;
  readonly isOnKanban: boolean;
  readonly isOnTasks: boolean;
  readonly isOnPullRequests: boolean;
  readonly isOnAutomations: boolean;
  readonly isOnInbox: boolean;
  readonly isOnInfinity: boolean;
  readonly isOnMates: boolean;
  readonly isOnCanvas: boolean;
  readonly groupsSectionVisible: boolean;
  readonly tasksSurfaceEnabled: boolean;
  readonly inboxAvailable: boolean;
  readonly inboxBadge: SidebarActionBadge | null;
  readonly tasksAttentionBadge: SidebarActionBadge | null;
  readonly pullRequestsReviewBadge: SidebarActionBadge | null;
  readonly automationCountBadge: SidebarActionBadge | null;
  readonly matesNeedsYou: number;
  readonly matesMates: readonly Mate[];
  readonly workspaceSessions: readonly WorkspaceSession[];
  readonly openMate: (mate: Pick<Mate, "id" | "kind">) => void;
  readonly openMateCreate: () => void;
  readonly newChatShortcutLabel: string | null;
  readonly newThreadShortcutLabel: string | null;
  readonly addProjectShortcutLabel: string | null;
  readonly importThreadShortcutLabel: string | null;
  readonly usageSettingsShortcutLabel: string | null;
  readonly handlePrimaryNewThread: () => void;
  readonly prefetchModelsForPrimaryNewThread: () => void;
  readonly handleStartAddProject: () => void;
  readonly openBugReport: () => void;
  readonly openFeedbackDialog: () => void;
  readonly openSpaceCreator: (initialProjectId?: ProjectId) => void;
  readonly handleSelectSpace: (spaceId: SpaceId | null) => void;
  readonly handleSidebarViewChange: (view: SidebarView) => void;
  readonly setActivityViewEnabledSmoothly: (enabled: boolean) => void;
  readonly setAutomationCreateOpen: React.Dispatch<React.SetStateAction<boolean>>;
  readonly setIsCustomizingNav: React.Dispatch<React.SetStateAction<boolean>>;
  readonly mobileRailElement: HTMLDivElement | null;
}

export function useSidebarRailAndSearchConfig(input: UseSidebarRailAndSearchConfigInput) {
  const { t } = useTranslation();
  const {
    appSettings,
    updateSettings,
    navigate,
    projects,
    projectById,
    allStandardProjectsBase,
    spaces,
    voidSpace,
    activeSpaceId,
    homeDir,
    chatWorkspaceRoot,
    studioWorkspaceRoot,
    railActiveItem,
    railSpacesProjectId,
    railShortcuts,
    selectRailPanelItem,
    selectRailRouteItem,
    openRailSpacesProject,
    railSpacesProject,
    showRailSpacesPanel,
    activityViewEnabled,
    isOnSettings,
    isOnGroups,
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
    handlePrimaryNewThread,
    prefetchModelsForPrimaryNewThread,
    handleStartAddProject,
    openBugReport,
    openFeedbackDialog,
    openSpaceCreator,
    handleSelectSpace,
    handleSidebarViewChange,
    setActivityViewEnabledSmoothly,
    setAutomationCreateOpen,
    setIsCustomizingNav,
    mobileRailElement,
  } = input;

  const railSlot = useAppRailSlot();
  const railCustomizeAnchor = railSlot ?? mobileRailElement;

  const sidebarNavDescriptors = useMemo<Record<SidebarNavItemId, SidebarNavItemDescriptor>>(
    () => ({
      newThread: {
        icon: NewThreadIcon,
        iconClassName: "size-3.5",
        label: t("chat:sections_newThread"),
        active: false,
        badge: null,
        onClick: handlePrimaryNewThread,
        onMouseEnter: prefetchModelsForPrimaryNewThread,
        onFocus: prefetchModelsForPrimaryNewThread,
      },
      canvas: {
        icon: CanvasIcon,
        label: t("workspace:canvasTitle"),
        active: isOnCanvas,
        badge: null,
        onClick: () => {
          void navigate({ to: "/canvas" });
        },
      },
      // The rail leaves it out when gated off (see railAvailability below).
      infinity: {
        icon: InfinityIcon,
        label: t("workspace:infinityTitle"),
        active: isOnInfinity,
        badge: null,
        onClick: () => {
          void navigate({ to: "/infinity" });
        },
      },
      inbox: {
        icon: InboxIcon,
        label: t("workspace:inbox"),
        active: isOnInbox,
        badge: inboxBadge,
        onClick: () => {
          void navigate({ to: inboxChatOpens() ? "/inbox/chat" : "/inbox" });
        },
      },
      kanban: {
        icon: KanbanIcon,
        label: t("workspace:view_kanban"),
        active: isOnKanban,
        badge: null,
        onClick: () => {
          void navigate({ to: "/kanban" });
        },
      },
      tasks: {
        icon: TasksIcon,
        label: t("chat:tasks"),
        active: isOnTasks || isOnKanban,
        badge: tasksAttentionBadge,
        onClick: () => {
          void navigate({ to: appSettings.tasksViewMode === "kanban" ? "/kanban" : "/tasks" });
        },
      },
      pullRequests: {
        icon: CodeReviewIcon,
        label: t("workspace:codeReview"),
        active: isOnPullRequests,
        badge: pullRequestsReviewBadge,
        onClick: () => {
          void navigate({ to: "/pull-requests" });
        },
      },
      automations: {
        icon: ClockIcon,
        label: t("automation:detail_breadcrumb"),
        active: isOnAutomations,
        badge: automationCountBadge,
        onClick: () => {
          void navigate({ to: "/automations" });
        },
      },
    }),
    [
      automationCountBadge,
      handlePrimaryNewThread,
      inboxBadge,
      isOnAutomations,
      isOnCanvas,
      isOnInbox,
      isOnInfinity,
      isOnKanban,
      isOnPullRequests,
      isOnTasks,
      appSettings.tasksViewMode,
      navigate,
      prefetchModelsForPrimaryNewThread,
      pullRequestsReviewBadge,
      tasksAttentionBadge,
      t,
    ],
  );

  const searchPaletteProjects = useMemo<SidebarSearchProject[]>(
    () =>
      projects.map((project) => ({
        id: project.id,
        name: project.name,
        remoteName: project.remoteName,
        folderName: project.folderName,
        localName: project.localName,
        appearance: project.appearance ?? null,
        cwd: project.cwd,
        spaceName: isOrdinarySpaceProject(project, {
          homeDir,
          chatWorkspaceRoot,
          studioWorkspaceRoot,
        })
          ? spaceDisplayName(project.spaceId, spaces, voidSpace, t)
          : "Global",
        createdAt: project.createdAt,
        updatedAt: project.updatedAt,
      })),
    [chatWorkspaceRoot, homeDir, projects, spaces, studioWorkspaceRoot, voidSpace, t],
  );

  const searchPaletteActions = useMemo<SidebarSearchAction[]>(
    () => [
      {
        id: "new-chat",
        label: t("workspace:sections_newChat"),
        description: t("workspace:openTheNewChatLandingScreen"),
        keywords: ["chat", "new", "home"],
        shortcutLabel: newChatShortcutLabel,
      },
      {
        id: "new-thread",
        label: t("chat:sections_newThread"),
        description: t("workspace:startAFreshThreadInTheCurrentOrMost"),
        keywords: ["thread", "new", "project"],
        shortcutLabel: newThreadShortcutLabel,
      },
      {
        id: "add-project",
        label: t("workspace:sections_addProject"),
        description: t("workspace:searchPalette_addProjectDescription"),
        keywords: ["folder", "repo", "repository", "open"],
        shortcutLabel: addProjectShortcutLabel,
        run: handleStartAddProject,
      },
      {
        id: "import-projects",
        label: t("workspace:importProjectsFrom"),
        description: t("workspace:bringCodexAndClaudeCodeProjectsAndConversationsInto"),
        keywords: ["import", "projects", "codex", "claude", "conversations", "folders"],
      },
      {
        id: "import-thread",
        label: t("workspace:importThreadFrom"),
        description: t("workspace:searchPalette_importThreadDescription"),
        keywords: [
          "import",
          "resume",
          "thread",
          "session",
          "codex",
          "claude",
          "cursor",
          "opencode",
        ],
        shortcutLabel: importThreadShortcutLabel,
      },
      {
        id: "report-bug",
        label: t("workspace:reportABug"),
        description: t("common:bugReportDisclosure"),
        keywords: ["bug", "issue", "problem", "report"],
        requiresQuery: true,
        run: openBugReport,
        icon: BugReportIcon,
      },
      {
        id: "feedback",
        label: t("workspace:feedbackQooqi"),
        description: t("workspace:sendFeedback"),
        keywords: ["feedback", "support", "qooqi"],
      },
      {
        id: "settings",
        label: t("workspace:toast_settings"),
        description: t("workspace:searchPalette_settingsDescription"),
        keywords: ["preferences", "config"],
      },
      {
        id: "usage-settings",
        label: t("workspace:searchPalette_usageSettings"),
        description: t("workspace:searchPalette_usageSettingsDescription"),
        keywords: ["usage", "limits", "credits", "quota", "providers"],
        shortcutLabel: usageSettingsShortcutLabel,
      },
      ...(spaces.length > 0
        ? [
            {
              id: "switch-space-void",
              label: t("workspace:switchTo", { value0: voidSpace.name }),
              description: t("workspace:jumpToUnassignedProjects"),
              // "void" stays a keyword after a rename: the palette answered to it before and the docs still use it.
              keywords: ["space", "switch", "void", "unassigned", voidSpace.name],
              requiresQuery: true,
              run: () => handleSelectSpace(null),
              icon: ({ className }: { className?: string }) =>
                createElement(SpaceIcon, { icon: voidSpace.icon, className }),
            } satisfies SidebarSearchAction,
          ]
        : []),
      ...spaces.map(
        (space) =>
          ({
            id: `switch-space-${space.id}`,
            label: t("workspace:switchTo", { value0: space.name }),
            description: t("workspace:jumpToThisSpaceAndRestoreItsLastContext"),
            keywords: ["space", "switch", space.name],
            requiresQuery: true,
            run: () => handleSelectSpace(space.id),
            icon: ({ className }: { className?: string }) =>
              createElement(SpaceIcon, { icon: space.icon, className }),
          }) satisfies SidebarSearchAction,
      ),
      {
        id: "new-space",
        label: t("workspace:newSpace"),
        description: t("workspace:groupProjectsIntoAFocusedWorkContext"),
        keywords: ["space", "create", "new", "group", "workspace"],
        run: () => openSpaceCreator(),
        icon: AddPlusIcon,
      },
    ],
    [
      addProjectShortcutLabel,
      handleSelectSpace,
      handleStartAddProject,
      importThreadShortcutLabel,
      newChatShortcutLabel,
      newThreadShortcutLabel,
      openBugReport,
      openSpaceCreator,
      spaces,
      usageSettingsShortcutLabel,
      voidSpace,
      t,
    ],
  );

  const isOnThreadsSection =
    !isOnSettings &&
    !isOnGroups &&
    !isOnKanban &&
    !isOnTasks &&
    !isOnPullRequests &&
    !isOnAutomations &&
    !isOnInbox &&
    !isOnMates &&
    !isOnCanvas;
  const sidebarHelpMenuProps = {
    onOpenShortcuts: () => void navigate({ to: "/settings", search: { section: "shortcuts" } }),
    onOpenFeedback: () => openFeedbackDialog(),
    onCustomizeSidebar: null,
  };
  const activeRailShortcutKey = resolveActiveRailShortcutKey({
    activeItem: railActiveItem,
    activeSpaceId,
    spacesProjectId: railSpacesProjectId,
    shortcuts: railShortcuts,
  });
  // The rail item keeps its stored id "studio" so saved rail orders stay valid.
  const openRailStudio = groupsSectionVisible
    ? () => {
        selectRailRouteItem("studio");
        handleSidebarViewChange("groups");
      }
    : null;
  const railSlotActiveItem =
    tasksSurfaceEnabled && railActiveItem === "kanban" ? "tasks" : railActiveItem;
  const railItemOrder = resolveTasksSurfaceSlot(
    normalizeRailItemOrder(appSettings.railItemOrder),
    tasksSurfaceEnabled,
  );
  const hiddenRailItems = new Set(
    resolveTasksSurfaceSlot(
      normalizeHiddenRailItems(appSettings.hiddenRailItems),
      tasksSurfaceEnabled,
    ),
  );
  const railItemLabel = (id: RailOrderableItemId): string => t(APP_RAIL_LABEL_KEYS[id]);
  const railItemFor = (id: RailOrderableItemId): AppRailItem => {
    const base = { id, glyphs: railItemGlyphs(id), label: railItemLabel(id) };
    if (id === "home" || id === "spaces") {
      return {
        ...base,
        badge: null,
        active: railActiveItem === id && activeRailShortcutKey === null,
        onSelect: () => {
          if (id === "spaces") setActivityViewEnabledSmoothly(false);
          selectRailPanelItem(id);
          if (!isOnThreadsSection) handleSidebarViewChange("threads");
        },
      };
    }
    if (id === "studio") {
      return {
        ...base,
        badge: null,
        active: railActiveItem === "studio",
        onSelect: () => openRailStudio?.(),
      };
    }
    if (id === "mates") {
      return {
        ...base,
        badge:
          matesNeedsYou > 0
            ? {
                text: String(matesNeedsYou),
                accessibleLabel: t("mates:railBadge", { count: matesNeedsYou }),
              }
            : null,
        active: railActiveItem === "mates",
        onSelect: () => {
          selectRailRouteItem("mates");
          void navigate({ to: "/mates" });
        },
      };
    }
    const item = sidebarNavDescriptors[id];
    return {
      ...base,
      badge: item.badge,
      active: railSlotActiveItem === id,
      onSelect: () => {
        selectRailRouteItem(id);
        item.onClick();
      },
      onMouseEnter: item.onMouseEnter,
      onFocus: item.onFocus,
    };
  };
  const railAvailability = {
    studioAvailable: openRailStudio !== null,
    inboxAvailable,
    matesAvailable: MATES_ON,
    infinityAvailable: INFINITY_ON,
  };
  const railVisibleItemIds = buildRailItemOrder({
    order: railItemOrder,
    hidden: hiddenRailItems,
    activeItem: railSlotActiveItem,
    ...railAvailability,
  });
  const railItems: AppRailItem[] = railVisibleItemIds.map(railItemFor);
  const searchPaletteNavigationActions: SidebarSearchAction[] = (
    ["inbox", "mates", "kanban", "studio", "automations"] as const
  )
    .filter((id) => isRailItemAvailable(id, railAvailability))
    .map((id) => {
      const item = railItemFor(id);
      return {
        id: `go-${id}`,
        label: t("workspace:goTo", { value0: item.label }),
        description: t("workspace:open2", { value0: item.label }),
        keywords: [item.label, "go", "navigate"],
        run: item.onSelect,
        icon: item.glyphs.idle,
      };
    });
  if (isRailItemAvailable("mates", railAvailability)) {
    const matesItem = railItemFor("mates");
    for (const entry of everySidebarMate(matesMates, workspaceSessions)) {
      const { mate } = entry;
      const host = entry.where === "remote" ? entry.host : null;
      searchPaletteNavigationActions.push({
        id:
          entry.where === "remote"
            ? `mate-${entry.session.host.hostId}-${mate.id}`
            : `mate-${mate.id}`,
        label: mate.name,
        description: [host, mate.role || t("mates:mateSearchHint")].filter(Boolean).join(" · "),
        keywords: [mate.name, mate.role, ...(host ? [host] : []), "mate", "mates"],
        icon: matesItem.glyphs.idle,
        run: () => openSidebarMate(entry, openMate),
        requiresQuery: true,
      });
    }
    searchPaletteNavigationActions.push({
      id: "new-mate",
      label: t("mates:newMate"),
      description: t("mates:newMateSearchHint"),
      keywords: ["mate", "mates", "create", "new"],
      icon: AddPlusIcon,
      run: () => {
        matesItem.onSelect();
        openMateCreate();
      },
    });
  }
  if (projects.length > 0) {
    searchPaletteNavigationActions.push({
      id: "new-automation",
      label: t("automation:list_newAutomation"),
      description: t("workspace:scheduleARecurringTask"),
      keywords: ["automation", "create", "new", "schedule"],
      icon: AddPlusIcon,
      run: () => {
        railItemFor("automations").onSelect();
        setAutomationCreateOpen(true);
      },
    });
  }
  const railShortcutItems: AppRailItem[] = railShortcuts.flatMap((shortcut): AppRailItem[] => {
    if (shortcut.kind === "space") {
      return [
        {
          id: shortcut.key,
          glyphs: railCentralGlyphs(spaceDisplayIcon(shortcut.spaceId, spaces, voidSpace)),
          label: spaceDisplayName(shortcut.spaceId, spaces, voidSpace, t),
          badge: null,
          active: activeRailShortcutKey === shortcut.key,
          onSelect: () => {
            setActivityViewEnabledSmoothly(false);
            selectRailPanelItem("home");
            if (shortcut.spaceId !== activeSpaceId) handleSelectSpace(shortcut.spaceId);
            else if (!isOnThreadsSection) handleSidebarViewChange("threads");
          },
        },
      ];
    }
    const project = projectById.get(shortcut.projectId);
    if (!project) return [];
    return [
      {
        id: shortcut.key,
        glyphs: railProjectGlyphs(project.cwd, project.appearance ?? null),
        label: resolveSidebarProjectRowLabel(project),
        badge: null,
        active: activeRailShortcutKey === shortcut.key,
        onSelect: () => {
          setActivityViewEnabledSmoothly(false);
          selectRailPanelItem("spaces");
          openRailSpacesProject(project.id);
          if (!isOnThreadsSection) handleSidebarViewChange("threads");
        },
      },
    ];
  });
  const railMoreMenuProps = {
    spaces: [null, ...spaces.map((space) => space.id)].map((spaceId) => ({
      key: railSpaceShortcutKey(spaceId),
      label: spaceDisplayName(spaceId, spaces, voidSpace, t),
    })),
    projects: allStandardProjectsBase.map((project) => ({
      key: railProjectShortcutKey(project.id),
      label: resolveSidebarProjectRowLabel(project),
    })),
    pinnedKeys: new Set(railShortcuts.map((shortcut) => shortcut.key)),
    onToggleShortcut: (key: string) =>
      updateSettings({
        railShortcuts: toggleRailShortcutKey(appSettings.railShortcuts, key),
      }),
    onOpenStudio: openRailStudio,
    onCustomize: () => setIsCustomizingNav(true),
    active: railActiveItem === "studio" && !railVisibleItemIds.includes("studio"),
  };
  const railCustomizeItems: SidebarCustomizeItem[] = railItemOrder
    .filter((id) => isRailItemAvailable(id, railAvailability))
    .map((id) => ({
      id,
      icon: railItemGlyphs(id).idle,
      label: railItemLabel(id),
      visible: !hiddenRailItems.has(id),
      locked: !railItemCanHide(id),
    }));
  const handleRailItemReorder = (activeId: string, overId: string) => {
    const order = railItemOrder.filter((id) => id !== "inbox" || inboxAvailable);
    const fromIndex = order.indexOf(activeId as RailOrderableItemId);
    const toIndex = order.indexOf(overId as RailOrderableItemId);
    if (fromIndex < 0 || toIndex < 0) return;
    updateSettings({ railItemOrder: arrayMove(order, fromIndex, toIndex) });
  };
  const handleRailItemVisibleChange = (id: string, visible: boolean) => {
    const railId = id as RailOrderableItemId;
    const hidden = [...hiddenRailItems].filter((entry) => entry !== railId);
    updateSettings({ hiddenRailItems: visible ? hidden : [...hidden, railId] });
  };
  const railShortcutCustomizeItems: SidebarCustomizeItem[] = railShortcutItems.map((item) => ({
    id: item.id,
    icon: item.glyphs.idle,
    label: item.label,
    visible: true,
  }));
  const handleRailShortcutReorder = (activeKey: string, overKey: string) => {
    const keys = [...appSettings.railShortcuts];
    const fromIndex = keys.indexOf(activeKey);
    const toIndex = keys.indexOf(overKey);
    if (fromIndex < 0 || toIndex < 0) return;
    updateSettings({ railShortcuts: arrayMove(keys, fromIndex, toIndex) });
  };
  const handleRailShortcutVisibleChange = (key: string, visible: boolean) => {
    if (visible) return;
    updateSettings({ railShortcuts: toggleRailShortcutKey(appSettings.railShortcuts, key) });
  };
  const panelSidebarNavIds: readonly SidebarNavItemId[] = ["newThread"];
  const sidebarSurfaceKey = showRailSpacesPanel
    ? `spaces:${railSpacesProject?.id ?? ""}`
    : isOnGroups
      ? "groups"
      : activityViewEnabled
        ? "activity"
        : "threads";

  return {
    railCustomizeAnchor,
    sidebarNavDescriptors,
    sidebarHelpMenuProps,
    railItems,
    railShortcutItems,
    railMoreMenuProps,
    railCustomizeItems,
    handleRailItemReorder,
    handleRailItemVisibleChange,
    railShortcutCustomizeItems,
    handleRailShortcutReorder,
    handleRailShortcutVisibleChange,
    panelSidebarNavIds,
    sidebarSurfaceKey,
    searchPaletteProjects,
    searchPaletteAllActions: [...searchPaletteActions, ...searchPaletteNavigationActions],
  };
}
