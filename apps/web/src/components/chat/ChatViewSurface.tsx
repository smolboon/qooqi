import type {
  EditorId,
  MessageId,
  ModelSelection,
  ProjectAgentSummary,
  ProjectId,
  ProjectScript,
  ProviderStartOptions,
  ResolvedKeybindingsConfig,
  RuntimeMode,
  ServerProviderStatus,
  ThreadId,
  TurnId,
} from "@qooqi/contracts";
import type { LegendListRef } from "@legendapp/list/react";
import { isSidechatThread } from "@qooqi/shared/sidechatThread";
import {
  Suspense,
  lazy,
  type ComponentProps,
  type DragEventHandler,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "~/i18n";
import { Translation } from "~/i18n/Translation";
import { isDesktopPresentation } from "~/lib/hosts/workspacePresentation";
import type { RateLimitStatus } from "~/lib/rateLimitStatus";
import { cn } from "~/lib/utils";
import { readNativeApi } from "~/nativeApi";
import type { AppSettings } from "../../appSettings";
import type { DraftThreadEnvMode } from "../../composerDraftStore";
import type { useHandleNewThread } from "../../hooks/useHandleNewThread";
import type { RepoDiffTotals } from "../../hooks/useRepoDiffTotals";
import { shortcutLabelForCommand } from "../../keybindings";
import type { ContextWindowSelectionStatus, ContextWindowSnapshot } from "../../lib/contextWindow";
import { addSelectionToSide, startSelectionChat } from "../../lib/selectionChat";
import type { ThreadHandoffTarget } from "../../lib/threadHandoff";
import { AutomationDialog } from "../../routes/-automations.shared";
import type { ActiveTaskListState, LatestProposedPlanState } from "../../session-logic";
import type { Project, Thread } from "../../types";
import type BranchToolbar from "../BranchToolbar";
import {
  resolveThreadDetailHydration,
  resolveWorkingLabel,
  type PullRequestDialogState,
} from "../ChatView.logic";
import { PullRequestThreadDialog } from "../PullRequestThreadDialog";
import { RenameThreadDialog } from "../RenameThreadDialog";
import { resolveThreadProjectLabel } from "../Sidebar.logic";
import { SidebarHeaderNavigationControls } from "../SidebarHeaderNavigationControls";
import { SponsorLandingBanner } from "../SponsorLandingBanner";
import { ThreadWorktreeHandoffDialog } from "../ThreadWorktreeHandoffDialog";
import { SidebarHeaderTrigger } from "../ui/sidebar";
import { AmbientRailSlot } from "./AmbientRailSlot";
import { ChatHeader, type ChatPaneChrome } from "./ChatHeader";
import {
  CHAT_SURFACE_HEADER_DIVIDER_CLASS_NAME,
  CHAT_SURFACE_HEADER_HEIGHT_CLASS,
  CHAT_SURFACE_HEADER_PADDING_X_CLASS,
  CHAT_SURFACE_HEADER_ROW_CLASS_NAME,
} from "./chatHeaderControls";
import { ChatSurfaceHeader } from "./ChatSurfaceHeader";
import { ChatTranscriptPane } from "./ChatTranscriptPane";
import type { ChatTranscriptSlotInput } from "./chatTranscriptSlot";
import {
  CHAT_BACKGROUND_CLASS_NAME,
  CHAT_COLUMN_FRAME_CLASS_NAME,
  CHAT_COLUMN_GUTTER_CLASS_NAME,
  ENVIRONMENT_CONTENT_INSET_MOTION_CLASS,
  FILE_DROP_HIGHLIGHT_CLASS_NAME,
} from "./composerPickerStyles";
import { ComposerSlashStatusDialog } from "./ComposerSlashStatusDialog";
import { ComputerPreviewPopover } from "./ComputerPreviewPopover";
import { EmptyChatBackdrop } from "./EmptyChatBackdrop";
import { EmptyChatHero } from "./EmptyChatHero";
import { EnvironmentPanel, type EnvironmentPanelProps } from "./environment/EnvironmentPanel";
import { ExpandedImageOverlay } from "./ExpandedImageOverlay";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { GroupPausedBanner } from "./group/GroupPausedBanner";
import type { GroupSettingsSection } from "./group/groupSettingsDialog.logic";
import type { MessagesTimelineController } from "./MessagesTimeline";
import { OpenThreadTabStrip } from "./OpenThreadTabStrip";
import { CoordinatorSuggestions } from "./project/CoordinatorSuggestions";
import { useProjectAgentSummariesStore } from "./project/useProjectAgentSummaries";
import { ProjectPicker } from "./ProjectPicker";
import { ProviderHealthBanner } from "./ProviderHealthBanner";
import { ThreadErrorBanner } from "./ThreadErrorBanner";
import { ThreadDetailHydrationState } from "./ThreadDetailHydrationState";
import { ChatThreadFindHost } from "./ThreadFindBar";
import type { ThreadFindHighlightStore, ThreadFindMatch } from "./threadFind.logic";
import { TranscriptSelectionActionLayer } from "./TranscriptSelectionActionLayer";
import type { useChatAutomationSetup } from "./useChatAutomationSetup";
import type { useChatLocalDispatch } from "./useChatLocalDispatch";
import type { useChatPendingInteractions } from "./useChatPendingInteractions";
import type { useChatProjectScripts } from "./useChatProjectScripts";
import type { useChatTerminalController } from "./useChatTerminalController";
import type { useChatTimelineMessages } from "./useChatTimelineMessages";
import type { useChatTranscriptScroll } from "./useChatTranscriptScroll";
import type { useChatWorkLog } from "./useChatWorkLog";
import type { useTranscriptAssistantSelectionAction } from "./useTranscriptAssistantSelectionAction";

const PlanSidebar = lazy(() => import("../PlanSidebar"));
const LazyProjectPanel = lazy(() =>
  import("./project/ProjectPanel").then((module) => ({ default: module.ProjectPanel })),
);
function ProjectPanel(props: ComponentProps<typeof LazyProjectPanel>) {
  return (
    <Suspense fallback={null}>
      <LazyProjectPanel {...props} />
    </Suspense>
  );
}
const LibraryPanel = lazy(() =>
  import("./group/LibraryPanel").then((module) => ({
    default: module.LibraryPanel,
  })),
);
// Lazy so xterm and its addons (~223 KB gzip) stay out of the initial chat bundle until a terminal is opened.
const ThreadTerminalDrawer = lazy(() => import("../ThreadTerminalDrawer"));

export function ChatViewEmptyThreadShell(props: {
  hideHeader: boolean;
  desktopTopBarTrafficLightGutterClassName: string;
  desktopTopBarWindowControlsGutterClassName: string;
}) {
  const { t } = useTranslation();

  return (
    <div
      className={cn(
        "flex min-h-0 min-w-0 flex-1 flex-col text-muted-foreground",
        CHAT_BACKGROUND_CLASS_NAME,
      )}
    >
      {!props.hideHeader && !isDesktopPresentation && (
        <header className={cn(CHAT_SURFACE_HEADER_DIVIDER_CLASS_NAME, "px-3 py-2 md:hidden")}>
          <div className="flex items-center gap-2">
            <SidebarHeaderTrigger className="size-7 shrink-0" />
            <span className="text-ui-lg font-medium text-[var(--color-text-foreground)]">
              {t("chat:views_threads")}
            </span>
          </div>
        </header>
      )}
      {!props.hideHeader && isDesktopPresentation && (
        <div
          className={cn(
            CHAT_SURFACE_HEADER_ROW_CLASS_NAME,
            "drag-region px-5",
            props.desktopTopBarTrafficLightGutterClassName,
            props.desktopTopBarWindowControlsGutterClassName,
          )}
        >
          <SidebarHeaderNavigationControls />
          <span className="text-ui leading-snug text-[var(--color-text-foreground-tertiary)]">
            {t("chat:noActiveThread")}
          </span>
        </div>
      )}
      <div className="flex flex-1 items-center justify-center">
        <div className="text-center">
          <p className="text-ui leading-snug">{t("chat:selectAThreadOrCreateANewOneTo")}</p>
        </div>
      </div>
    </div>
  );
}

export interface ChatViewSurfaceProps {
  threadId: ThreadId;
  activeThread: Thread;
  activeProject: Project | undefined;
  activeProjectId: ProjectId | null;
  activeProjectDisplayName: string | undefined;
  activeProjectScripts: ComponentProps<typeof ChatHeader>["activeProjectScripts"];
  lastInvokedScriptByProjectId: Record<string, string | undefined>;
  hideHeader: boolean;
  headerAtWindowEdge: boolean;
  paneChrome: ChatPaneChrome | null;
  surfaceMode: "single" | "split";
  isEditorRail: boolean;
  isInactiveSplitPane: boolean;
  isContainerLandingProject: boolean;
  isHomeChatContainer: boolean;
  isCenteredEmptyLanding: boolean;
  isEmptyChatLanding: boolean;
  isLocalDraftThread: boolean;
  isServerThread: boolean;
  isSidechatExpired: boolean;
  isGitRepo: boolean;
  showGitActions: boolean;
  resolvedDiffOpen: boolean;
  diffDisabledReason: string | null;
  onToggleRightDock: (() => void) | undefined;
  onCloseThreadPane: (() => void) | undefined;
  showOpenThreadTabs: boolean;
  activeThreadDisplayTitle: string;
  threadBreadcrumbs: ComponentProps<typeof ChatHeader>["threadBreadcrumbs"];
  setRenameDialogOpen: (open: boolean) => void;
  renameDialogOpen: boolean;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  handoffActionLabel: string;
  handoffTargets: ReadonlyArray<ThreadHandoffTarget>;
  showProviderHandoffAction: boolean;
  settings: AppSettings;
  threadWorkspaceCwd: string | null;
  threadArtifactWorkspaceRoot: string | null;
  gitCwd: string | null;
  threadTerminalRuntimeEnv: Record<string, string>;
  canAddTerminalContextToChat: boolean;
  addTerminalContextToDraft: ComponentProps<typeof ThreadTerminalDrawer>["onAddTerminalContext"];
  repoDiffTotals: RepoDiffTotals;
  terminalController: ReturnType<typeof useChatTerminalController>;
  projectScripts: ReturnType<typeof useChatProjectScripts>;
  onRegisterCommitAndPushTrigger: (trigger: (() => void) | null) => void;
  desktopTopBarTrafficLightGutterClassName: string;
  desktopTopBarWindowControlsGutterClassName: string;
  shouldRenderChatPaneContent: boolean;
  isDragOverComposer: boolean;
  threadFindOpen: boolean;
  threadFindFocusNonce: number;
  setThreadFindOpen: (open: boolean) => void;
  handleThreadFindJump: (match: ThreadFindMatch) => void;
  threadFindHighlightStore: ThreadFindHighlightStore;
  handleThreadFindActiveMatchChange: (match: ThreadFindMatch | null) => void;
  automationState: ReturnType<typeof useChatAutomationSetup>;
  shouldShowProviderHealthBanner: boolean;
  visibleActiveProviderStatus: ServerProviderStatus | null;
  showEmptyLandingProjectPicker: boolean;
  composerSection: ReactNode;
  relocatedLeadingControls: ReactNode;
  renderTranscript: ((input: ChatTranscriptSlotInput) => ReactNode) | undefined;
  hasPendingThreadWork: boolean;
  isRevertingCheckpoint: boolean;
  composerTranscriptInsetPx: number;
  composerOverlayBottomClearancePx: number;
  threadDetailHydration: ReturnType<typeof resolveThreadDetailHydration>;
  recoverableTurnId: TurnId | null;
  turnRecoveryDisabled: boolean;
  pendingInteractions: ReturnType<typeof useChatPendingInteractions>;
  activeTurnIdForTranscript: TurnId | null;
  isWorking: boolean;
  isConnecting: boolean;
  providerDisplayName: string;
  localDispatchState: ReturnType<typeof useChatLocalDispatch>;
  activeTurnInProgress: boolean;
  activeWorkStartedAt: string | null;
  legendListRef: RefObject<LegendListRef | null>;
  timelineControllerRef: RefObject<MessagesTimelineController | null>;
  tailAnchor: { threadId: ThreadId; messageId: MessageId } | null;
  forkSource: ComponentProps<typeof ChatTranscriptPane>["forkSource"];
  isThreadTemporary: boolean;
  timelineMessages: ReturnType<typeof useChatTimelineMessages>["timelineMessages"];
  isCoordinatorConversation: boolean;
  enableComputerControl: boolean;
  onRespondToAsyncUserInput: ComponentProps<typeof ChatTranscriptPane>["onRespondToAsyncUserInput"];
  editableUserMessageId: MessageId | null;
  hasStreamingAssistantText: boolean;
  resolvedTheme: "light" | "dark";
  timestampFormat: AppSettings["timestampFormat"];
  transcriptScroll: ReturnType<typeof useChatTranscriptScroll>;
  transcriptSelectionAction: ReturnType<typeof useTranscriptAssistantSelectionAction>;
  composerOverlayHeightPx: number;
  composerOverlayRef: ReturnType<
    typeof import("./composerOverlay").useComposerOverlayHeight
  >["overlayRef"];
  composerStatusInBar: boolean;
  composerStatusTarget: HTMLElement | null;
  mateComposerStatusRow: ReactNode;
  pullRequestDialogState: (PullRequestDialogState & { threadId: ThreadId }) | null;
  environmentEnabled: boolean;
  branchToolbarProps: ComponentProps<typeof BranchToolbar>;
  projectInstructions: string;
  planSidebarOpen: boolean;
  setPlanSidebarOpen: (open: boolean) => void;
  planSidebarDismissedForTurnRef: MutableRefObject<string | null>;
  selectedModel: ComponentProps<typeof ComposerSlashStatusDialog>["selectedModel"];
  selectedPromptEffortLabel: ComponentProps<
    typeof ComposerSlashStatusDialog
  >["selectedPromptEffort"];
  interactionMode: ComponentProps<typeof ComposerSlashStatusDialog>["interactionMode"];
  activeContextWindow: ContextWindowSnapshot | null;
  activeCumulativeCostUsd: number | null;
  activeRateLimitStatus: RateLimitStatus | null;
  selectionChatEnvMode: DraftThreadEnvMode | undefined;
  selectedModelSelection: ModelSelection;
  selectedPromptEffort: string | null;
  providerOptionsForDispatch: ProviderStartOptions | undefined;
  runtimeMode: RuntimeMode;
  handleNewThread: ReturnType<typeof useHandleNewThread>["handleNewThread"];
  expandedImage: ExpandedImagePreview | null;
  closeExpandedImage: () => void;
  navigateExpandedImage: ComponentProps<typeof ExpandedImageOverlay>["onNavigate"];
  derivations: {
    timelineEntries: ComponentProps<typeof ChatTranscriptPane>["timelineEntries"];
    openAgentActivityDetail:
      | ComponentProps<typeof ChatTranscriptPane>["agentActivityDetail"]
      | undefined;
    subagentCardScan: ReturnType<typeof useChatWorkLog>["subagentCardScan"];
    runningAgents: { count: number };
    runningSubagentRun: ReturnType<typeof useChatWorkLog>["subagentCardScan"]["latestRunningCard"];
    subagentThread: ComponentProps<typeof ChatTranscriptPane>["subagentThread"];
    pinnedMessageIds: ReadonlySet<MessageId>;
    resolvedCrossTaskOrigin: ComponentProps<typeof ChatTranscriptPane>["crossTaskOrigin"];
    turnDiffSummaryByAssistantMessageId: ComponentProps<
      typeof ChatTranscriptPane
    >["turnDiffSummaryByAssistantMessageId"];
    turnTimingByTurnId: ComponentProps<typeof ChatTranscriptPane>["turnTimingByTurnId"];
    hubWorkItemsByMessageId: ComponentProps<typeof ChatTranscriptPane>["hubWorkItemsByMessageId"];
    revertTurnCountByUserMessageId: ReadonlyMap<MessageId, number>;
    goalAchievements: ComponentProps<typeof ChatTranscriptPane>["goalAchievements"];
    enteringUserMessageIds: ReadonlySet<MessageId>;
    setOpenAgentActivityId: (id: string | null) => void;
    activeGroupSummary: ProjectAgentSummary | null;
    showCoordinatorSuggestions: boolean;
    coordinatorSuggestionChips: ComponentProps<typeof CoordinatorSuggestions>["chips"];
    activeThreadIsSidechat: boolean;
    coordinatorSettingsOpen: boolean;
    coordinatorSettingsSection: GroupSettingsSection | undefined;
    setCoordinatorSettingsSection: (section: GroupSettingsSection | undefined) => void;
    setCoordinatorSettingsOpen: (open: boolean) => void;
    hubApprovalThreadIds: ThreadId[];
    activeTaskList: ActiveTaskListState | null;
    sidebarProposedPlan: LatestProposedPlanState | null;
    handoffDisabled: boolean;
  };
  composerSetup: {
    handleOpenRecoveryModelPicker: () => void;
    fastModeEnabled: boolean;
    envMode: DraftThreadEnvMode;
    envState: ComponentProps<typeof ComposerSlashStatusDialog>["envState"];
    activeRootBranch: string | null;
  };
  composerControls: {
    closeActiveThreadTabRef: MutableRefObject<(() => boolean) | null>;
    onComposerDragEnter: DragEventHandler<HTMLDivElement>;
    onComposerDragOver: DragEventHandler<HTMLDivElement>;
    onComposerDragLeave: DragEventHandler<HTMLDivElement>;
    onComposerDrop: DragEventHandler<HTMLDivElement>;
    submitAutomationDraft: () => Promise<void>;
    handleSelectProjectForEmptyDraft: ComponentProps<typeof ProjectPicker>["onSelectProject"];
    handleCreateProjectFromPickerPath: ComponentProps<
      typeof ProjectPicker
    >["onCreateProjectFromPath"];
    handleResetWorkspaceToHome: ComponentProps<typeof ProjectPicker>["onResetToHome"];
    submittingMateThread: ThreadId | null;
    onResumeTurn: () => Promise<boolean>;
    handleForkFromMessage: (messageId: MessageId) => void;
    handleEnableComputerControlFromDenial: () => void;
    onEditUserMessage: NonNullable<ComponentProps<typeof ChatTranscriptPane>["onEditUserMessage"]>;
    onSendVisualChoice: (message: string) => void;
    closeAgentActivityDetail: () => void;
    isSlashStatusDialogOpen: boolean;
    setIsSlashStatusDialogOpen: (open: boolean) => void;
    contextWindowSelectionStatus: ContextWindowSelectionStatus;
    handleConfirmWorktreeHandoff: ComponentProps<typeof ThreadWorktreeHandoffDialog>["onConfirm"];
  };
  auxiliaryPanels: {
    rightDockOpen: boolean;
    environmentHeaderState: ComponentProps<typeof ChatHeader>["environment"] | undefined;
    projectHeaderState: ComponentProps<typeof ChatHeader>["projectPanel"] | undefined;
    libraryHeaderState: ComponentProps<typeof ChatHeader>["libraryPanel"] | undefined;
    setMainContentElement: (el: HTMLDivElement | null) => void;
    contentInsetRightPx: number | undefined;
    environmentPanelBaseProps: Omit<EnvironmentPanelProps, "open" | "variant" | "branchToolbar">;
    environmentPanelVisibleEffective: boolean;
    environmentOverlayVariant: "floating" | "docked";
    previewSession: unknown;
    environmentPanelVisible: boolean;
    previewBudgetPx: number;
    projectPanelEnabled: boolean;
    activityVisit: number;
    libraryReturnHub: MutableRefObject<ProjectId | null>;
    setLibraryFromAuxiliary: (open: boolean) => void;
    projectPanelVisible: boolean;
    groupPanelDefaultModelSelection: ModelSelection;
    setProjectFromAuxiliary: (open: boolean) => void;
    libraryPanelVisible: boolean;
    hasOpenedLibrary: boolean;
  };
  secondaryActions: {
    onNewThreadFromHeader: () => void;
    handleRenameActiveThread: (newTitle: string) => Promise<void>;
    onNewEditorChat: () => void;
    onOpenEditorTerminal: () => void;
    onOpenEditorChat: (threadId: ThreadId) => Promise<void>;
    onCloseEditorTerminal: () => void;
    onRunProjectScriptFromHeader: (script: ProjectScript) => void;
    onToggleDiff: () => void;
    onCreateHandoffThread: (target: ThreadHandoffTarget) => Promise<void>;
    onContinueHandoffInThread: (target: ThreadHandoffTarget) => Promise<void>;
    onNavigateToThread: (threadId: ThreadId) => Promise<void>;
    dismissActiveProviderHealthBanner: () => void;
    dismissActiveThreadError: () => void;
    unblockThread: () => void | Promise<unknown>;
    unblockingActiveThread: boolean;
    handleRetryThreadDetailSync: () => void;
    onExpandTimelineImage: (preview: ExpandedImagePreview) => void;
    subagentRunContext: ComponentProps<typeof ChatTranscriptPane>["subagentRun"] | undefined;
    canPinMessage: (messageId: MessageId) => boolean;
    handleTogglePinMessageGuarded: (messageId: MessageId) => void;
    onOpenTurnDiff: (turnId: TurnId, filePath?: string) => void;
    openHubThread: (threadId: ThreadId) => Promise<void>;
    onOpenAutomation: (automationId: string) => void;
    onRevertUserMessage: (messageId: MessageId) => void;
    onUndoTurnFiles: (turnCounts: readonly number[]) => Promise<void>;
    openFullHubThread: (id: ThreadId) => Promise<void>;
    onOpenThreadSplit: (nextThreadId: ThreadId) => void;
    closePullRequestDialog: () => void;
    handlePreparedPullRequestThread: Extract<
      ComponentProps<typeof PullRequestThreadDialog>,
      { mode?: "checkout" }
    >["onPrepared"];
    worktreeHandoffDialogOpen: boolean;
    worktreeHandoffName: string;
    handoffBusy: boolean;
    setWorktreeHandoffName: (name: string) => void;
    setWorktreeHandoffDialogOpen: (open: boolean) => void;
  };
}

export function ChatViewSurface({
  composerOverlayRef,
  legendListRef,
  timelineControllerRef,
  planSidebarDismissedForTurnRef,
  ...props
}: ChatViewSurfaceProps) {
  const { t } = useTranslation();
  const { saveProjectScript, updateProjectScript, deleteProjectScript } = props.projectScripts;
  const {
    timelineEntries,
    openAgentActivityDetail,
    subagentCardScan,
    runningAgents,
    runningSubagentRun,
    subagentThread,
    pinnedMessageIds,
    resolvedCrossTaskOrigin,
    turnDiffSummaryByAssistantMessageId,
    turnTimingByTurnId,
    hubWorkItemsByMessageId,
    revertTurnCountByUserMessageId,
    goalAchievements,
    enteringUserMessageIds,
    setOpenAgentActivityId,
    activeGroupSummary,
    showCoordinatorSuggestions,
    coordinatorSuggestionChips,
    activeThreadIsSidechat,
    coordinatorSettingsOpen,
    coordinatorSettingsSection,
    setCoordinatorSettingsSection,
    setCoordinatorSettingsOpen,
    hubApprovalThreadIds,
    activeTaskList,
    sidebarProposedPlan,
    handoffDisabled,
  } = props.derivations;
  const runningAgentsCount = runningAgents.count;
  const { handleOpenRecoveryModelPicker, fastModeEnabled, envMode, envState, activeRootBranch } =
    props.composerSetup;
  const {
    closeActiveThreadTabRef,
    onComposerDragEnter,
    onComposerDragOver,
    onComposerDragLeave,
    onComposerDrop,
    submitAutomationDraft,
    handleSelectProjectForEmptyDraft,
    handleCreateProjectFromPickerPath,
    handleResetWorkspaceToHome,
    submittingMateThread,
    onResumeTurn,
    handleForkFromMessage,
    handleEnableComputerControlFromDenial,
    onEditUserMessage,
    onSendVisualChoice,
    closeAgentActivityDetail,
    isSlashStatusDialogOpen,
    setIsSlashStatusDialogOpen,
    contextWindowSelectionStatus,
    handleConfirmWorktreeHandoff,
  } = props.composerControls;
  const {
    rightDockOpen,
    environmentHeaderState,
    projectHeaderState,
    libraryHeaderState,
    setMainContentElement,
    contentInsetRightPx,
    environmentPanelBaseProps,
    environmentPanelVisibleEffective,
    environmentOverlayVariant,
    previewSession,
    environmentPanelVisible,
    previewBudgetPx,
    projectPanelEnabled,
    activityVisit,
    libraryReturnHub: libraryReturnHubRef,
    setLibraryFromAuxiliary,
    projectPanelVisible,
    groupPanelDefaultModelSelection,
    setProjectFromAuxiliary,
    libraryPanelVisible,
    hasOpenedLibrary,
  } = props.auxiliaryPanels;
  const {
    onNewThreadFromHeader,
    handleRenameActiveThread,
    onNewEditorChat,
    onOpenEditorTerminal,
    onOpenEditorChat,
    onCloseEditorTerminal,
    onRunProjectScriptFromHeader,
    onToggleDiff,
    onCreateHandoffThread,
    onContinueHandoffInThread,
    onNavigateToThread,
    dismissActiveProviderHealthBanner,
    dismissActiveThreadError,
    unblockThread,
    unblockingActiveThread,
    handleRetryThreadDetailSync,
    onExpandTimelineImage,
    subagentRunContext,
    canPinMessage,
    handleTogglePinMessageGuarded,
    onOpenTurnDiff,
    openHubThread,
    onOpenAutomation,
    onRevertUserMessage,
    onUndoTurnFiles,
    openFullHubThread,
    onOpenThreadSplit,
    closePullRequestDialog,
    handlePreparedPullRequestThread,
    worktreeHandoffDialogOpen,
    worktreeHandoffName,
    handoffBusy,
    setWorktreeHandoffName,
    setWorktreeHandoffDialogOpen,
  } = props.secondaryActions;
  const {
    terminalState,
    terminalFocusRequestId,
    terminalWorkspaceOpen,
    terminalWorkspaceTerminalTabActive,
    setTerminalMetadataInStore: storeSetTerminalMetadata,
    setTerminalActivityInStore: storeSetTerminalActivity,
    handleTerminalSessionExited,
  } = props.terminalController;
  const diffPanelShortcutLabel = shortcutLabelForCommand(props.keybindings, "diff.toggle");
  const unblockThreadForUi = async () => {
    await unblockThread();
  };
  const terminalDrawerProps = {
    threadId: props.threadId,
    cwd: props.gitCwd ?? props.activeProject?.cwd ?? "",
    runtimeEnv: props.threadTerminalRuntimeEnv,
    terminalLabelsById: terminalState.terminalLabelsById,
    terminalTitleOverridesById: terminalState.terminalTitleOverridesById,
    terminalCliKindsById: terminalState.terminalCliKindsById,
    activeTerminalId: terminalState.activeTerminalId,
    focusRequestId: terminalFocusRequestId,
    onTerminalSessionExited: handleTerminalSessionExited,
    onTerminalMetadataChange: (
      terminalId: string,
      metadata: {
        cliKind: "codex" | "claude" | "antigravity" | null;
        label: string;
      },
    ) => {
      storeSetTerminalMetadata(props.activeThread.id, terminalId, metadata);
    },
    onTerminalActivityChange: (
      terminalId: string,
      activity: {
        hasRunningSubprocess: boolean;
        agentState: "running" | "attention" | "review" | null;
      },
    ) => {
      storeSetTerminalActivity(props.activeThread.id, terminalId, activity);
    },
    ...(props.canAddTerminalContextToChat
      ? { onAddTerminalContext: props.addTerminalContextToDraft }
      : {}),
  };
  // Stable identity: forwarded to memoized MessagesTimeline; building it inline in JSX would defeat memo() on every keystroke.
  const transcriptEmptyStateContent: ReactNode = props.isEditorRail ? (
    <span aria-hidden="true" />
  ) : props.threadDetailHydration !== "ready" ? (
    <ThreadDetailHydrationState
      onRetry={handleRetryThreadDetailSync}
      state={props.threadDetailHydration}
    />
  ) : props.hasPendingThreadWork || activeThreadIsSidechat ? (
    <span aria-hidden="true" />
  ) : undefined;
  const {
    automationProjects: threadProjects,
    automationThreads,
    automationDraftForm,
    automationDraftWarnings,
    acknowledgedAutomationWarnings,
    automationDraftOpen,
    setAutomationDraftDialogOpen,
    isAutomationDraftSubmitting,
    toggleAutomationWarning,
    updateAutomationDraftForm,
  } = props.automationState;
  const {
    respondingRequestKeys,
    pendingApprovals,
    pendingUserInputs,
    activePendingUserInput,
    activePendingProgress,
    activePendingQuestion,
    activePendingIsResponding,
    activePendingApproval,
    onRespondToApproval,
    onCancelActivePendingUserInput,
    onToggleActivePendingUserInputOption,
    onAdvanceActivePendingUserInput,
    onPreviousActivePendingUserInputQuestion,
  } = props.pendingInteractions;
  const {
    worktreeSetupPendingAction,
    turnTakenOver,
    isSendBusy,
    isSettlingTurnDispatch,
    activeWorktreeSetup,
    onResolveWorktreeSetup,
  } = props.localDispatchState;
  const {
    showScrollToBottom,
    isUserScrollDetached,
    tailAnchorScrollInFlightRef,
    onTranscriptNavigate,
    onIsAtEndChange,
    onScrollToBottom,
    onEmbeddedScrollIntent,
  } = props.transcriptScroll;
  const {
    pendingTranscriptSelectionAction,
    commitTranscriptAssistantSelection,
    dismissTranscriptSelectionAction,
    onMessagesClickCapture,
    onMessagesMouseUp,
    onMessagesPointerCancel,
    onMessagesPointerDown,
    onMessagesPointerUp,
    onMessagesScroll,
    onMessagesTouchEnd,
    onMessagesTouchMove,
    onMessagesTouchStart,
    onMessagesWheel,
  } = props.transcriptSelectionAction;

  return (
    <div
      className={cn(
        "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
        CHAT_BACKGROUND_CLASS_NAME,
      )}
      onDragEnter={onComposerDragEnter}
      onDragOver={onComposerDragOver}
      onDragLeave={onComposerDragLeave}
      onDrop={onComposerDrop}
    >
      <div
        aria-hidden
        className={cn(
          FILE_DROP_HIGHLIGHT_CLASS_NAME,
          "z-50",
          props.isDragOverComposer ? "opacity-100" : "opacity-0",
        )}
      />
      <ChatSurfaceHeader
        hidden={props.hideHeader}
        className={cn(
          CHAT_SURFACE_HEADER_DIVIDER_CLASS_NAME,
          // A canvas pane's header keeps a tight, even inset (no window-width step); it is the
          // containing block of the pane's move grip, which sits over its start padding.
          !props.isEditorRail &&
            (props.paneChrome === null ? CHAT_SURFACE_HEADER_PADDING_X_CLASS : "relative px-3"),
          "flex items-center",
          props.isEditorRail ? "h-10" : CHAT_SURFACE_HEADER_HEIGHT_CLASS,
          isDesktopPresentation && props.paneChrome === null && "drag-region",
          // The editor-rail chat header sits in the editor's second row (inside the
          // right-side chat pane), not flush against the window edges — the editor's
          // own top bar already reserves both desktop window-control gutters. Applying
          // them here just leaves redundant empty space on the sides. A canvas pane's
          // header is not at the window's edge either.
          props.headerAtWindowEdge && props.desktopTopBarTrafficLightGutterClassName,
          props.headerAtWindowEdge && props.desktopTopBarWindowControlsGutterClassName,
        )}
      >
        <ChatHeader
          activeThreadId={props.activeThread.id}
          activeThreadTitle={props.activeThreadDisplayTitle}
          activeThreadEntryPoint={terminalState.entryPoint}
          activeProvider={
            props.activeThread.session?.provider ?? props.activeThread.modelSelection.provider
          }
          activeProjectName={props.isEditorRail ? undefined : props.activeProjectDisplayName}
          projectCrumb={
            !props.showOpenThreadTabs &&
            !props.isEditorRail &&
            !props.isContainerLandingProject &&
            props.activeProject?.kind === "project"
              ? {
                  name: resolveThreadProjectLabel(props.activeProject),
                  cwd: props.activeProject.cwd,
                  appearance: props.activeProject.appearance ?? null,
                }
              : null
          }
          threadBreadcrumbs={props.threadBreadcrumbs}
          {...(props.isEditorRail
            ? { className: cn(CHAT_SURFACE_HEADER_PADDING_X_CLASS, "h-full") }
            : {})}
          {...(props.showOpenThreadTabs
            ? {
                threadTabs: (
                  <OpenThreadTabStrip
                    activeThreadId={props.activeThread.id}
                    keybindings={props.keybindings}
                    closeActiveTabRef={closeActiveThreadTabRef}
                    onRenameActiveThread={() => props.setRenameDialogOpen(true)}
                    onNewThread={
                      props.activeProjectScripts !== undefined || props.isHomeChatContainer
                        ? onNewThreadFromHeader
                        : null
                    }
                  />
                ),
              }
            : {})}
          isSidechat={isSidechatThread(props.activeThread)}
          hideSidebarControls={props.isEditorRail || props.paneChrome !== null}
          hideHandoffControls={terminalWorkspaceTerminalTabActive || props.isEditorRail}
          minimalChrome={props.isCenteredEmptyLanding}
          isGitRepo={props.isGitRepo}
          openInTarget={props.threadWorkspaceCwd}
          activeProjectScripts={props.isEditorRail ? undefined : props.activeProjectScripts}
          preferredScriptId={
            props.activeProject
              ? (props.lastInvokedScriptByProjectId[props.activeProject.id] ?? null)
              : null
          }
          keybindings={props.keybindings}
          availableEditors={props.availableEditors}
          diffToggleShortcutLabel={diffPanelShortcutLabel}
          handoffActionLabel={props.handoffActionLabel}
          handoffDisabled={handoffDisabled}
          handoffActionTargets={props.handoffTargets}
          showHandoffAction={props.showProviderHandoffAction}
          showHeaderActions={props.settings.showHeaderActions}
          gitCwd={props.threadWorkspaceCwd}
          diffTotals={props.repoDiffTotals}
          showGitActions={props.showGitActions && !props.isEditorRail}
          showDiffToggle={!props.isEditorRail}
          diffOpen={props.resolvedDiffOpen}
          diffDisabledReason={props.diffDisabledReason}
          rightDockOpen={rightDockOpen}
          {...(props.onToggleRightDock ? { onToggleRightDock: props.onToggleRightDock } : {})}
          environment={props.isEditorRail ? null : (environmentHeaderState ?? null)}
          projectPanel={props.isEditorRail ? null : (projectHeaderState ?? null)}
          libraryPanel={props.isEditorRail ? null : (libraryHeaderState ?? null)}
          surfaceMode={props.surfaceMode}
          editorChatControls={
            props.isEditorRail && props.activeProject
              ? {
                  projectId: props.activeProject.id,
                  activeSurface: terminalWorkspaceTerminalTabActive ? "terminal" : "chat",
                  terminalAvailable: terminalState.terminalOpen,
                  terminalHasRunningActivity: terminalState.runningTerminalIds.length > 0,
                  onNewChat: onNewEditorChat,
                  onNewTerminal: onOpenEditorTerminal,
                  onOpenChat: onOpenEditorChat,
                  onOpenTerminal: onOpenEditorTerminal,
                  onCloseTerminal: onCloseEditorTerminal,
                }
              : null
          }
          onRunProjectScript={onRunProjectScriptFromHeader}
          onAddProjectScript={saveProjectScript}
          onUpdateProjectScript={updateProjectScript}
          onDeleteProjectScript={deleteProjectScript}
          onToggleDiff={onToggleDiff}
          onRegisterCommitAndPushTrigger={props.onRegisterCommitAndPushTrigger}
          onCreateHandoff={onCreateHandoffThread}
          onContinueHandoff={onContinueHandoffInThread}
          onNavigateToThread={onNavigateToThread}
          onRenameThread={() => props.setRenameDialogOpen(true)}
          {...(props.onCloseThreadPane ? { onCloseThreadPane: props.onCloseThreadPane } : {})}
          paneChrome={props.paneChrome}
        />
      </ChatSurfaceHeader>

      {props.shouldRenderChatPaneContent ? (
        <ChatThreadFindHost
          open={props.threadFindOpen}
          focusNonce={props.threadFindFocusNonce}
          timelineEntries={timelineEntries}
          threadId={props.threadId}
          className={cn(
            terminalWorkspaceTerminalTabActive && "invisible",
            props.headerAtWindowEdge && props.desktopTopBarWindowControlsGutterClassName,
          )}
          onClose={() => props.setThreadFindOpen(false)}
          onJump={props.handleThreadFindJump}
          onHighlightChange={props.threadFindHighlightStore.set}
          onActiveMatchChange={props.handleThreadFindActiveMatchChange}
        />
      ) : null}

      <RenameThreadDialog
        open={props.renameDialogOpen}
        currentTitle={props.activeThread.title}
        onOpenChange={props.setRenameDialogOpen}
        onSave={handleRenameActiveThread}
      />
      {automationDraftForm ? (
        <AutomationDialog
          open={automationDraftOpen}
          form={automationDraftForm}
          projects={threadProjects}
          threads={automationThreads}
          warnings={automationDraftWarnings}
          acknowledgedWarningIds={acknowledgedAutomationWarnings}
          onToggleWarning={toggleAutomationWarning}
          onOpenChange={setAutomationDraftDialogOpen}
          onFormChange={updateAutomationDraftForm}
          onSubmit={submitAutomationDraft}
          busy={isAutomationDraftSubmitting}
        />
      ) : null}

      <ProviderHealthBanner
        status={props.shouldShowProviderHealthBanner ? props.visibleActiveProviderStatus : null}
        onDismiss={dismissActiveProviderHealthBanner}
      />
      <div
        ref={setMainContentElement}
        className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
      >
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <div
            // `inert`, not aria-hidden: hiding a subtree that still holds focus (the composer
            // or the terminal) is blocked by the browser; inert also releases that focus.
            inert={terminalWorkspaceTerminalTabActive}
            className={cn(
              "flex min-h-0 min-w-0 flex-1 flex-col",
              terminalWorkspaceTerminalTabActive ? "pointer-events-none invisible" : "",
            )}
          >
            {props.shouldRenderChatPaneContent && props.isCenteredEmptyLanding ? (
              <div
                className={cn(
                  "chat-pane-enter relative flex min-h-0 flex-1 flex-col",
                  CHAT_COLUMN_GUTTER_CLASS_NAME,
                )}
              >
                {/* A pane on a surface that draws the backdrop itself (Qooqi Infinity) keeps
                    its own surface clear, or the scene would repeat inside every empty pane. */}
                {props.settings.showAsciiBackground &&
                !terminalWorkspaceTerminalTabActive &&
                props.paneChrome === null ? (
                  <EmptyChatBackdrop
                    style={props.settings.emptyChatBackdropStyle}
                    intensity={props.settings.emptyChatBackdropIntensity}
                  />
                ) : null}
                <div className="relative flex min-h-0 flex-1 items-center justify-center">
                  {/* Pinned to the top so the heading stays optically centered; hidden on
                      short panes where it would crowd the heading, and in a Qooqi Infinity
                      pane, where it would repeat in every empty chat on the canvas. */}
                  {props.paneChrome === null ? (
                    <div
                      data-empty-chat-backdrop-quiet=""
                      className="absolute inset-x-0 top-4 flex justify-center px-6 [@media(max-height:620px)]:hidden"
                    >
                      <SponsorLandingBanner className="w-full max-w-[520px]" />
                    </div>
                  ) : null}
                  <EmptyChatHero
                    className={CHAT_COLUMN_FRAME_CLASS_NAME}
                    // A combobox contributes its (empty) value, not its text, to the
                    // heading's name, which read as "What should we do in ?".
                    headingAriaLabel={
                      props.isEmptyChatLanding
                        ? undefined
                        : t("chat:whatShouldWeDoIn", {
                            value0:
                              props.activeProjectDisplayName ?? t("chat:emptyState_thisFolder"),
                          })
                    }
                    heading={
                      props.isEmptyChatLanding ? (
                        t("chat:emptyState_whatToWorkOn")
                      ) : (
                        <Translation
                          message="chat:emptyLandingProjectHeading"
                          components={{
                            project:
                              props.showEmptyLandingProjectPicker && props.activeProject ? (
                                <ProjectPicker
                                  align="center"
                                  side="bottom"
                                  selectionMode="project"
                                  selectedProjectId={props.activeProject.id}
                                  selectedWorkspaceRoot={props.activeProject.cwd}
                                  showResetToHome
                                  onSelectProject={handleSelectProjectForEmptyDraft}
                                  onCreateProjectFromPath={handleCreateProjectFromPickerPath}
                                  onResetToHome={handleResetWorkspaceToHome}
                                  renderTrigger={
                                    <button
                                      type="button"
                                      data-testid="empty-landing-heading-project-trigger"
                                      className="cursor-pointer rounded-sm text-inherit underline decoration-dotted decoration-[1.5px] underline-offset-[6px] transition-colors duration-150 ease-out hover:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 motion-reduce:transition-none"
                                    >
                                      {props.activeProjectDisplayName ??
                                        t("chat:emptyState_thisFolder")}
                                    </button>
                                  }
                                />
                              ) : (
                                <span className="text-inherit">
                                  {props.activeProjectDisplayName ??
                                    t("chat:emptyState_thisFolder")}
                                </span>
                              ),
                          }}
                        />
                      )
                    }
                  />
                </div>
                <div className="relative w-full shrink-0 pb-3 sm:pb-4">
                  {props.activeThread.error ? (
                    <div className="flex shrink-0 justify-center px-3 pt-2">
                      <ThreadErrorBanner
                        error={props.activeThread.error}
                        onDismiss={dismissActiveThreadError}
                        onUnblock={unblockThreadForUi}
                        unblocking={unblockingActiveThread}
                      />
                    </div>
                  ) : null}
                  {props.composerSection}
                  {props.relocatedLeadingControls}
                </div>
              </div>
            ) : null}

            {props.shouldRenderChatPaneContent && !props.isCenteredEmptyLanding ? (
              <div className="flex min-h-0 flex-1 flex-col">
                <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
                  {props.renderTranscript ? (
                    props.renderTranscript({
                      hasPendingTurn:
                        (props.hasPendingThreadWork || submittingMateThread === props.threadId) &&
                        !props.isRevertingCheckpoint,
                      contentInsetBottomPx: props.composerTranscriptInsetPx,
                      threadDetailHydration: props.threadDetailHydration,
                      onRetryThreadDetailSync: handleRetryThreadDetailSync,
                      threadError: props.activeThread.error ?? null,
                      onDismissThreadError: dismissActiveThreadError,
                      onUnblockThread: unblockThreadForUi,
                      unblockingThread: unblockingActiveThread,
                      recoverableTurnId: props.recoverableTurnId,
                      turnRecoveryDisabled: props.turnRecoveryDisabled,
                      onContinueFailedTurn: onResumeTurn,
                      onChangeRecoveryModel: handleOpenRecoveryModelPicker,
                      onExpandImage: onExpandTimelineImage,
                      pendingApprovals,
                      respondingRequestKeys,
                      onRespondToApproval,
                      pendingUserInput: {
                        input: activePendingUserInput,
                        progress: activePendingProgress,
                        question: activePendingQuestion,
                        isResponding: activePendingIsResponding,
                        onToggleOption: onToggleActivePendingUserInputOption,
                        onAdvance: onAdvanceActivePendingUserInput,
                        onPrevious: onPreviousActivePendingUserInputQuestion,
                        onCancel: onCancelActivePendingUserInput,
                      },
                    })
                  ) : (
                    <ChatTranscriptPane
                      activeThreadId={props.activeThread.id}
                      activeTurnId={props.activeTurnIdForTranscript}
                      agentActivityDetail={openAgentActivityDetail ?? null}
                      hasMessages={timelineEntries.length > 0}
                      isWorking={props.isWorking}
                      workingLabel={resolveWorkingLabel({
                        isSettlingTurnDispatch,
                        isSendBusy,
                        turnTakenOver,
                        isConnecting: props.isConnecting,
                        providerName: props.providerDisplayName,
                        awaitingApproval: activePendingApproval !== null,
                        awaitingUserInput: pendingUserInputs.length > 0,
                      })}
                      worktreeSetup={activeWorktreeSetup}
                      worktreeSetupPendingAction={worktreeSetupPendingAction}
                      onResolveWorktreeSetup={onResolveWorktreeSetup}
                      activeTurnInProgress={props.activeTurnInProgress}
                      liveSubagentRunEntryIds={subagentCardScan.liveCardEntryIds}
                      subagentRun={subagentRunContext ?? null}
                      runningSubagentRun={runningAgentsCount > 0 ? null : runningSubagentRun}
                      subagentThread={subagentThread}
                      collapseFinishedTurns={props.settings.collapseFinishedTurns}
                      activeTurnStartedAt={props.activeWorkStartedAt}
                      listRef={legendListRef}
                      timelineControllerRef={timelineControllerRef}
                      findHighlightStore={props.threadFindHighlightStore}
                      pinnedMessageIds={pinnedMessageIds}
                      canPinMessage={canPinMessage}
                      onTogglePinMessage={handleTogglePinMessageGuarded}
                      onForkFromMessage={handleForkFromMessage}
                      goalAchievements={goalAchievements}
                      enteringUserMessageIds={enteringUserMessageIds}
                      tailAnchorMessageId={
                        props.settings.anchorSentMessagesToTop &&
                        props.tailAnchor !== null &&
                        props.tailAnchor.threadId === props.activeThread.id
                          ? props.tailAnchor.messageId
                          : null
                      }
                      tailAnchorScrollInFlightRef={tailAnchorScrollInFlightRef}
                      crossTaskOrigin={resolvedCrossTaskOrigin}
                      forkSource={props.forkSource}
                      isTemporaryThread={props.isThreadTemporary}
                      isLocalDraft={props.isLocalDraftThread}
                      isProjectImport={props.activeThread.isProjectImport === true}
                      timelineEntries={timelineEntries}
                      messageChangeSignal={props.timelineMessages}
                      turnDiffSummaryByAssistantMessageId={turnDiffSummaryByAssistantMessageId}
                      turnTimingByTurnId={turnTimingByTurnId}
                      conversationOnly={props.isCoordinatorConversation}
                      hubWorkItemsByMessageId={hubWorkItemsByMessageId}
                      threadError={props.activeThread.error ?? null}
                      recoverableTurnId={props.recoverableTurnId}
                      turnRecoveryDisabled={props.turnRecoveryDisabled}
                      onContinueFailedTurn={onResumeTurn}
                      onChangeRecoveryModel={handleOpenRecoveryModelPicker}
                      unblockingThread={unblockingActiveThread}
                      onDismissThreadError={dismissActiveThreadError}
                      onUnblockThread={unblockThreadForUi}
                      onOpenTurnDiff={onOpenTurnDiff}
                      onOpenThread={openHubThread}
                      onOpenAutomation={onOpenAutomation}
                      computerControlEnabled={props.enableComputerControl}
                      onEnableComputerControl={handleEnableComputerControlFromDenial}
                      revertTurnCountByUserMessageId={
                        revertTurnCountByUserMessageId as Map<MessageId, number>
                      }
                      onRevertUserMessage={onRevertUserMessage}
                      onUndoTurnFiles={onUndoTurnFiles}
                      onEditUserMessage={onEditUserMessage}
                      onRespondToAsyncUserInput={props.onRespondToAsyncUserInput}
                      editableUserMessageId={props.editableUserMessageId}
                      isRevertingCheckpoint={props.isRevertingCheckpoint}
                      onExpandTimelineImage={onExpandTimelineImage}
                      followLiveOutput={!isUserScrollDetached}
                      animateTailAnchorSlide={!props.hasStreamingAssistantText}
                      onIsAtEndChange={onIsAtEndChange}
                      onNavigate={onTranscriptNavigate}
                      markdownCwd={props.threadWorkspaceCwd ?? undefined}
                      resolvedTheme={props.resolvedTheme}
                      chatFontSizePx={props.settings.chatFontSizePx}
                      timestampFormat={props.timestampFormat}
                      messageTrailAudioSource={props.settings.messageTrailAudioSource}
                      messageTrailMicrophoneId={props.settings.messageTrailMicrophoneId}
                      workspaceRoot={props.threadArtifactWorkspaceRoot ?? undefined}
                      keybindings={props.keybindings}
                      availableEditors={props.availableEditors}
                      emptyStateContent={transcriptEmptyStateContent}
                      emptyStateProjectName={props.activeProjectDisplayName}
                      terminalWorkspaceTerminalTabActive={terminalWorkspaceTerminalTabActive}
                      onMessagesScroll={onMessagesScroll}
                      onMessagesClickCapture={onMessagesClickCapture}
                      onMessagesMouseUp={onMessagesMouseUp}
                      onMessagesWheel={onMessagesWheel}
                      onEmbeddedScrollIntent={onEmbeddedScrollIntent}
                      onSendVisualChoice={onSendVisualChoice}
                      onMessagesPointerDown={onMessagesPointerDown}
                      onMessagesPointerUp={onMessagesPointerUp}
                      onMessagesPointerCancel={onMessagesPointerCancel}
                      onMessagesTouchStart={onMessagesTouchStart}
                      onMessagesTouchMove={onMessagesTouchMove}
                      onMessagesTouchEnd={onMessagesTouchEnd}
                      onOpenAgentActivity={setOpenAgentActivityId}
                      onCloseAgentActivityDetail={closeAgentActivityDetail}
                      scrollButtonVisible={showScrollToBottom}
                      onScrollToBottom={onScrollToBottom}
                      contentInsetRightPx={contentInsetRightPx}
                      contentInsetBottomPx={props.composerTranscriptInsetPx}
                      contentInsetBottomClearancePx={props.composerOverlayBottomClearancePx}
                    />
                  )}
                  {props.isCoordinatorConversation && activeGroupSummary?.pausedAt ? (
                    <div
                      className={cn(
                        CHAT_COLUMN_GUTTER_CLASS_NAME,
                        showCoordinatorSuggestions ? "pb-2" : "pb-28",
                      )}
                    >
                      <GroupPausedBanner
                        projectId={props.activeThread.projectId}
                        onResume={async () => {
                          const api = readNativeApi();
                          if (!api?.projectAgent) return;
                          const overview = await api.projectAgent
                            .resumeGroup({
                              requestId: crypto.randomUUID(),
                              projectId: props.activeThread.projectId,
                            })
                            .catch(() => null);
                          if (overview) {
                            useProjectAgentSummariesStore.getState().applyOverview(overview);
                          }
                        }}
                      />
                    </div>
                  ) : null}
                  {showCoordinatorSuggestions ? (
                    <CoordinatorSuggestions
                      chips={coordinatorSuggestionChips}
                      composerHeightPx={props.composerOverlayHeightPx}
                      onOpenSettings={(section) => {
                        setCoordinatorSettingsSection(section);
                        setCoordinatorSettingsOpen(true);
                      }}
                    />
                  ) : null}
                </div>

                <div className="relative z-10 w-full shrink-0">
                  <div
                    ref={composerOverlayRef}
                    className={cn(
                      "pointer-events-none absolute inset-x-0 bottom-full w-full overflow-visible",
                      ENVIRONMENT_CONTENT_INSET_MOTION_CLASS,
                      CHAT_COLUMN_GUTTER_CLASS_NAME,
                    )}
                    style={contentInsetRightPx ? { paddingRight: contentInsetRightPx } : undefined}
                  >
                    <div className="pointer-events-auto">{props.composerSection}</div>
                  </div>
                  <div
                    data-chat-composer-bottom-gap=""
                    className={props.composerStatusInBar ? "pt-3" : "pb-1.5"}
                  />
                  {props.composerStatusTarget
                    ? createPortal(props.mateComposerStatusRow, props.composerStatusTarget)
                    : null}
                </div>
              </div>
            ) : null}

            {props.shouldRenderChatPaneContent &&
            props.pullRequestDialogState?.threadId === props.threadId ? (
              <PullRequestThreadDialog
                key={props.pullRequestDialogState.key}
                open
                cwd={props.threadArtifactWorkspaceRoot}
                initialReference={props.pullRequestDialogState.initialReference}
                onOpenChange={(open) => {
                  if (!open) {
                    closePullRequestDialog();
                  }
                }}
                onPrepared={handlePreparedPullRequestThread}
              />
            ) : null}
          </div>

          {terminalWorkspaceOpen ? (
            <div
              inert={!terminalWorkspaceTerminalTabActive}
              className={cn(
                "absolute inset-0 min-h-0 min-w-0 transition-all duration-200 ease-out",
                terminalWorkspaceTerminalTabActive
                  ? "translate-y-0 opacity-100"
                  : "pointer-events-none translate-y-1 opacity-0",
              )}
            >
              <Suspense fallback={null}>
                <ThreadTerminalDrawer
                  key={`${props.activeThread.id}-workspace`}
                  {...terminalDrawerProps}
                  isVisible={terminalWorkspaceTerminalTabActive}
                />
              </Suspense>
            </div>
          ) : null}

          {props.environmentEnabled ? (
            <EnvironmentPanel
              {...environmentPanelBaseProps}
              branchToolbar={activeThreadIsSidechat ? null : props.branchToolbarProps}
              open={environmentPanelVisibleEffective}
              variant={environmentOverlayVariant}
              railBottom={
                previewSession ? (
                  <AmbientRailSlot envOpen={environmentPanelVisible}>
                    <ComputerPreviewPopover
                      key={props.threadId}
                      threadId={props.threadId}
                      maxWidthPx={previewBudgetPx}
                      size={props.settings.computerPreviewSize === "large" ? "large" : "compact"}
                    />
                  </AmbientRailSlot>
                ) : undefined
              }
            />
          ) : null}
          {projectPanelEnabled ? (
            <ProjectPanel
              key={String(props.activeProjectId) + ":" + activityVisit}
              onOpenLibrary={() => {
                libraryReturnHubRef.current = props.activeProjectId;
                setLibraryFromAuxiliary(true);
              }}
              open={projectPanelVisible}
              variant={environmentOverlayVariant}
              projectId={props.activeProjectId}
              projectName={props.activeProjectDisplayName ?? props.activeProject?.name ?? "Project"}
              workspacePath={props.activeProject?.cwd ?? ""}
              defaultModelSelection={groupPanelDefaultModelSelection}
              importedInstructions={props.projectInstructions}
              onOpenCoordinator={(targetThreadId) => onNavigateToThread(targetThreadId)}
              onOpenThread={openHubThread}
              onOpenFullThread={openFullHubThread}
              onOpenThreadSplit={onOpenThreadSplit}
              onOpenAutomation={onOpenAutomation}
              onClose={() => setProjectFromAuxiliary(false)}
              settingsDialogOpen={coordinatorSettingsOpen}
              settingsInitialSection={coordinatorSettingsSection}
              onSettingsDialogOpenChange={(open) => {
                setCoordinatorSettingsOpen(open);
                if (!open) setCoordinatorSettingsSection(undefined);
              }}
            />
          ) : null}
          {projectPanelEnabled && (libraryPanelVisible || hasOpenedLibrary) ? (
            <Suspense fallback={null}>
              <LibraryPanel
                key={props.activeProjectId}
                memberThreadIds={hubApprovalThreadIds}
                open={libraryPanelVisible}
                variant={environmentOverlayVariant}
                projectId={props.activeProjectId}
                onClose={() => {
                  if (libraryReturnHubRef.current === props.activeProjectId) {
                    setProjectFromAuxiliary(true);
                  } else {
                    setLibraryFromAuxiliary(false);
                  }
                  libraryReturnHubRef.current = null;
                }}
              />
            </Suspense>
          ) : null}
        </div>

        {props.planSidebarOpen ? (
          <Suspense fallback={null}>
            <PlanSidebar
              activeTaskList={activeTaskList}
              activeProposedPlan={sidebarProposedPlan}
              markdownCwd={props.threadWorkspaceCwd ?? undefined}
              workspaceRoot={props.threadArtifactWorkspaceRoot ?? undefined}
              timestampFormat={props.timestampFormat}
              onClose={() => {
                props.setPlanSidebarOpen(false);
                const turnKey = activeTaskList?.turnId ?? sidebarProposedPlan?.turnId ?? null;
                if (turnKey) {
                  planSidebarDismissedForTurnRef.current = turnKey;
                }
              }}
            />
          </Suspense>
        ) : null}
      </div>

      <ComposerSlashStatusDialog
        open={isSlashStatusDialogOpen}
        onOpenChange={setIsSlashStatusDialogOpen}
        selectedModel={props.selectedModel}
        fastModeEnabled={fastModeEnabled}
        selectedPromptEffort={props.selectedPromptEffortLabel}
        interactionMode={props.interactionMode}
        envMode={envMode}
        envState={envState}
        branch={props.activeThread.branch ?? activeRootBranch}
        contextWindow={props.activeContextWindow}
        cumulativeCostUsd={props.activeCumulativeCostUsd}
        rateLimitStatus={props.activeRateLimitStatus}
        activeContextWindowLabel={contextWindowSelectionStatus.activeLabel ?? null}
        pendingContextWindowLabel={contextWindowSelectionStatus.pendingSelectedLabel ?? null}
      />

      <ThreadWorktreeHandoffDialog
        open={worktreeHandoffDialogOpen}
        worktreeName={worktreeHandoffName}
        busy={handoffBusy}
        onWorktreeNameChange={setWorktreeHandoffName}
        onOpenChange={setWorktreeHandoffDialogOpen}
        onConfirm={handleConfirmWorktreeHandoff}
      />
      {!props.isInactiveSplitPane && props.activeProject && !props.isSidechatExpired ? (
        <TranscriptSelectionActionLayer
          key={props.threadId}
          action={pendingTranscriptSelectionAction}
          defaultEnvMode={props.selectionChatEnvMode ?? props.settings.defaultThreadEnvMode}
          canUseWorktree={props.isGitRepo && !props.isContainerLandingProject}
          canAddToSide={props.isServerThread && !isSidechatThread(props.activeThread)}
          onDismiss={dismissTranscriptSelectionAction}
          onAddToChat={commitTranscriptAssistantSelection}
          onAddToSide={(selection) =>
            addSelectionToSide({
              selection,
              project: props.activeProject!,
              sourceThread: props.activeThread,
              selectedModelSelection: props.selectedModelSelection,
              runtimeMode: props.runtimeMode,
            })
          }
          onNewChat={(selection, chatPrompt, chatEnvMode, intent) =>
            startSelectionChat({
              selection,
              prompt: chatPrompt,
              envMode: chatEnvMode,
              intent,
              projectId: props.activeProject!.id,
              projectCwd: props.activeProject!.cwd,
              modelSelection: props.selectedModelSelection,
              selectedPromptEffort: props.selectedPromptEffort,
              providerOptionsForDispatch: props.providerOptionsForDispatch,
              runtimeMode: props.runtimeMode,
              createThread: props.handleNewThread,
            })
          }
        />
      ) : null}
      <ExpandedImageOverlay
        expandedImage={props.expandedImage}
        onClose={props.closeExpandedImage}
        onNavigate={props.navigateExpandedImage}
        // Over the whole window: a split, dock or Infinity pane would clip (and scale) it.
        portalToBody
      />
    </div>
  );
}
