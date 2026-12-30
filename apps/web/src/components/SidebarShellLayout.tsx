import {
  DndContext,
  type CollisionDetection,
  type DragCancelEvent,
  type DragEndEvent,
  type DragStartEvent,
  type useSensors,
} from "@dnd-kit/core";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  type DesktopUpdateState,
  type OrchestrationThreadPullRequest,
  type ProjectId,
  type SpaceId,
  type ThreadId,
} from "@qooqi/contracts";
import { type useNavigate } from "@tanstack/react-router";
import {
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  Suspense,
  type ReactNode,
} from "react";
import { useTranslation } from "~/i18n";
import { cn } from "~/lib/utils";
import {
  disclosureContentClassName,
  disclosureShellClassName,
  DISCLOSURE_INNER_CLASS,
} from "~/lib/disclosureMotion";
import {
  AddPlusIcon,
  BugReportIcon,
  NewThreadIcon,
  SearchIcon,
  TriangleAlertIcon,
} from "~/lib/icons";
import type { AppSettings, NewChatDefault } from "../appSettings";
import { type ThreadPullRequest } from "../hooks/useThreadPullRequests";
import { resolveDraftFallbackModelSelection } from "../lib/draftFallbackModelSelection";
import {
  type WorkspaceProjectEntry,
  type WorkspaceThreadEntry,
} from "../lib/hosts/workspaceSidebar";
import { type ProviderAccountSummary } from "../lib/providerAccountSummary";
import { type VoidSpacePresentation } from "../lib/spaceGrouping";
import { type SettingsSectionId, settingsPageSearch } from "../settingsNavigation";
import { type SidebarNavItemId } from "../sidebarNavOrdering";
import {
  SIDEBAR_HEADER_ROW_CLASS_NAME,
  SIDEBAR_ROW_HOVER_CLASS_NAME,
  SIDEBAR_ROW_IDLE_TEXT_CLASS_NAME,
  SIDEBAR_SECTION_LABEL_CLASS_NAME,
} from "../sidebarRowStyles";
import type { Project, SidebarThreadSummary, Space } from "../types";
import { AccountFooterControl } from "./account/AccountFooterControl";
import {
  APP_RAIL_GLYPH_CLASS_NAME,
  AppRail,
  AppRailPortal,
  appRailButtonClassName,
  type AppRailItem,
} from "./AppRail";
import { AppRailMoreMenu } from "./AppRailMoreMenu";
import { AppRailUsage } from "./AppRailUsage";
import { SettingsSidebarNav } from "./SettingsSidebarNav";
import {
  type ProjectEmptyState,
  type SidebarDerivedProjectData,
  type SidebarView,
  type ThreadStatusPill,
} from "./Sidebar.logic";
import { SidebarActivityView, SidebarSnoozedThreadsSection } from "./SidebarActivityView";
import {
  markActivityThreadsRead,
  type ActivityGroupMode,
  type ActivityScopeSelection,
} from "./SidebarActivityView.logic";
import { DesktopUpdateRailButton } from "./DesktopUpdateRailButton";
import {
  SidebarCustomizeHeader,
  SidebarCustomizeList,
  type SidebarCustomizeItem,
} from "./SidebarCustomizeList";
import { SidebarGroupsSurface } from "./SidebarGroupsSurface";
import { SidebarIconButton } from "./SidebarIconButton";
import { SidebarMarkAllReadButton } from "./SidebarMarkAllReadButton";
import { ProjectSortMenu, SidebarHelpMenu, type SidebarHelpMenuProps } from "./SidebarMenus";
import { SidebarPanelTitle } from "./SidebarPanelTitle";
import { SidebarPrimaryAction } from "./SidebarPrimaryAction";
import { SidebarProjectList, type SortableProjectHandleProps } from "./SidebarProjectList";
import { SidebarSectionToolbar } from "./SidebarSectionToolbar";
import { ChatSortMenu, type ThreadSortMenuProps } from "./SidebarSortMenu";
import {
  CollapseAllIcon,
  ExpandAllIcon,
  preventFocusOnMouseDown,
  SidebarActivityBellButton,
  SidebarSurfacePicker,
  type SidebarNavItemDescriptor,
} from "./SidebarThreadMeta";
import { SpaceEmptyState } from "./SpaceEmptyState";
import { SpaceSwitcher, type SpaceActivityTone } from "./SpaceSwitcher";
import { WorkspaceThreadRow } from "./hosts/WorkspaceProjects";
import { MatesSidebar } from "./mates/shell/MatesSidebar";
import { DebugFeatureFlagsMenu, LazyRailAutomationsPanel } from "./sidebarLazy";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "./ui/alert";
import { Button } from "./ui/button";
import { Popover, PopoverPopup } from "./ui/popover";
import { DisclosureChevron } from "./ui/DisclosureChevron";
import {
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "./ui/sidebar";

export interface SidebarShellLayoutProps {
  readonly isMobile: boolean;
  readonly setSidebarContentElement: (el: HTMLDivElement | null) => void;
  readonly setMobileRailElement: React.Dispatch<React.SetStateAction<HTMLDivElement | null>>;
  readonly railCustomizeAnchor: HTMLElement | null;
  readonly isCustomizingNav: boolean;
  readonly setIsCustomizingNav: React.Dispatch<React.SetStateAction<boolean>>;
  readonly railItems: readonly AppRailItem[];
  readonly railShortcutItems: readonly AppRailItem[];
  readonly railMoreMenuProps: {
    readonly spaces: ReadonlyArray<{ key: string; label: string }>;
    readonly projects: ReadonlyArray<{ key: string; label: string }>;
    readonly pinnedKeys: ReadonlySet<string>;
    readonly onToggleShortcut: (key: string) => void;
    readonly onOpenStudio: (() => void) | null;
    readonly onCustomize: () => void;
    readonly active: boolean;
  };
  readonly railCustomizeItems: readonly SidebarCustomizeItem[];
  readonly handleRailItemReorder: (activeId: string, overId: string) => void;
  readonly handleRailItemVisibleChange: (id: string, visible: boolean) => void;
  readonly railShortcutCustomizeItems: readonly SidebarCustomizeItem[];
  readonly handleRailShortcutReorder: (activeKey: string, overKey: string) => void;
  readonly handleRailShortcutVisibleChange: (key: string, visible: boolean) => void;
  readonly handleNavContextMenu: (event: MouseEvent) => void;
  readonly projectRunDiscoveryReady: boolean;
  readonly navigate: ReturnType<typeof useNavigate>;
  readonly openBugReport: () => void;
  readonly sidebarHelpMenuProps: SidebarHelpMenuProps;
  readonly showDesktopUpdateButton: boolean;
  readonly desktopUpdateState: DesktopUpdateState | null;
  readonly installingDesktopUpdate: boolean;
  readonly handleDesktopUpdateButtonClick: () => void;
  readonly showArm64IntelBuildWarning: boolean;
  readonly arm64IntelBuildWarningDescription: string | null;
  readonly desktopUpdateButtonAction: "none" | "check" | "download" | "install";
  readonly desktopUpdateButtonDisabled: boolean;
  readonly isOnSettings: boolean;
  readonly activeSettingsSection: SettingsSectionId;
  readonly settingsAccountSummary: ProviderAccountSummary | null;
  readonly workspaceSurfaceHref: string | null;
  readonly settingsSectionSearch: Record<string, unknown>;
  readonly showRailAutomationsPanel: boolean;
  readonly automationCreateOpen: boolean;
  readonly setAutomationCreateOpen: React.Dispatch<React.SetStateAction<boolean>>;
  readonly showRailMatesPanel: boolean;
  readonly groupsSectionVisible: boolean;
  readonly isOnGroups: boolean;
  readonly handleSidebarViewChange: (view: SidebarView) => void;
  readonly prewarmSidebarViewTarget: (view: SidebarView) => void;
  readonly searchShortcutLabel: string | null;
  readonly setSearchPaletteOpen: React.Dispatch<React.SetStateAction<boolean>>;
  readonly activityViewEnabled: boolean;
  readonly hasUnreadActivity: boolean;
  readonly activityShortcutLabel: string | null;
  readonly setActivityViewEnabledSmoothly: (enabled: boolean) => void;
  readonly sidebarSurfaceKey: string;
  readonly panelSidebarNavIds: readonly SidebarNavItemId[];
  readonly sidebarNavDescriptors: Record<SidebarNavItemId, SidebarNavItemDescriptor>;
  readonly newChatDefault: NewChatDefault;
  readonly openNewCoordinator: (coordinatorThreadId: ThreadId) => void;
  readonly groupProjects: readonly Project[];
  readonly remoteGroupProjects: readonly WorkspaceProjectEntry[];
  readonly groupProjectSidebarDataById: ReadonlyMap<ProjectId, SidebarDerivedProjectData>;
  readonly threadsHydrated: boolean;
  readonly visualActiveSidebarThreadId: ThreadId | null;
  readonly threadSortMenuProps: ThreadSortMenuProps;
  readonly renderThreadRow: (
    thread: SidebarThreadSummary,
    orderedProjectThreadIds: readonly ThreadId[],
    topLevel?: boolean,
    projectContextLabel?: string,
  ) => ReactNode;
  readonly renderListSectionHeader: (
    label: string,
    toolbar: ReactNode,
    options?: { revealOnHover?: boolean },
  ) => ReactNode;
  readonly renderPinnedThreadsSection: () => ReactNode;
  readonly activateThreadFromSidebarIntent: (threadId: ThreadId) => void;
  readonly setProjectAgentDialogState: React.Dispatch<
    React.SetStateAction<{
      projectId: ProjectId;
      mode: "onboarding" | "edit";
      firstMessage?: string;
      discardable?: boolean;
    } | null>
  >;
  readonly handleProjectContextMenu: (
    projectId: ProjectId,
    position: { x: number; y: number },
  ) => void;
  readonly activityThreads: readonly SidebarThreadSummary[];
  readonly activityProjectById: ReadonlyMap<ProjectId, Project>;
  readonly externalActivityRows: ReadonlyMap<
    ThreadId,
    {
      entry: WorkspaceThreadEntry;
      hostName: string;
      status: ThreadStatusPill | null;
      onOpen: () => void;
    }
  >;
  readonly activityActiveThreadId: ThreadId | null;
  readonly activityPinnedThreadIdSet: ReadonlySet<ThreadId>;
  readonly activityVisualActiveThreadId: ThreadId | null;
  readonly activitySettledOverrideByThreadId: ReadonlyMap<ThreadId, boolean>;
  readonly activityChildThreadNesting: {
    readonly collapsedParentIds: ReadonlySet<ThreadId>;
    readonly onToggleCollapsed: (threadId: ThreadId) => void;
  } | null;
  readonly activityScope: ActivityScopeSelection;
  readonly setActivityScope: React.Dispatch<React.SetStateAction<ActivityScopeSelection>>;
  readonly activityGroupMode: ActivityGroupMode;
  readonly setActivityGroupMode: React.Dispatch<React.SetStateAction<ActivityGroupMode>>;
  readonly resolveThreadStatusForSidebar: (thread: SidebarThreadSummary) => ThreadStatusPill | null;
  readonly openThreadPullRequest: (
    event: MouseEvent<HTMLElement>,
    thread: SidebarThreadSummary,
    pr: OrchestrationThreadPullRequest,
  ) => void;
  readonly setThreadSettledWithToast: (threadId: ThreadId, settled: boolean) => void;
  readonly setThreadSnoozedUntil: (threadId: ThreadId, snoozedUntil: string | null) => void;
  readonly toggleThreadPinned: (threadId: ThreadId) => void;
  readonly archiveThreadWithUndo: (threadId: ThreadId) => Promise<void>;
  readonly markThreadVisited: (threadId: ThreadId, visitedAt?: string) => void;
  readonly openRenameThreadDialog: (threadId: ThreadId) => void;
  readonly handleThreadRenamePointerUp: (
    event: ReactPointerEvent<HTMLElement>,
    threadId: ThreadId,
  ) => void;
  readonly handleThreadContextMenu: (
    threadId: ThreadId,
    position: { x: number; y: number },
  ) => Promise<void>;
  readonly prByThreadId: ReadonlyMap<ThreadId, ThreadPullRequest>;
  readonly activityThreadJumpLabelByThreadId: ReadonlyMap<ThreadId, string>;
  readonly handleWorkspaceActivityVisibleThreadIdsChange: (ids: readonly ThreadId[]) => void;
  readonly setActivityOffscreenIds: React.Dispatch<React.SetStateAction<ReadonlySet<ThreadId>>>;
  readonly renderThreadHoverCardPopup: (
    thread: SidebarThreadSummary,
    hoverAnchorId: string,
    isActive: boolean,
    pullRequests?: ReadonlyMap<ThreadId, ThreadPullRequest>,
  ) => ReactNode;
  readonly handlePrimaryNewThread: () => void;
  readonly handleStartAddProject: () => void;
  readonly showRailSpacesPanel: boolean;
  readonly renderRailSpacesPanel: () => ReactNode;
  readonly spaces: readonly Space[];
  readonly activeSpaceId: SpaceId | null;
  readonly spaceActivityById: ReadonlyMap<SpaceId | null, SpaceActivityTone>;
  readonly voidSpace: VoidSpacePresentation;
  readonly handleSelectSpace: (spaceId: SpaceId | null) => void;
  readonly openSpaceCreator: (initialProjectId?: ProjectId) => void;
  readonly openSpaceEditor: (spaceId: SpaceId) => void;
  readonly handleDeleteSpace: (spaceId: SpaceId) => Promise<void>;
  readonly handleReorderSpaces: (
    orderedSpaceIds: ReadonlyArray<SpaceId>,
    movedSpaceId: SpaceId,
  ) => void;
  readonly handleRenameSpace: (space: Space, name: string) => Promise<void>;
  readonly openVoidEditor: () => void;
  readonly handleRenameVoid: (name: string) => void;
  readonly resetVoidSpace: () => void;
  readonly handleMoveProjectToSpace: (
    projectId: ProjectId,
    spaceId: SpaceId | null,
  ) => Promise<void>;
  readonly jumpShortcutLabelForSpaceTab: (tabIndex: number) => string | null;
  readonly workspaceProjects: readonly WorkspaceProjectEntry[];
  readonly allProjectsExpanded: boolean;
  readonly focusedProjectId: ProjectId | null;
  readonly handleToggleProjects: () => void;
  readonly unreadSidebarThreads: readonly SidebarThreadSummary[];
  readonly appSettings: AppSettings;
  readonly updateSettings: (patch: Partial<AppSettings>) => void;
  readonly isManualProjectSorting: boolean;
  readonly projectDnDSensors: ReturnType<typeof useSensors>;
  readonly projectCollisionDetection: CollisionDetection;
  readonly handleProjectDragStart: (event: DragStartEvent) => void;
  readonly handleProjectDragEnd: (event: DragEndEvent) => void;
  readonly handleProjectDragCancel: (event: DragCancelEvent) => void;
  readonly projectById: ReadonlyMap<ProjectId, Project>;
  readonly standardProjectSidebarDataById: ReadonlyMap<ProjectId, SidebarDerivedProjectData>;
  readonly projectCwdById: ReadonlyMap<ProjectId, string>;
  readonly draggingProjectKey: string | null;
  readonly renderWorkspaceProject: (
    entry: WorkspaceProjectEntry,
    handle: SortableProjectHandleProps | null,
    pullRequests: ReadonlyMap<ThreadId, ThreadPullRequest>,
  ) => ReactNode;
  readonly projectEmptyState: ProjectEmptyState;
  readonly activeSpace: Space | null;
  readonly allStandardProjectsBase: readonly Project[];
  readonly openSpaceProjectPicker: (spaceId: SpaceId) => void;
  readonly showProjectTree: boolean;
  readonly snoozedSidebarThreads: readonly SidebarThreadSummary[];
  readonly renderSnoozedThreadRow: (thread: SidebarThreadSummary) => ReactNode;
  readonly setClassicSnoozedVisibleThreadIds: React.Dispatch<
    React.SetStateAction<readonly ThreadId[]>
  >;
  readonly chatsSectionVisible: boolean;
  readonly chatSectionExpanded: boolean;
  readonly setChatSectionExpanded: React.Dispatch<React.SetStateAction<boolean>>;
  readonly handleCreateHomeChat: () => Promise<void>;
  readonly newChatShortcutLabel: string | null;
  readonly mergedChatRows: readonly unknown[];
  readonly renderedChatEntries: ReadonlyArray<{
    readonly rowId: string;
    readonly row: {
      readonly thread: SidebarThreadSummary;
      readonly workspaceEntry: WorkspaceThreadEntry;
    };
  }>;
  readonly visibleThreadJumpLabelByKey: ReadonlyMap<string, string>;
  readonly renderRemoteThreadHoverCard: (
    entry: WorkspaceThreadEntry,
  ) => ((anchorId: string) => ReactNode) | undefined;
  readonly visibleChatThreadIds: readonly ThreadId[];
  readonly canShowMoreChatThreads: boolean;
  readonly canShowLessChatThreads: boolean;
  readonly chatThreadListEffectiveExtraPages: number;
  readonly setChatThreadListExtraPages: React.Dispatch<React.SetStateAction<number>>;
  readonly showDebugFeatureFlagsMenu: boolean;
}

export function SidebarShellLayout(props: SidebarShellLayoutProps) {
  const { t } = useTranslation();
  const {
    isMobile,
    setSidebarContentElement,
    setMobileRailElement,
    railCustomizeAnchor,
    isCustomizingNav,
    setIsCustomizingNav,
    railItems,
    railShortcutItems,
    railMoreMenuProps,
    railCustomizeItems,
    handleRailItemReorder,
    handleRailItemVisibleChange,
    railShortcutCustomizeItems,
    handleRailShortcutReorder,
    handleRailShortcutVisibleChange,
    handleNavContextMenu,
    projectRunDiscoveryReady,
    navigate,
    openBugReport,
    sidebarHelpMenuProps,
    showDesktopUpdateButton,
    desktopUpdateState,
    installingDesktopUpdate,
    handleDesktopUpdateButtonClick,
    showArm64IntelBuildWarning,
    arm64IntelBuildWarningDescription,
    desktopUpdateButtonAction,
    desktopUpdateButtonDisabled,
    isOnSettings,
    activeSettingsSection,
    settingsAccountSummary,
    workspaceSurfaceHref,
    settingsSectionSearch,
    showRailAutomationsPanel,
    automationCreateOpen,
    setAutomationCreateOpen,
    showRailMatesPanel,
    groupsSectionVisible,
    isOnGroups,
    handleSidebarViewChange,
    prewarmSidebarViewTarget,
    searchShortcutLabel,
    setSearchPaletteOpen,
    activityViewEnabled,
    hasUnreadActivity,
    activityShortcutLabel,
    setActivityViewEnabledSmoothly,
    sidebarSurfaceKey,
    panelSidebarNavIds,
    sidebarNavDescriptors,
    newChatDefault,
    openNewCoordinator,
    groupProjects,
    remoteGroupProjects,
    groupProjectSidebarDataById,
    threadsHydrated,
    visualActiveSidebarThreadId,
    threadSortMenuProps,
    renderThreadRow,
    renderListSectionHeader,
    renderPinnedThreadsSection,
    activateThreadFromSidebarIntent,
    setProjectAgentDialogState,
    handleProjectContextMenu,
    activityThreads,
    activityProjectById,
    externalActivityRows,
    activityActiveThreadId,
    activityPinnedThreadIdSet,
    activityVisualActiveThreadId,
    activitySettledOverrideByThreadId,
    activityChildThreadNesting,
    activityScope,
    setActivityScope,
    activityGroupMode,
    setActivityGroupMode,
    resolveThreadStatusForSidebar,
    openThreadPullRequest,
    setThreadSettledWithToast,
    setThreadSnoozedUntil,
    toggleThreadPinned,
    archiveThreadWithUndo,
    markThreadVisited,
    openRenameThreadDialog,
    handleThreadRenamePointerUp,
    handleThreadContextMenu,
    prByThreadId,
    activityThreadJumpLabelByThreadId,
    handleWorkspaceActivityVisibleThreadIdsChange,
    setActivityOffscreenIds,
    renderThreadHoverCardPopup,
    handlePrimaryNewThread,
    handleStartAddProject,
    showRailSpacesPanel,
    renderRailSpacesPanel,
    spaces,
    activeSpaceId,
    spaceActivityById,
    voidSpace,
    handleSelectSpace,
    openSpaceCreator,
    openSpaceEditor,
    handleDeleteSpace,
    handleReorderSpaces,
    handleRenameSpace,
    openVoidEditor,
    handleRenameVoid,
    resetVoidSpace,
    handleMoveProjectToSpace,
    jumpShortcutLabelForSpaceTab,
    workspaceProjects,
    allProjectsExpanded,
    focusedProjectId,
    handleToggleProjects,
    unreadSidebarThreads,
    appSettings,
    updateSettings,
    isManualProjectSorting,
    projectDnDSensors,
    projectCollisionDetection,
    handleProjectDragStart,
    handleProjectDragEnd,
    handleProjectDragCancel,
    projectById,
    standardProjectSidebarDataById,
    projectCwdById,
    draggingProjectKey,
    renderWorkspaceProject,
    projectEmptyState,
    activeSpace,
    allStandardProjectsBase,
    openSpaceProjectPicker,
    showProjectTree,
    snoozedSidebarThreads,
    renderSnoozedThreadRow,
    setClassicSnoozedVisibleThreadIds,
    chatsSectionVisible,
    chatSectionExpanded,
    setChatSectionExpanded,
    handleCreateHomeChat,
    newChatShortcutLabel,
    mergedChatRows,
    renderedChatEntries,
    visibleThreadJumpLabelByKey,
    renderRemoteThreadHoverCard,
    visibleChatThreadIds,
    canShowMoreChatThreads,
    canShowLessChatThreads,
    chatThreadListEffectiveExtraPages,
    setChatThreadListExtraPages,
    showDebugFeatureFlagsMenu,
  } = props;

  const railMoreMenu = <AppRailMoreMenu {...railMoreMenuProps} />;

  const appRailProps = {
    items: railItems,
    shortcuts: railShortcutItems,
    moreSlot: railMoreMenu,
    bottomItems: [],
    bottomSlot: (
      <>
        <AppRailUsage
          deferUsage={!projectRunDiscoveryReady}
          onOpenUsageSettings={() => {
            void navigate({ to: "/settings", search: { section: "usage", computer: "local" } });
          }}
        />
        <SidebarIconButton
          icon={BugReportIcon}
          iconClassName={APP_RAIL_GLYPH_CLASS_NAME}
          className={appRailButtonClassName(false)}
          label={t("workspace:reportABug")}
          tooltip={t("workspace:reportABug")}
          tooltipSide="right"
          onClick={openBugReport}
        />
        <SidebarHelpMenu inRail {...sidebarHelpMenuProps} />
        {showDesktopUpdateButton && desktopUpdateState ? (
          <DesktopUpdateRailButton
            state={desktopUpdateState}
            installing={installingDesktopUpdate}
            onClick={handleDesktopUpdateButtonClick}
          />
        ) : null}
        <AccountFooterControl />
      </>
    ),
    onContextMenu: handleNavContextMenu,
  };

  const projectList = (
    <SidebarProjectList
      projects={workspaceProjects}
      projectById={projectById}
      projectData={standardProjectSidebarDataById}
      projectCwdById={projectCwdById}
      manual={isManualProjectSorting}
      draggingKey={draggingProjectKey}
      renderProject={renderWorkspaceProject}
    />
  );

  return (
    <>
      {isMobile ? null : <AppRailPortal {...appRailProps} />}
      {railCustomizeAnchor ? (
        <Popover
          open={isCustomizingNav}
          onOpenChange={(open) => {
            if (!open) setIsCustomizingNav(false);
          }}
        >
          <PopoverPopup
            anchor={railCustomizeAnchor}
            side="right"
            align="start"
            sideOffset={8}
            alignOffset={8}
            className="w-64 [&_[data-slot=popover-viewport]]:p-1.5"
          >
            <SidebarCustomizeHeader onDone={() => setIsCustomizingNav(false)} />
            <SidebarCustomizeList
              items={railCustomizeItems}
              onReorder={handleRailItemReorder}
              onVisibleChange={handleRailItemVisibleChange}
            />
            {railShortcutCustomizeItems.length > 0 ? (
              <>
                <div className={cn(SIDEBAR_SECTION_LABEL_CLASS_NAME, "ps-2 pt-2.5 pb-1")}>
                  {t("workspace:shortcuts")}
                </div>
                <SidebarCustomizeList
                  items={railShortcutCustomizeItems}
                  onReorder={handleRailShortcutReorder}
                  onVisibleChange={handleRailShortcutVisibleChange}
                />
              </>
            ) : null}
          </PopoverPopup>
        </Popover>
      ) : null}
      <div className={isMobile ? "flex min-h-0 flex-1" : "contents"}>
        {isMobile ? (
          <div ref={setMobileRailElement} className="flex shrink-0">
            <AppRail {...appRailProps} />
          </div>
        ) : null}
        <div className={isMobile ? "flex min-h-0 min-w-0 flex-1 flex-col" : "contents"}>
          <SidebarContent
            ref={setSidebarContentElement}
            className={cn("gap-0 font-system-ui", showRailMatesPanel && "h-full")}
          >
            {showArm64IntelBuildWarning && arm64IntelBuildWarningDescription ? (
              <SidebarGroup className="px-2 pt-2 pb-0">
                <Alert variant="warning" className="rounded-2xl border-warning/40 bg-warning/8">
                  <TriangleAlertIcon />
                  <AlertTitle>{t("workspace:arm_intelBuildTitle")}</AlertTitle>
                  <AlertDescription>{arm64IntelBuildWarningDescription}</AlertDescription>
                  {desktopUpdateButtonAction !== "none" ? (
                    <AlertAction>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={desktopUpdateButtonDisabled}
                        onClick={handleDesktopUpdateButtonClick}
                      >
                        {desktopUpdateButtonAction === "download"
                          ? t("workspace:arm_preparingBuild")
                          : desktopUpdateButtonAction === "install"
                            ? t("workspace:arm_updateBuild")
                            : t("workspace:arm_checkForUpdate")}
                      </Button>
                    </AlertAction>
                  ) : null}
                </Alert>
              </SidebarGroup>
            ) : null}
            {isOnSettings ? (
              <SidebarGroup className="p-0">
                <SidebarPanelTitle title={t("workspace:toast_settings")} />
                <SettingsSidebarNav
                  activeSection={activeSettingsSection}
                  accountsNeedingSignIn={settingsAccountSummary?.needingSignIn}
                  searchContext={{ accounts: settingsAccountSummary?.searchAccounts }}
                  onSelectSection={(section, options) => {
                    void navigate({
                      to: "/settings",
                      search: (previous) => ({
                        ...(workspaceSurfaceHref === null
                          ? previous
                          : { computer: settingsSectionSearch.environment }),
                        ...settingsPageSearch(section, options?.target),
                      }),
                    });
                  }}
                />
              </SidebarGroup>
            ) : showRailAutomationsPanel ? (
              <Suspense fallback={null}>
                <LazyRailAutomationsPanel
                  createOpen={automationCreateOpen}
                  onCreateOpenChange={setAutomationCreateOpen}
                />
              </Suspense>
            ) : showRailMatesPanel ? (
              <MatesSidebar />
            ) : (
              <>
                <div className="flex items-center gap-1 pt-1.5 pb-1 pr-2.5 pl-1.5">
                  <SidebarSurfacePicker
                    views={["threads", ...(groupsSectionVisible ? (["groups"] as const) : [])]}
                    activeView={isOnGroups ? "groups" : "threads"}
                    onSelectView={handleSidebarViewChange}
                    onPrewarmView={prewarmSidebarViewTarget}
                  />
                  <div className="ml-auto flex items-center gap-1.5">
                    <SidebarIconButton
                      icon={SearchIcon}
                      label={t("workspace:primaryActions_search")}
                      glyph="leading"
                      size="header"
                      tooltip={
                        searchShortcutLabel
                          ? t("workspace:search", { value0: searchShortcutLabel })
                          : t("workspace:primaryActions_search")
                      }
                      tooltipSide="bottom"
                      onClick={() => {
                        setSearchPaletteOpen(true);
                      }}
                    />
                    {!isOnGroups ? (
                      <SidebarActivityBellButton
                        active={activityViewEnabled}
                        showUnreadDot={hasUnreadActivity}
                        shortcutLabel={activityShortcutLabel}
                        onClick={() => setActivityViewEnabledSmoothly(!activityViewEnabled)}
                      />
                    ) : null}
                  </div>
                </div>
                <div key={sidebarSurfaceKey} className="sidebar-surface-enter">
                  {!isOnGroups ? (
                    <SidebarGroup
                      className="px-1.5 pt-1 pb-1.5"
                      onContextMenu={handleNavContextMenu}
                    >
                      <SidebarMenu className="gap-0.5">
                        {panelSidebarNavIds.map((id) => {
                          const item = sidebarNavDescriptors[id];
                          return (
                            <SidebarPrimaryAction
                              key={id}
                              tourAnchor={id}
                              icon={item.icon}
                              {...(item.iconClassName ? { iconClassName: item.iconClassName } : {})}
                              label={item.label}
                              active={item.active}
                              badge={item.badge}
                              onClick={item.onClick}
                              {...(item.onMouseEnter ? { onMouseEnter: item.onMouseEnter } : {})}
                              {...(item.onFocus ? { onFocus: item.onFocus } : {})}
                            />
                          );
                        })}
                      </SidebarMenu>
                    </SidebarGroup>
                  ) : null}

                  {isOnGroups ? (
                    <SidebarGroupsSurface
                      defaultModelSelection={resolveDraftFallbackModelSelection({
                        projectDefault: null,
                        newChatDefault,
                      })}
                      onCreated={openNewCoordinator}
                      groupProjects={groupProjects}
                      remoteProjects={remoteGroupProjects.map((entry) => (
                        <SidebarMenuItem key={entry.key}>
                          {renderWorkspaceProject(entry, null, prByThreadId)}
                        </SidebarMenuItem>
                      ))}
                      projectSidebarDataById={groupProjectSidebarDataById}
                      threadsHydrated={threadsHydrated}
                      visualActiveThreadId={visualActiveSidebarThreadId}
                      threadSortMenuProps={threadSortMenuProps}
                      renderThreadRow={renderThreadRow}
                      renderListSectionHeader={renderListSectionHeader}
                      renderPinnedThreadsSection={renderPinnedThreadsSection}
                      onOpenThread={activateThreadFromSidebarIntent}
                      onOpenGroupSettings={(projectId, mode, options) => {
                        setProjectAgentDialogState({ projectId, mode, ...options });
                      }}
                      onProjectContextMenu={handleProjectContextMenu}
                    />
                  ) : activityViewEnabled ? (
                    <SidebarGroup className="px-1.5 py-1.5">
                      <SidebarActivityView
                        threads={activityThreads}
                        projectById={activityProjectById}
                        externalRows={externalActivityRows}
                        activeThreadId={activityActiveThreadId}
                        pinnedThreadIdSet={activityPinnedThreadIdSet}
                        visualActiveThreadId={activityVisualActiveThreadId}
                        settledOverrideByThreadId={activitySettledOverrideByThreadId}
                        childThreadNesting={activityChildThreadNesting}
                        threadsHydrated={threadsHydrated}
                        scopeSelection={activityScope}
                        onScopeSelectionChange={setActivityScope}
                        groupMode={activityGroupMode}
                        onChangeGroupMode={setActivityGroupMode}
                        resolveThreadStatus={resolveThreadStatusForSidebar}
                        onOpenThread={activateThreadFromSidebarIntent}
                        onOpenThreadPullRequest={openThreadPullRequest}
                        onSetThreadSettled={setThreadSettledWithToast}
                        onReturnSnoozedThread={(threadId) => setThreadSnoozedUntil(threadId, null)}
                        onToggleThreadPinned={toggleThreadPinned}
                        onArchiveThread={(threadId) => void archiveThreadWithUndo(threadId)}
                        onMarkThreadRead={markThreadVisited}
                        onRenameThread={openRenameThreadDialog}
                        onThreadRenamePointerUp={handleThreadRenamePointerUp}
                        onThreadContextMenu={(threadId, position) => {
                          void handleThreadContextMenu(threadId, position);
                        }}
                        onProjectContextMenu={handleProjectContextMenu}
                        prByThreadId={prByThreadId}
                        threadJumpLabelByThreadId={activityThreadJumpLabelByThreadId}
                        onVisibleThreadIdsChange={handleWorkspaceActivityVisibleThreadIdsChange}
                        onOffscreenThreadIdsChange={setActivityOffscreenIds}
                        renderThreadHoverCard={(thread, anchorId) =>
                          renderThreadHoverCardPopup(
                            thread,
                            anchorId,
                            activityActiveThreadId === thread.id,
                          )
                        }
                        onCreateChat={handlePrimaryNewThread}
                        onAddProject={handleStartAddProject}
                      />
                    </SidebarGroup>
                  ) : showRailSpacesPanel ? (
                    renderRailSpacesPanel()
                  ) : (
                    <SidebarGroup className="px-1.5 py-1.5">
                      <SpaceSwitcher
                        spaces={spaces}
                        activeSpaceId={activeSpaceId}
                        activityBySpaceId={spaceActivityById}
                        voidSpace={voidSpace}
                        onSelect={handleSelectSpace}
                        onCreate={() => openSpaceCreator()}
                        onEdit={(space) => openSpaceEditor(space.id)}
                        onDelete={(space) => void handleDeleteSpace(space.id)}
                        onReorder={handleReorderSpaces}
                        onRenameSpace={(space, name) => void handleRenameSpace(space, name)}
                        onEditVoid={openVoidEditor}
                        onRenameVoid={handleRenameVoid}
                        onResetVoid={resetVoidSpace}
                        onDropProject={(projectId, spaceId) =>
                          void handleMoveProjectToSpace(projectId, spaceId)
                        }
                        jumpShortcutLabelForTab={jumpShortcutLabelForSpaceTab}
                      />
                      {renderPinnedThreadsSection()}
                      {renderListSectionHeader(
                        t("workspace:sections_projects"),
                        <>
                          {workspaceProjects.length > 0 ? (
                            <SidebarIconButton
                              icon={allProjectsExpanded ? CollapseAllIcon : ExpandAllIcon}
                              label={
                                allProjectsExpanded
                                  ? focusedProjectId
                                    ? t("workspace:collapseAllProjectsExceptTheActiveProject")
                                    : t("workspace:collapse_collapseAllProjects")
                                  : t("workspace:collapse_expandAllProjects")
                              }
                              className="disabled:cursor-default disabled:opacity-45"
                              onClick={handleToggleProjects}
                              tooltip={
                                allProjectsExpanded
                                  ? focusedProjectId
                                    ? t("workspace:collapseAllProjectsExceptTheActiveChatSProject")
                                    : t("workspace:collapse_collapseAllProjects")
                                  : t("workspace:collapse_expandAllProjects")
                              }
                              tooltipSide="bottom"
                            />
                          ) : null}
                          <SidebarMarkAllReadButton
                            disabled={unreadSidebarThreads.length === 0}
                            onMarkAllRead={() =>
                              markActivityThreadsRead(unreadSidebarThreads, markThreadVisited)
                            }
                          />
                          <ProjectSortMenu
                            projectSortOrder={appSettings.sidebarProjectSortOrder}
                            onProjectSortOrderChange={(sortOrder) => {
                              updateSettings({ sidebarProjectSortOrder: sortOrder });
                            }}
                            {...threadSortMenuProps}
                          />
                          <SidebarIconButton
                            icon={AddPlusIcon}
                            label={t("workspace:sections_addProject")}
                            onClick={handleStartAddProject}
                            tooltip={t("workspace:sections_addProject")}
                            tooltipSide="right"
                          />
                        </>,
                        { revealOnHover: false },
                      )}

                      {isManualProjectSorting ? (
                        <DndContext
                          sensors={projectDnDSensors}
                          collisionDetection={projectCollisionDetection}
                          modifiers={[restrictToVerticalAxis, restrictToFirstScrollableAncestor]}
                          onDragStart={handleProjectDragStart}
                          onDragEnd={handleProjectDragEnd}
                          onDragCancel={handleProjectDragCancel}
                        >
                          {projectList}
                        </DndContext>
                      ) : (
                        projectList
                      )}

                      {projectEmptyState === "loading" && (
                        <div
                          className="space-y-2 px-2 pt-4"
                          aria-live="polite"
                          aria-label={t("workspace:emptyStates_loadingProjectsAriaLabel")}
                        >
                          <div className="text-center text-ui text-muted-foreground">
                            {t("workspace:emptyStates_loadingProjects")}
                          </div>
                          <div className="mx-auto grid w-full max-w-42 gap-1.5 opacity-70">
                            <div className="h-2 rounded-full bg-muted/55 animate-pulse" />
                            <div className="mx-auto h-2 w-4/5 rounded-full bg-muted/40 animate-pulse" />
                            <div className="mx-auto h-2 w-3/5 rounded-full bg-muted/30 animate-pulse" />
                          </div>
                        </div>
                      )}

                      {projectEmptyState === "empty" && (
                        <SpaceEmptyState
                          space={activeSpace}
                          hasProjectsElsewhere={allStandardProjectsBase.length > 0}
                          onMoveProjects={() => {
                            if (activeSpace) openSpaceProjectPicker(activeSpace.id);
                          }}
                        />
                      )}
                    </SidebarGroup>
                  )}
                </div>
              </>
            )}
            {showProjectTree && snoozedSidebarThreads.length > 0 ? (
              <SidebarGroup className="px-1.5 pt-1 pb-2">
                <SidebarSnoozedThreadsSection
                  threads={snoozedSidebarThreads}
                  renderThreadRow={renderSnoozedThreadRow}
                  onVisibleThreadIdsChange={setClassicSnoozedVisibleThreadIds}
                />
              </SidebarGroup>
            ) : null}
            {showProjectTree && chatsSectionVisible ? (
              <SidebarGroup className="sidebar-surface-enter px-1.5 pt-1 pb-2">
                <div className="group/collapsible">
                  <div className="group/project-header relative">
                    <SidebarMenuButton
                      size="sm"
                      aria-expanded={chatSectionExpanded}
                      className={cn(
                        SIDEBAR_HEADER_ROW_CLASS_NAME,
                        SIDEBAR_ROW_IDLE_TEXT_CLASS_NAME,
                        SIDEBAR_ROW_HOVER_CLASS_NAME,
                        "cursor-pointer",
                      )}
                      onClick={() => setChatSectionExpanded((current) => !current)}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter" && event.key !== " ") return;
                        event.preventDefault();
                        setChatSectionExpanded((current) => !current);
                      }}
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
                        <span className="truncate font-system-ui text-ui font-normal text-muted-foreground">
                          {t("workspace:general_chats")}
                        </span>
                        <DisclosureChevron
                          open={chatSectionExpanded}
                          className="text-[var(--color-text-foreground-tertiary)]"
                        />
                      </div>
                    </SidebarMenuButton>
                    <SidebarSectionToolbar placement="overlay" revealOnHover>
                      <ChatSortMenu {...threadSortMenuProps} />
                      <SidebarIconButton
                        icon={NewThreadIcon}
                        label={t("workspace:newChatHome_openNewChatHome")}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          void handleCreateHomeChat();
                        }}
                        tooltip={
                          newChatShortcutLabel
                            ? t("workspace:newChat", { value0: newChatShortcutLabel })
                            : t("workspace:sections_newChat")
                        }
                        tooltipSide="top"
                      />
                    </SidebarSectionToolbar>
                  </div>

                  <div className={cn(disclosureShellClassName(chatSectionExpanded), "pt-1")}>
                    <div className={DISCLOSURE_INNER_CLASS}>
                      <SidebarMenu
                        className={cn("gap-1", disclosureContentClassName(chatSectionExpanded))}
                      >
                        {mergedChatRows.length > 0 ? (
                          renderedChatEntries.map((entry) =>
                            entry.row.workspaceEntry.session ? (
                              <SidebarMenuItem key={entry.rowId}>
                                <WorkspaceThreadRow
                                  entry={entry.row.workspaceEntry}
                                  threadJumpLabel={
                                    visibleThreadJumpLabelByKey.get(entry.rowId) ?? null
                                  }
                                  topLevel
                                  renderHoverCard={renderRemoteThreadHoverCard(
                                    entry.row.workspaceEntry,
                                  )}
                                />
                              </SidebarMenuItem>
                            ) : (
                              renderThreadRow(entry.row.thread, visibleChatThreadIds, true)
                            ),
                          )
                        ) : (
                          <div className="px-2 py-2 text-ui text-[var(--color-text-foreground-tertiary)]">
                            {t("workspace:emptyStates_noChats")}
                          </div>
                        )}
                        {canShowMoreChatThreads || canShowLessChatThreads ? (
                          <SidebarMenuItem className="w-full">
                            <div className="flex w-full items-center gap-1">
                              {canShowMoreChatThreads ? (
                                <SidebarMenuButton
                                  size="sm"
                                  className="h-7 flex-1 justify-start rounded-lg pr-2 pl-8 text-left text-ui font-normal text-muted-foreground hover:bg-transparent hover:text-foreground active:bg-transparent active:text-foreground"
                                  onMouseDown={preventFocusOnMouseDown}
                                  onClick={() =>
                                    setChatThreadListExtraPages(
                                      chatThreadListEffectiveExtraPages + 1,
                                    )
                                  }
                                >
                                  <span>{t("workspace:timeline_showMore")}</span>
                                </SidebarMenuButton>
                              ) : null}
                              {canShowLessChatThreads ? (
                                <SidebarMenuButton
                                  size="sm"
                                  className={cn(
                                    "h-7 justify-start rounded-lg text-left text-ui font-normal text-muted-foreground hover:bg-transparent hover:text-foreground active:bg-transparent active:text-foreground",
                                    canShowMoreChatThreads
                                      ? "w-auto flex-none px-2"
                                      : "flex-1 pr-2 pl-8",
                                  )}
                                  onMouseDown={preventFocusOnMouseDown}
                                  onClick={() =>
                                    setChatThreadListExtraPages(
                                      Math.max(0, chatThreadListEffectiveExtraPages - 1),
                                    )
                                  }
                                >
                                  <span>{t("workspace:timeline_showLess")}</span>
                                </SidebarMenuButton>
                              ) : null}
                            </div>
                          </SidebarMenuItem>
                        ) : null}
                      </SidebarMenu>
                    </div>
                  </div>
                </div>
              </SidebarGroup>
            ) : null}
          </SidebarContent>

          <SidebarFooter className="gap-2 border-sidebar-border border-t-0 p-2 pt-0 font-system-ui">
            <SidebarMenu>
              <SidebarMenuItem>
                <div className="flex flex-col gap-1">
                  {DebugFeatureFlagsMenu && showDebugFeatureFlagsMenu && !isOnSettings ? (
                    <Suspense fallback={null}>
                      <DebugFeatureFlagsMenu />
                    </Suspense>
                  ) : null}
                </div>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarFooter>
        </div>
      </div>
    </>
  );
}
