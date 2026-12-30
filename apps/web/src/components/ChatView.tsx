import { type LegendListRef } from "@legendapp/list/react";
import { resolveComputerInvocationMode } from "@qooqi/shared/computerInvocation";
import {
  failedTailTurnHintFor,
  resolveLatestTailUserMessageEditTarget,
} from "@qooqi/shared/conversationEdit";
import { projectScriptRuntimeEnv } from "@qooqi/shared/projectScripts";
import { isStandaloneSidechatThread } from "@qooqi/shared/sidechatThread";
import {
  resolveThreadBranchSourceCwd,
  resolveThreadWorkspaceCwd as resolveSharedThreadWorkspaceCwd,
} from "@qooqi/shared/threadEnvironment";
import { deriveAssociatedWorktreeMetadata } from "@qooqi/shared/threadWorkspace";
import {
  MessageId,
  PROVIDER_DISPLAY_NAMES,
  type ModelSelection,
  type RuntimeMode,
  type ThreadId,
} from "@qooqi/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo, useRef, useState, type ComponentProps } from "react";
import { useTranslation } from "~/i18n";
import { useComposerPrediction } from "~/hooks/useComposerPrediction";
import { useComputerControlModeChange } from "~/hooks/useComputerControlModeChange";
import {
  useDesktopTopBarTrafficLightGutterClassName,
  useDesktopTopBarWindowControlsGutterClassName,
} from "~/hooks/useDesktopTopBarGutter";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useIsMobile } from "~/hooks/useMediaQuery";
import { useNewChatDefault } from "~/hooks/useNewChatDefault";
import { useRepoDiffTotals } from "~/hooks/useRepoDiffTotals";
import { SINGLE_CHAT_PANE_SCOPE_ID } from "~/lib/chatPaneScope";
import {
  canShowComposerPrediction,
  resolveComposerPredictionInstanceId,
  resolveComposerPredictionTarget,
} from "~/lib/composerPrediction";
import { flashMessageRow } from "~/lib/flashMessageRow";
import {
  GIT_WORKING_TREE_DIFF_LIVE_REFETCH_INTERVAL_MS,
  gitBranchesQueryOptions,
  gitCreateDetachedWorktreeMutationOptions,
  gitStatusQueryOptions,
} from "~/lib/gitReactQuery";
import { executionNamespace, readExecutionContext } from "~/lib/hosts/executionContext";
import { ChatLinkActionsContext, type ChatLinkActions } from "~/lib/linkContextMenu";
import { resolveProviderInstanceLabel } from "~/lib/providerInstancePresentation";
import { useProjectInstructionsStore } from "~/projectInstructionsStore";
import { resolveAssistantDeliveryMode, useAppSettings } from "../appSettings";
import { useComposerDraftStore } from "../composerDraftStore";
import { resolveComputerControlDefault } from "../computerControlMode";
import {
  useThreadComputerAvailability,
  useThreadComputerControlGeneration,
} from "../computerStateStore";
import { useFeatureFlags } from "../featureFlags";
import { useDiffRouteSearch } from "../hooks/useDiffRouteSearch";
import { useDraftProviderPrewarm } from "../hooks/useDraftProviderPrewarm";
import { useTheme } from "../hooks/useTheme";
import { useThreadComputerStateSeed } from "../hooks/useThreadComputerStateSeed";
import { isHomeChatContainerProject } from "../lib/chatProjects";
import { resolveDraftFallbackModelSelection } from "../lib/draftFallbackModelSelection";
import { isGroupContainerProject } from "../lib/groupProjects";
import { resolveDiffEnvironmentState } from "../lib/threadEnvironment";
import { canSwitchThreadProviderNow } from "../lib/threadHandoff";
import { mateEngineSync } from "../mates/mateEngineSync";
import { useIsMateProject } from "../mates/mateHubs";
import { useProjectEnvironmentStore } from "../projectEnvironmentStore";
import {
  deriveLatestTurnLiveness,
  derivePhase,
  hasActionableProposedPlan,
  runningSessionActiveTurnId,
} from "../session-logic";
import { selectSplitView, useSplitViewStore } from "../splitViewStore";
import { useStore } from "../store";
import { createProjectSelector, createThreadSelector } from "../storeSelectors";
import { useTemporaryThreadStore } from "../temporaryThreadStore";
import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE } from "../types";
import { useWorkflowRunUiStore } from "../workflowRunUiStore";
import { useWorkspacePathsStore } from "../workspacePathsStore";
import type BranchToolbar from "./BranchToolbar";
import {
  DISMISSED_PROVIDER_HEALTH_BANNERS_KEY,
  DismissedProviderHealthBannersSchema,
  PullRequestDialogState,
  buildLocalDraftThread,
  resolveGitRepoUiState,
  resolveThreadArtifactWorkspaceRoot,
  resolveThreadDetailHydration,
  shouldEnableComposerPastedTextCollapse,
  shouldRenderProviderHealthBanner,
  shouldShowComposerProviderInstancePicker,
  type PendingFileUndo,
} from "./ChatView.logic";
import { useCanvasSelectionCard } from "./canvas/CanvasSelectionChip";
import { useDesignCanvasAccess } from "./canvas/designCanvasAccess";
import { BackgroundTaskStopContext } from "./chat/BackgroundTaskRow";
import {
  ChatComposerRelocatedLeadingControls,
  ChatComposerSection,
  MateComposerStatusRow,
} from "./chat/ChatComposerSection";
import { ChatViewEmptyThreadShell, ChatViewSurface } from "./chat/ChatViewSurface";
import {
  EMPTY_ACTIVITIES,
  EMPTY_AVAILABLE_EDITORS,
  EMPTY_DISMISSED_PROVIDER_HEALTH_BANNERS,
  EMPTY_KEYBINDINGS,
  EMPTY_MESSAGES,
  EMPTY_TERMINAL_RUNTIME_ENV,
  type ChatViewProps,
} from "./chat/ChatView.shared";
import { type ComposerCommandItem } from "./chat/ComposerCommandMenu";
import { type ComposerLocalDirectoryMenuHandle } from "./chat/ComposerLocalDirectoryMenu";
import { usageLimitCardKey } from "./chat/ComposerUsageLimitCapsules";
import type { MessagesTimelineController } from "./chat/MessagesTimeline";
import { shouldShowComputerControlEffortHint } from "./chat/composerComputerControlHint";
import { composerTranscriptBottomInsetPx, useComposerOverlayHeight } from "./chat/composerOverlay";
import { useProjectAgentSummaries } from "./chat/project/useProjectAgentSummaries";
import { useProjectInstructionsSource } from "./chat/project/useProjectInstructionsSource";
import { createThreadFindHighlightStore, type ThreadFindMatch } from "./chat/threadFind.logic";
import { useAsyncUserInputResponse } from "./chat/useAsyncUserInputResponse";
import { useChatAutomationSetup } from "./chat/useChatAutomationSetup";
import { useChatAuxiliaryPanels } from "./chat/useChatAuxiliaryPanels";
import { useChatComposerControls } from "./chat/useChatComposerControls";
import { useChatComposerDraft } from "./chat/useChatComposerDraft";
import { useChatComposerSetup } from "./chat/useChatComposerSetup";
import { useChatLocalDispatch } from "./chat/useChatLocalDispatch";
import { useChatPendingInteractions } from "./chat/useChatPendingInteractions";
import { useChatProjectScripts } from "./chat/useChatProjectScripts";
import { useChatProviderModels } from "./chat/useChatProviderModels";
import { useChatRuntimeModes } from "./chat/useChatRuntimeModes";
import { useChatSecondaryActions } from "./chat/useChatSecondaryActions";
import { useChatTerminalController } from "./chat/useChatTerminalController";
import { useChatThreadActions } from "./chat/useChatThreadActions";
import { useChatThreadDerivations } from "./chat/useChatThreadDerivations";
import { useChatTimelineMessages } from "./chat/useChatTimelineMessages";
import { useChatTranscriptScroll } from "./chat/useChatTranscriptScroll";
import { useChatViewLayoutEffects } from "./chat/useChatViewLayoutEffects";
import { useComposerFocus } from "./chat/useComposerFocus";
import { useComposerSingleRow } from "./chat/useComposerSingleRow";
import { useExpandedImagePreview } from "./chat/useExpandedImagePreview";
import { useLiveThreadModelSelection } from "./chat/useLiveThreadModelSelection";
import { useSubagentRunControls } from "./chat/useSubagentRunControls";
import { useStopBackgroundTask } from "./chat/useThreadBackgroundTasks";
import { useTranscriptAssistantSelectionAction } from "./chat/useTranscriptAssistantSelectionAction";
import { useMateRuleAction } from "./mates/thread/useMateRuleOffer";

export default function ChatView({
  threadId,
  hideHeader: hideHeaderProp,
  paneScopeId: paneScopeIdProp,
  surfaceMode: surfaceModeProp,
  presentationMode: presentationModeProp,
  isFocusedPane: isFocusedPaneProp,
  panelState,
  onToggleDiffPanel,
  onToggleRightDock,
  onToggleDockTerminal,
  onToggleBrowserPanel,
  onToggleDevicePanel,
  onOpenBrowserUrl,
  onOpenTurnDiffPanel,
  onSplitSurface,
  viewModeAction: viewModeActionProp,
  onCloseThreadPane,
  onOpenLinkedThread,
  openHubWorkerThreadId,
  renderTranscript,
  renderPendingApproval,
  renderHubApprovals,
  composerPlaceholder,
  composerStatusTarget: composerStatusTargetProp,
  composerReply,
  mateEngine,
  paneChrome: paneChromeProp,
  composerFocus: composerFocusProp,
  rightDockOpen: rightDockOpenProp,
}: ChatViewProps) {
  const { t } = useTranslation();

  // An AssignmentPattern in the parameter list makes React Compiler silently bail on this whole component; see chatHotPath.compiler.test.ts.
  const paneScopeId = paneScopeIdProp ?? SINGLE_CHAT_PANE_SCOPE_ID;
  const hideHeader = hideHeaderProp ?? false;
  const surfaceMode = surfaceModeProp ?? "single";
  const presentationMode = presentationModeProp ?? "default";
  const isFocusedPane = isFocusedPaneProp ?? true;
  const viewModeAction = viewModeActionProp ?? null;
  const composerStatusInBar = composerStatusTargetProp !== undefined;
  const isMateChat = renderTranscript !== undefined;
  const composerStatusTarget = composerStatusTargetProp ?? null;
  const paneChrome = paneChromeProp ?? null;
  const composerFocusOnRequest = composerFocusProp === "on-request";
  // The header sits at the window's top edge unless it is the editor rail's or a canvas pane's.
  const headerAtWindowEdge = presentationMode !== "editor" && paneChrome === null;
  const markThreadVisited = useStore((store) => store.markThreadVisited);
  const syncServerShellSnapshot = useStore((store) => store.syncServerShellSnapshot);
  const setStoreThreadError = useStore((store) => store.setError);
  const setStoreThreadWorkspace = useStore((store) => store.setThreadWorkspace);
  const { settings, updateSettings } = useAppSettings();
  const newChatDefault = useNewChatDefault(settings);
  const assistantDeliveryMode = resolveAssistantDeliveryMode(settings);
  const desktopTopBarTrafficLightGutterClassName = useDesktopTopBarTrafficLightGutterClassName();
  const desktopTopBarWindowControlsGutterClassName =
    useDesktopTopBarWindowControlsGutterClassName();
  const setComposerDraftModelSelectionAndSticky = useComposerDraftStore(
    (store) => store.setModelSelectionAndSticky,
  );
  const timestampFormat = settings.timestampFormat;
  const {
    overlayRef: composerOverlayRef,
    overlayHeightPx: composerOverlayHeightPx,
    overlayBottomClearancePx: composerOverlayBottomClearancePx,
  } = useComposerOverlayHeight();
  const composerTranscriptInsetPx = composerTranscriptBottomInsetPx(composerOverlayHeightPx);
  const navigate = useNavigate();
  const designCanvasAccess = useDesignCanvasAccess();
  const rawSearch = useDiffRouteSearch();
  const activeSplitView = useSplitViewStore(
    useMemo(() => selectSplitView(rawSearch.splitViewId ?? null), [rawSearch.splitViewId]),
  );
  const { resolvedTheme } = useTheme();
  const queryClient = useQueryClient();
  const createWorktreeMutation = useMutation(
    gitCreateDetachedWorktreeMutationOptions({ queryClient }),
  );
  const isEditorRail = presentationMode === "editor";
  const environmentEnabled = !isEditorRail && !hideHeader;
  const isInactiveSplitPane = surfaceMode === "split" && !isFocusedPane;
  const isMobileViewport = useIsMobile();

  const draftState = useChatComposerDraft({ threadId });
  const draftThread = useComposerDraftStore(
    (store) => store.draftThreadsByThreadId[threadId] ?? null,
  );
  const hasTemporaryThreadMarker = useTemporaryThreadStore((store) =>
    threadId ? store.temporaryThreadIds[threadId] === true : false,
  );
  const markWorkflowRunPaused = useWorkflowRunUiStore((store) => store.markPaused);
  const markWorkflowRunDismissed = useWorkflowRunUiStore((store) => store.markDismissed);
  const serverThread = useStore(useMemo(() => createThreadSelector(threadId), [threadId]));
  const threadDetailSyncState = useStore((state) =>
    threadId ? (state.threadDetailSyncById?.[threadId] ?? null) : null,
  );
  const crossTaskSourceThreadId =
    serverThread?.creationSource && serverThread.sourceThreadId
      ? serverThread.sourceThreadId
      : null;
  const crossTaskSourceThread = useStore((state) =>
    crossTaskSourceThreadId ? (state.threadShellById?.[crossTaskSourceThreadId] ?? null) : null,
  );
  // Read outside the memo: an in-memo optional-chained read mismatches the deps and makes React Compiler skip the component.
  const crossTaskSourceProvider = crossTaskSourceThread?.modelSelection.provider ?? null;
  const crossTaskOrigin = useMemo(
    () =>
      crossTaskSourceThreadId
        ? {
            sourceThreadId: crossTaskSourceThreadId,
            sourceProvider: crossTaskSourceProvider,
          }
        : null,
    [crossTaskSourceProvider, crossTaskSourceThreadId],
  );
  const forkSourceThreadId = serverThread?.sidechatSourceThreadId
    ? null
    : (serverThread?.forkSourceThreadId ?? null);
  const forkSourceTitle = useStore((state) =>
    forkSourceThreadId ? (state.threadShellById?.[forkSourceThreadId]?.title ?? null) : null,
  );
  const forkSource = useMemo(
    () =>
      forkSourceThreadId
        ? {
            sourceThreadId: forkSourceThreadId,
            sourceTitle: forkSourceTitle ?? "chat",
          }
        : null,
    [forkSourceTitle, forkSourceThreadId],
  );
  const fallbackDraftProjectId = draftThread?.projectId ?? null;
  const fallbackDraftProject = useStore(
    useMemo(() => createProjectSelector(fallbackDraftProjectId), [fallbackDraftProjectId]),
  );
  const draftFallbackModelSelection = useMemo<ModelSelection>(
    () =>
      resolveDraftFallbackModelSelection({
        projectDefault: fallbackDraftProject?.defaultModelSelection,
        newChatDefault,
      }),
    [fallbackDraftProject?.defaultModelSelection, newChatDefault],
  );

  const [isDragOverComposer, setIsDragOverComposer] = useState(false);
  const { expandedImage, setExpandedImage, closeExpandedImage, navigateExpandedImage } =
    useExpandedImagePreview();
  const [localDraftErrorsByThreadId, setLocalDraftErrorsByThreadId] = useState<
    Record<ThreadId, string | null>
  >({});
  const [isRevertingCheckpoint, setIsRevertingCheckpoint] = useState(false);
  const [pendingFileUndo, setPendingFileUndo] = useState<PendingFileUndo | null>(null);
  const [planSidebarOpen, setPlanSidebarOpen] = useState(false);
  const [isComposerFooterCompact, setIsComposerFooterCompact] = useState(false);
  const [composerFooterTier, setComposerFooterTier] = useState(0);
  const composerFooterTierRef = useRef(0);
  const composerFooterDemotionWidthsRef = useRef<ReadonlyArray<number | undefined>>([]);
  const composerFooterLayoutSyncRef = useRef<(() => void) | null>(null);
  const [composerCommandPicker, setComposerCommandPicker] = useState<
    null | "fork-target" | "review-target"
  >(null);
  const [isComposerExtrasPanelOpen, setIsComposerExtrasPanelOpen] = useState(false);
  const planSidebarDismissedForTurnRef = useRef<string | null>(null);
  const planSidebarOpenOnNextThreadRef = useRef(false);
  const [composerHighlightedItemId, setComposerHighlightedItemId] = useState<string | null>(null);
  const [pullRequestDialogState, setPullRequestDialogState] = useState<
    (PullRequestDialogState & { threadId: ThreadId }) | null
  >(null);
  const [dismissedProviderHealthBannerKeys, setDismissedProviderHealthBannerKeys] = useLocalStorage(
    DISMISSED_PROVIDER_HEALTH_BANNERS_KEY,
    EMPTY_DISMISSED_PROVIDER_HEALTH_BANNERS,
    DismissedProviderHealthBannersSchema,
  );
  const [dismissedRateLimitBannerKey, setDismissedRateLimitBannerKey] = useState<string | null>(
    null,
  );
  const [collapsedUsageLimitCardKey, setCollapsedUsageLimitCardKey] = useState<string | null>(null);
  const [collapsedPendingUserInputKey, setCollapsedPendingUserInputKey] = useState<string | null>(
    null,
  );
  const [dismissedClaudeSwitchKey, setDismissedClaudeSwitchKey] = useState<string | null>(null);
  const [submittedClaudeSwitchKey, setSubmittedClaudeSwitchKey] = useState<string | null>(null);
  const [isModelPickerOpen, setIsModelPickerOpen] = useState(false);
  const [isTraitsPickerOpen, setIsTraitsPickerOpen] = useState(false);
  const legendListRef = useRef<LegendListRef | null>(null);
  const timelineControllerRef = useRef<MessagesTimelineController | null>(null);
  const [threadFindOpen, setThreadFindOpen] = useState(false);
  const [threadFindFocusNonce, setThreadFindFocusNonce] = useState(0);
  const [threadFindHighlightStore] = useState(() => createThreadFindHighlightStore());
  const handleThreadFindJump = (match: ThreadFindMatch) => {
    if (renderTranscript) {
      flashMessageRow(match.messageId);
      return;
    }
    timelineControllerRef.current?.scrollToMessage(match.messageId, {
      ...(match.segmentIndex === undefined ? {} : { segmentIndex: match.segmentIndex }),
      fineScrollFind: true,
    });
  };
  const handleThreadFindActiveMatchChange = (match: ThreadFindMatch | null) => {
    threadFindHighlightStore.setActiveMatch(match);
    timelineControllerRef.current?.setActiveFindMatch(match);
  };

  const composerFormRef = useRef<HTMLFormElement>(null);
  const composerStatusRowRef = useRef<HTMLDivElement>(null);
  const commitAndPushTriggerRef = useRef<(() => void) | null>(null);
  const onRegisterCommitAndPushTrigger = useCallback(
    (trigger: (() => void) | null) => {
      commitAndPushTriggerRef.current = trigger;
    },
    [commitAndPushTriggerRef],
  );
  const composerFormHeightRef = useRef(0);
  const composerSelectLockRef = useRef(false);
  const composerMenuOpenRef = useRef(false);
  const composerMenuItemsRef = useRef<ComposerCommandItem[]>([]);
  const activeComposerMenuItemRef = useRef<ComposerCommandItem | null>(null);
  const localDirectoryMenuRef = useRef<ComposerLocalDirectoryMenuHandle | null>(null);
  const sendInFlightRef = useMemo(() => ({ threadId, current: false }), [threadId]);
  const sendPreflightInFlightRef = useRef(false);
  const dragDepthRef = useRef(0);
  const terminalOpenByThreadRef = useRef<Record<string, boolean>>({});
  const activatedThreadIdRef = useRef<ThreadId | null>(null);

  const localDraftError = serverThread ? null : (localDraftErrorsByThreadId[threadId] ?? null);
  const localDraftThread = useMemo(
    () =>
      draftThread
        ? buildLocalDraftThread(threadId, draftThread, draftFallbackModelSelection, localDraftError)
        : undefined,
    [draftThread, draftFallbackModelSelection, localDraftError, threadId],
  );
  const activeThread = serverThread ?? localDraftThread;
  useThreadComputerStateSeed(threadId);
  const computerAvailability = useThreadComputerAvailability(threadId);
  const computerControlGeneration =
    useThreadComputerControlGeneration(threadId) ??
    draftState.composerDraft.computerControlGeneration ??
    0;
  const computerControlAvailable = computerAvailability?.kind === "available";
  const [activeThreadBranchAtActivation, setActiveThreadBranchAtActivation] = useState<{
    threadId: ThreadId;
    branch: string | null;
    isSettled: boolean;
  } | null>(null);
  const [
    settledThreadBranchWarningDismissedThreadId,
    setSettledThreadBranchWarningDismissedThreadId,
  ] = useState<ThreadId | null>(null);
  const pendingThreadBranchActivationRef = useRef<{
    threadId: ThreadId;
    branch: string | null;
    isSettled: boolean;
  } | null>(null);
  const settledThreadBranchAtActivation =
    activeThreadBranchAtActivation !== null &&
    activeThreadBranchAtActivation.threadId === activeThread?.id &&
    activeThreadBranchAtActivation.isSettled
      ? activeThreadBranchAtActivation.branch
      : activeThread?.branch;

  const [runtimeModeAcknowledgement, setRuntimeModeAcknowledgement] = useState<{
    threadId: ThreadId;
    baseMode: RuntimeMode;
    baseUpdatedAt: string;
    mode: RuntimeMode;
  } | null>(null);
  const serverRuntimeMode = serverThread?.runtimeMode;
  const serverThreadUpdatedAt = serverThread?.updatedAt;
  const acknowledgeRuntimeModeChange = useCallback(
    (mode: RuntimeMode) => {
      if (serverRuntimeMode === undefined || serverThreadUpdatedAt === undefined) return;
      setRuntimeModeAcknowledgement({
        threadId,
        baseMode: serverRuntimeMode,
        baseUpdatedAt: serverThreadUpdatedAt,
        mode,
      });
    },
    [serverRuntimeMode, serverThreadUpdatedAt, threadId],
  );
  const acknowledgedRuntimeMode =
    runtimeModeAcknowledgement?.threadId === threadId &&
    runtimeModeAcknowledgement.baseMode === serverRuntimeMode &&
    runtimeModeAcknowledgement.baseUpdatedAt === serverThreadUpdatedAt
      ? runtimeModeAcknowledgement.mode
      : serverRuntimeMode;
  const runtimeMode =
    acknowledgedRuntimeMode ??
    draftState.composerDraft.runtimeMode ??
    activeThread?.runtimeMode ??
    DEFAULT_RUNTIME_MODE;

  const interactionMode =
    draftState.composerDraft.interactionMode ??
    activeThread?.interactionMode ??
    DEFAULT_INTERACTION_MODE;
  const isServerThread = serverThread !== undefined;
  const isLocalDraftThread = !isServerThread && localDraftThread !== undefined;
  const canCheckoutPullRequestIntoThread = isLocalDraftThread;
  const diffOpen = rawSearch.panel === "diff";
  const browserOpen = rawSearch.panel === "browser";
  const resolvedDiffOpen = panelState ? panelState.panel === "diff" : diffOpen;
  const onRespondToAsyncUserInput = useAsyncUserInputResponse(threadId);
  const activeThreadId = activeThread?.id ?? null;
  const activeLatestTurn = activeThread?.latestTurn ?? null;
  // Read once so memos depend on the turn id; a `foo?.bar` read inside a memo makes React Compiler infer `foo` and bail out.
  const activeLatestTurnId = activeLatestTurn?.turnId ?? null;
  const activeLatestTurnState = activeLatestTurn?.state ?? null;
  const isNativeSubagentMessagingUnavailable = Boolean(
    activeThread &&
    (activeThread.creationSource === "provider_native" ||
      activeThread.id.startsWith("subagent:")) &&
    ((activeThread.session?.provider ?? activeThread.modelSelection.provider) === "codex" ||
      activeThread.session?.status !== "running" ||
      activeThread.session.activeTurnId === null ||
      activeLatestTurnState !== "running" ||
      activeLatestTurnId !== activeThread.session.activeTurnId),
  );
  const threadActivities = activeThread?.activities ?? EMPTY_ACTIVITIES;
  const {
    settled: latestTurnSettled,
    live: latestTurnLive,
    activeTurnId: activeTurnIdForTranscript,
    workStartedAt: activeWorkStartedAt,
  } = deriveLatestTurnLiveness({
    latestTurn: activeLatestTurn,
    messages: activeThread?.messages ?? EMPTY_MESSAGES,
    activities: threadActivities,
    session: activeThread?.session ?? null,
  });
  const threadProvider = activeThread?.session?.provider ?? activeThread?.modelSelection.provider;
  const quotaInstanceId =
    activeThread?.session?.providerInstanceId ??
    activeThread?.modelSelection.instanceId ??
    threadProvider;
  const activeProjectId = activeThread?.projectId ?? draftThread?.projectId ?? null;
  const activeProject = useStore(
    useMemo(() => createProjectSelector(activeProjectId), [activeProjectId]),
  );
  const { deletePlaceholderTerminalThread, handleClearConversation, handleNewThread } =
    useChatThreadActions(activeSplitView, activeProject?.id ?? null, navigate, t);
  const terminalController = useChatTerminalController({
    threadId,
    activeThreadId,
    activeThread,
    activeProjectPresent: activeProject !== undefined,
    isFocusedPane,
    isServerThread,
    confirmTerminalClose: settings.confirmTerminalTabClose,
    onDeletePlaceholderThread: deletePlaceholderTerminalThread,
  });
  const {
    terminalState,
    requestTerminalFocus,
    terminalWorkspaceOpen,
    terminalWorkspaceTerminalTabActive,
    setTerminalPresentationMode,
    setTerminalWorkspaceLayout,
    setTerminalWorkspaceTab,
    openChatThreadPageInStore: storeOpenChatThreadPage,
    openTerminalThreadPageInStore: storeOpenTerminalThreadPage,
    closeTerminal,
  } = terminalController;
  const localProjectInstructions = useProjectInstructionsStore((state) =>
    activeProjectId ? (state.instructionsByProjectId[activeProjectId] ?? "") : "",
  );
  const setProjectInstructions = useProjectInstructionsStore((state) => state.setInstructions);
  const serverProjectInstructions = useProjectInstructionsSource(activeProjectId ?? null);
  const projectInstructions = serverProjectInstructions.serverBacked
    ? serverProjectInstructions.instructions
    : localProjectInstructions;
  const homeDir = useWorkspacePathsStore((state) => state.homeDir);
  const chatWorkspaceRoot = useWorkspacePathsStore((state) => state.chatWorkspaceRoot);
  const studioWorkspaceRoot = useWorkspacePathsStore((state) => state.studioWorkspaceRoot);
  const groupsWorkspaceRoot = useWorkspacePathsStore((state) => state.groupsWorkspaceRoot);
  const [renameDialogOpen, setRenameDialogOpen] = useState(false);
  const isHomeChatContainer = isHomeChatContainerProject(activeProject, {
    homeDir,
    chatWorkspaceRoot,
  });
  const isGroupContainer = isGroupContainerProject(activeProject, {
    homeDir,
    chatWorkspaceRoot,
    studioWorkspaceRoot,
    groupsWorkspaceRoot,
  });
  const isMateHub = useIsMateProject(activeProject?.id);
  const isContainerLandingProject = isHomeChatContainer || isGroupContainer;
  const activeProjectDisplayName = isHomeChatContainer
    ? activeProject?.folderName
    : activeProject?.name;
  const activeProjectScripts =
    activeProject?.kind === "project" ? activeProject.scripts : undefined;
  const resolvedThreadEnvMode = isGroupContainer
    ? "local"
    : isServerThread
      ? (activeThread?.envMode ?? null)
      : (draftThread?.envMode ?? null);
  const resolvedThreadWorktreePath = isGroupContainer
    ? null
    : isServerThread
      ? (activeThread?.worktreePath ?? null)
      : (draftThread?.worktreePath ?? null);
  const resolvedThreadWorkingDirectory = isServerThread
    ? (activeThread?.workingDirectory ?? null)
    : (draftThread?.workingDirectory ?? null);
  const diffEnvironmentState = resolveDiffEnvironmentState({
    projectCwd: activeProject?.cwd ?? null,
    envMode: resolvedThreadEnvMode,
    worktreePath: resolvedThreadWorktreePath,
  });
  const diffEnvironmentPending = diffEnvironmentState.pending;
  const diffDisabledReason = diffEnvironmentState.disabledReason;
  const repoDiffBadgeRefreshIntervalMs =
    isFocusedPane && latestTurnLive && !diffEnvironmentPending && !resolvedDiffOpen
      ? GIT_WORKING_TREE_DIFF_LIVE_REFETCH_INTERVAL_MS
      : false;
  const activeThreadAssociatedWorktree = useMemo(
    () =>
      deriveAssociatedWorktreeMetadata({
        branch: activeThread?.branch ?? null,
        worktreePath: activeThread?.worktreePath ?? null,
        ...(activeThread?.associatedWorktreePath !== undefined
          ? { associatedWorktreePath: activeThread.associatedWorktreePath }
          : {}),
        ...(activeThread?.associatedWorktreeBranch !== undefined
          ? { associatedWorktreeBranch: activeThread.associatedWorktreeBranch }
          : {}),
        ...(activeThread?.associatedWorktreeRef !== undefined
          ? { associatedWorktreeRef: activeThread.associatedWorktreeRef }
          : {}),
      }),
    [activeThread],
  );
  const threadWorkspaceCwd = activeProject
    ? resolveSharedThreadWorkspaceCwd({
        projectCwd: activeProject.cwd,
        envMode: resolvedThreadEnvMode,
        worktreePath: resolvedThreadWorktreePath,
        workingDirectory: resolvedThreadWorkingDirectory,
      })
    : null;
  const threadArtifactWorkspaceRoot = resolveThreadArtifactWorkspaceRoot({
    isGroupContainer,
    projectCwd: activeProject?.cwd ?? null,
    threadWorkspaceCwd,
  });
  const gitCwd = threadWorkspaceCwd;
  const gitBranchSourceCwd = isGroupContainer
    ? threadWorkspaceCwd
    : activeProject
      ? resolveThreadBranchSourceCwd({
          projectCwd: activeProject.cwd,
          worktreePath: resolvedThreadWorktreePath,
        })
      : null;
  const branchesQuery = useQuery(gitBranchesQueryOptions(gitBranchSourceCwd));
  const gitStatusQuery = useQuery(gitStatusQueryOptions(gitBranchSourceCwd));

  const { coordinatorThreadIds, summariesByProjectId, summaryFor } = useProjectAgentSummaries();
  const isCoordinatorConversation = Boolean(
    activeThread && coordinatorThreadIds.has(activeThread.id),
  );
  const mateEngineSwitchable =
    mateEngine != null &&
    activeThread != null &&
    canSwitchThreadProviderNow({ thread: activeThread });
  const providerModels = useChatProviderModels({
    threadId,
    activeThread,
    activeProject,
    composerDraft: draftState.composerDraft,
    settings,
    newChatDefault,
    resolvedThreadWorktreePath,
    allowProviderHandoff: isServerThread && (!isCoordinatorConversation || mateEngineSwitchable),
  });
  const {
    serverConfigQuery,
    selectedProvider,
    providerInstances,
    selectedProviderInstanceId,
    selectedModel,
    selectedRuntimeModel,
    selectedPromptEffort,
    selectedModelSelection,
    providerOptionsForDispatch,
  } = providerModels;
  useLiveThreadModelSelection({
    threadId,
    serverModelSelection: mateEngine ? mateEngine.modelSelection : serverThread?.modelSelection,
    composerModelSelection: selectedModelSelection,
    ...(mateEngine ? { sync: mateEngineSync } : {}),
  });
  useDraftProviderPrewarm({
    threadId,
    enabled:
      isLocalDraftThread &&
      (resolvedThreadEnvMode ?? "local") === "local" &&
      resolvedThreadWorktreePath === null &&
      resolvedThreadWorkingDirectory === null,
    projectId: activeProject?.id,
    modelSelection: selectedModelSelection,
    runtimeMode,
    prompt: draftState.prompt,
  });
  const selectedProviderInstances = useMemo(
    () => providerInstances.filter((instance) => instance.provider === selectedProvider),
    [providerInstances, selectedProvider],
  );
  const selectedProviderInstanceLabel = resolveProviderInstanceLabel(
    selectedProviderInstances,
    selectedProviderInstanceId,
    t,
  );
  const computerControlMode = resolveComputerInvocationMode({
    messageText: draftState.prompt,
    enableComputerControl: resolveComputerControlDefault(settings.computerControlEnabled),
  });
  const enableComputerControl = computerControlMode !== "off";
  const featureFlags = useFeatureFlags();
  const showDebugTaskBanner = import.meta.env.DEV && featureFlags["show-debug-task-banner"];

  const phase = derivePhase(activeThread?.session ?? null);
  const isConnecting = phase === "connecting";
  const providerDisplayName =
    PROVIDER_DISPLAY_NAMES[activeThread?.session?.provider ?? selectedProvider];

  const pendingInteractions = useChatPendingInteractions({
    threadId,
    activeThread,
    runtimeMode,
    promptRef: draftState.promptRef,
    setPrompt: draftState.setPrompt,
    setComposerCursor: draftState.setComposerCursor,
    setComposerTrigger: draftState.setComposerTrigger,
    setComposerHighlightedItemId,
  });
  const approvalRuleAction = useMateRuleAction(
    threadId,
    pendingInteractions.activePendingApproval,
    pendingInteractions.onRespondToApproval,
  );
  const pendingQuestionOpen =
    pendingInteractions.activePendingUserInputKey !== null &&
    pendingInteractions.activePendingUserInputKey !== collapsedPendingUserInputKey;
  const hasLiveTurn = phase === "running";

  const localDispatchState = useChatLocalDispatch({
    threadId,
    phase,
    activeLatestTurn,
    activeThread,
    activePendingApproval: pendingInteractions.activePendingApproval,
    activePendingUserInput: pendingInteractions.activePendingUserInput,
  });

  // Resolve the edit target from raw sequence-ordered messages like the server; createdAt-sorted rows can show the button on a rejected message.
  const editableUserMessageId = useMemo(() => {
    if (!activeThread || !isServerThread) {
      return null;
    }
    const editTarget = resolveLatestTailUserMessageEditTarget({
      messages: activeThread.messages,
      activeTurnId: runningSessionActiveTurnId(activeThread.session),
      failedTailTurn: failedTailTurnHintFor(activeThread.latestTurn),
    });
    return editTarget.editable ? (editTarget.messageId as MessageId) : null;
  }, [activeThread, isServerThread]);

  const automationState = useChatAutomationSetup({
    threadId,
    hasLiveTurn,
    promptRef: draftState.promptRef,
    setComposerDraftPrompt: draftState.setComposerDraftPrompt,
  });
  const isWorking =
    hasLiveTurn ||
    localDispatchState.isSendBusy ||
    isConnecting ||
    isRevertingCheckpoint ||
    localDispatchState.isAwaitingTurnStart;
  const recoverableTurnId = activeLatestTurnState === "error" ? activeLatestTurnId : null;
  const turnRecoveryDisabled =
    localDispatchState.isSendBusy ||
    isConnecting ||
    isWorking ||
    pendingInteractions.pendingApprovals.length > 0 ||
    pendingInteractions.pendingUserInputs.length > 0;
  const hasStreamingAssistantText = Boolean(
    activeThread?.messages.findLast((message) => message.role === "assistant" && message.streaming),
  );
  const activeTurnLayoutLive = isWorking || !latestTurnSettled;
  const [keepSettledActiveTurnLayout, setKeepSettledActiveTurnLayout] = useState(false);
  const previousActiveTurnLayoutLiveRef = useRef(activeTurnLayoutLive);
  const previousActiveTurnLayoutKeyRef = useRef<string | null>(null);
  const activeTurnLayoutKey =
    activeThreadId === null ? null : `${activeThreadId}:${activeLatestTurnId ?? "idle"}`;
  const activeTurnInProgress = activeTurnLayoutLive || keepSettledActiveTurnLayout;
  const isComposerApprovalState = pendingInteractions.activePendingApproval !== null;
  const isSidechatExpired = Boolean(activeThread?.sidechatExpiredAt);
  const backgroundTaskStopThreadId =
    !environmentEnabled && isServerThread && !isSidechatExpired ? activeThreadId : null;
  const stopBackgroundTask = useStopBackgroundTask(backgroundTaskStopThreadId);
  const isComposerEditorDisabled =
    isConnecting ||
    isComposerApprovalState ||
    isSidechatExpired ||
    isNativeSubagentMessagingUnavailable;

  const { timelineMessages, optimisticUserMessages, setOptimisticUserMessages } =
    useChatTimelineMessages({
      threadId,
      activeThread,
      pendingAutomationConversation: automationState.pendingAutomationConversation,
    });
  const visibleQueuedComposerTurns = useMemo(() => {
    if (optimisticUserMessages.length === 0 || draftState.queuedComposerTurns.length === 0) {
      return draftState.queuedComposerTurns;
    }
    const optimisticQueueIds = new Set(
      optimisticUserMessages.map((message) => message.queuedTurnId),
    );
    return draftState.queuedComposerTurns.filter((turn) => !optimisticQueueIds.has(turn.id));
  }, [optimisticUserMessages, draftState.queuedComposerTurns]);

  const derivations = useChatThreadDerivations({
    threadId,
    activeThread,
    activeThreadId,
    serverThread,
    isServerThread,
    activeProject,
    activeProjectDisplayName,
    isContainerLandingProject,
    activeLatestTurn,
    threadActivities,
    timelineMessages,
    optimisticUserMessages,
    latestTurnSettled,
    latestTurnLive,
    environmentEnabled,
    isWorking,
    pendingApprovals: pendingInteractions.pendingApprovals,
    pendingUserInputs: pendingInteractions.pendingUserInputs,
    isGroupContainer,
    isMateHub,
    isCoordinatorConversation,
    coordinatorThreadIds,
    summaryFor,
    threadProjects: automationState.automationProjects,
    activeSplitView,
    mateEngine: mateEngine ?? null,
    mateEngineSwitchable,
    showDebugTaskBanner,
    planSidebarOpen,
    threadProvider: threadProvider ?? selectedProvider,
    crossTaskSourceThreadId,
    crossTaskSourceThread,
    crossTaskOrigin,
    t,
  });

  const showPlanFollowUpPrompt =
    pendingInteractions.pendingUserInputs.length === 0 &&
    interactionMode === "plan" &&
    latestTurnSettled &&
    hasActionableProposedPlan(derivations.activeProposedPlan);
  const canCollapsePastedTextToDraft = shouldEnableComposerPastedTextCollapse({
    isComposerApprovalState,
    hasPendingUserInput: pendingInteractions.pendingUserInputs.length > 0,
    showPlanFollowUpPrompt,
  });
  const composerFooterHasWideActions =
    showPlanFollowUpPrompt || pendingInteractions.activePendingProgress !== null;

  // Kept after the turn settles: collapsing the tail spacer would visibly yank the settled transcript.
  const [tailAnchor, setTailAnchor] = useState<{
    threadId: ThreadId;
    messageId: MessageId;
  } | null>(null);

  const threadDetailHydration = resolveThreadDetailHydration({
    isServerThread,
    hasTimelineEntries: derivations.timelineEntries.length > 0,
    detailSyncState: threadDetailSyncState,
  });
  // Turn/session updates can arrive before the first transcript row; terminal turns may lack start timestamps after restore/import.
  const hasPendingThreadWork =
    isWorking || (activeLatestTurnState === "running" && !latestTurnSettled);
  const isCenteredEmptyLanding =
    renderTranscript === undefined &&
    derivations.timelineEntries.length === 0 &&
    !hasPendingThreadWork &&
    !activeThread?.parentThreadId &&
    !derivations.activeThreadIsSidechat &&
    !isEditorRail &&
    threadDetailHydration === "ready";
  const isEmptyChatLanding =
    isCenteredEmptyLanding && Boolean(homeDir) && isContainerLandingProject;
  const standaloneSidechatContext =
    activeThread && isStandaloneSidechatThread(activeThread) ? activeThread.sidechatContext : null;
  const standaloneSidechatItemNoun =
    standaloneSidechatContext?.itemKind === "issue" ? t("settings:issue") : t("chat:pullRequest");

  const keybindings = serverConfigQuery.data?.keybindings ?? EMPTY_KEYBINDINGS;
  const availableEditors = serverConfigQuery.data?.availableEditors ?? EMPTY_AVAILABLE_EDITORS;
  const activeThreadWorktreePath = isGroupContainer ? null : (activeThread?.worktreePath ?? null);
  const hasNativeUserMessages = useMemo(
    () =>
      activeThread?.messages.some(
        (message) =>
          message.role === "user" &&
          (message.source === "native" || message.source === "async-user-input"),
      ) ?? false,
    [activeThread?.messages],
  );
  // Left to React Compiler: the hand-written dep array could not be preserved (it cannot prove threadWorkspaceCwd is unmutated) and bailed out.
  const terminalRuntimeProjectCwd = isGroupContainer
    ? threadWorkspaceCwd
    : (activeProject?.cwd ?? null);
  const threadTerminalRuntimeEnv = terminalRuntimeProjectCwd
    ? projectScriptRuntimeEnv({
        project: {
          cwd: terminalRuntimeProjectCwd,
        },
        worktreePath: activeThreadWorktreePath,
      })
    : EMPTY_TERMINAL_RUNTIME_ENV;
  const isGitRepo = resolveGitRepoUiState({
    isGroupContainer,
    queriedIsRepo: branchesQuery.data?.isRepo,
  });
  const showGitActions = isGroupContainer
    ? Boolean(resolvedThreadWorkingDirectory) && isGitRepo
    : !isContainerLandingProject || Boolean(resolvedThreadWorktreePath);
  const repoDiffTotals = useRepoDiffTotals({
    gitCwd: threadWorkspaceCwd,
    isGitRepo,
    refetchInterval: repoDiffBadgeRefreshIntervalMs,
  });

  const isTerminalPrimarySurface = terminalState.entryPoint === "terminal";
  const isTerminalEnvironmentContext =
    isTerminalPrimarySurface || terminalWorkspaceTerminalTabActive;
  const shouldShowProviderHealthBanner = shouldRenderProviderHealthBanner({
    threadEntryPoint: terminalState.entryPoint,
    terminalWorkspaceTerminalTabActive,
  });
  const shouldRenderChatPaneContent = !(
    terminalWorkspaceTerminalTabActive && terminalState.workspaceLayout === "terminal-only"
  );

  const {
    pendingComposerFocusRef,
    resolveComposerFocusTarget,
    focusComposer,
    toggleComposerFocus,
    scheduleComposerFocus,
  } = useComposerFocus(draftState.composerEditorRef, isComposerEditorDisabled);
  const { change: handleComputerControlModeChange, sequence: computerControlChangeSequence } =
    useComputerControlModeChange({
      threadId,
      setMode: draftState.setComposerDraftComputerControlMode,
      focusComposer: scheduleComposerFocus,
    });

  const composerSetup = useChatComposerSetup({
    threadId,
    paneScopeId,
    activeThread,
    activeThreadId,
    activeProject,
    draftThread,
    isServerThread,
    isGroupContainer,
    isContainerLandingProject,
    shouldRenderChatPaneContent,
    hideHeader,
    designCanvasAccess,
    settings,
    updateSettings,
    assistantDeliveryMode,
    draftState,
    providerModels,
    serverConfigQuery,
    threadActivities,
    threadProvider,
    quotaInstanceId,
    dismissedProviderHealthBannerKeys,
    dismissedRateLimitBannerKey,
    hasLiveTurn,
    isWorking,
    isConnecting,
    activePendingApproval: pendingInteractions.activePendingApproval,
    pendingUserInputs: pendingInteractions.pendingUserInputs,
    activeBackgroundTasks: derivations.activeBackgroundTasks,
    localDispatchState,
    threadProjects: automationState.automationProjects,
    gitCwd,
    branchesQueryData: branchesQuery.data,
    gitStatusQueryData: gitStatusQuery.data,
    resolvedThreadEnvMode,
    resolvedThreadWorktreePath,
    settledThreadBranchAtActivation,
    settledThreadBranchWarningDismissedThreadId,
    composerCommandPicker,
    isComposerExtrasPanelOpen,
    composerHighlightedItemId,
    setComposerHighlightedItemId,
    setIsModelPickerOpen,
    setIsTraitsPickerOpen,
    setStoreThreadError,
    setLocalDraftErrorsByThreadId,
    computerControlMode,
    enableComputerControl,
    computerControlGeneration,
    runtimeMode,
    interactionMode,
    scheduleComposerFocus,
    t,
  });

  const isComposerModelEffortPickerOpen =
    isModelPickerOpen || isTraitsPickerOpen || composerSetup.isEffortPreviewOpen;
  const usageLimitInputs = {
    rateLimitStatus: composerSetup.enabledRateLimitStatus,
    recovery: phase !== "running" ? (activeThread?.usageLimitRecovery ?? null) : null,
  };
  const activeUsageLimitCardKey = activeThread
    ? usageLimitCardKey(activeThread.id, usageLimitInputs)
    : null;
  const usageLimitCardOpen =
    activeUsageLimitCardKey !== null && activeUsageLimitCardKey !== collapsedUsageLimitCardKey;

  const projectScripts = useChatProjectScripts({
    activeThreadId,
    activeThread,
    activeProject,
    gitCwd,
    isGroupContainer,
    setThreadError: composerSetup.setThreadError,
  });
  const runtimeModes = useChatRuntimeModes({
    onRuntimeModePersisted: acknowledgeRuntimeModeChange,
    threadId,
    activeThread,
    serverThread,
    isLocalDraftThread,
    runtimeMode,
    interactionMode,
    selectedProvider,
    selectedRuntimeModel,
    selectedModelSelection,
    activeProviderStatus: composerSetup.activeProviderStatus,
    scheduleComposerFocus,
  });

  const transcriptScroll = useChatTranscriptScroll({
    activeThreadId,
    legendListRef,
    timelineEntries: derivations.timelineEntries,
    hasStreamingAssistantText,
    composerTranscriptInsetPx,
    isInactiveSplitPane,
  });
  const selectionChatEnvMode = useProjectEnvironmentStore((state) =>
    activeProject ? state.envModeByProjectId[activeProject.id] : undefined,
  );
  const transcriptSelectionAction = useTranscriptAssistantSelectionAction({
    threadId,
    enabled:
      Boolean(activeThread) &&
      !isInactiveSplitPane &&
      !isSidechatExpired &&
      pendingInteractions.pendingUserInputs.length === 0 &&
      !isComposerApprovalState,
    composerImagesRef: draftState.composerImagesRef,
    composerFilesRef: draftState.composerFilesRef,
    composerAssistantSelectionsRef: draftState.composerAssistantSelectionsRef,
    addComposerAssistantSelectionToDraft: draftState.addComposerAssistantSelectionToDraft,
    canReferenceAssistantSelection: (selection) =>
      !automationState.isPendingSetupBubbleId(MessageId.makeUnsafe(selection.assistantMessageId)),
    scheduleComposerFocus,
    onMessagesClickCaptureBase: transcriptScroll.onMessagesClickCaptureBase,
    onMessagesPointerCancelBase: transcriptScroll.onMessagesPointerCancelBase,
    onMessagesPointerDownBase: transcriptScroll.onMessagesPointerDownBase,
    onMessagesPointerUpBase: transcriptScroll.onMessagesPointerUpBase,
    onMessagesScrollBase: transcriptScroll.onMessagesScrollBase,
    onMessagesTouchEndBase: transcriptScroll.onMessagesTouchEndBase,
    onMessagesTouchMoveBase: transcriptScroll.onMessagesTouchMoveBase,
    onMessagesTouchStartBase: transcriptScroll.onMessagesTouchStartBase,
    onMessagesWheelBase: transcriptScroll.onMessagesWheelBase,
  });

  const canvasSelectionCard = useCanvasSelectionCard(threadId);
  const composerPrediction = useComposerPrediction({
    target: resolveComposerPredictionTarget({
      enabled:
        settings.showComposerSuggestions &&
        readExecutionContext()?.execution.capabilities.composerPredictions === true &&
        isServerThread &&
        !isEditorRail &&
        !isInactiveSplitPane &&
        !derivations.activeThreadIsSidechat,
      hostId: executionNamespace() ?? null,
      threadId: activeThread?.id ?? null,
      providerInstanceId: resolveComposerPredictionInstanceId(activeThread),
      latestTurn: activeLatestTurn,
      latestTurnSettled,
      hasStreamingAssistant: hasStreamingAssistantText,
    }),
    canShow: canShowComposerPrediction({
      prompt: draftState.prompt,
      hasAttachments:
        draftState.composerImages.length > 0 ||
        draftState.composerFiles.length > 0 ||
        draftState.composerTerminalContexts.length > 0 ||
        draftState.composerPastedTexts.length > 0 ||
        draftState.composerAssistantSelections.length > 0 ||
        draftState.composerBrowserAnnotations.length > 0 ||
        draftState.composerPullRequestContexts.length > 0 ||
        draftState.composerFileComments.length > 0 ||
        canvasSelectionCard !== null,
      menuOpen: composerSetup.composerMenuOpen,
      hasLiveTurn: isWorking,
      hasQueuedTurns: visibleQueuedComposerTurns.length > 0,
      hasPendingUserInput:
        pendingInteractions.pendingUserInputs.length > 0 ||
        pendingInteractions.activePendingProgress !== null,
      isApprovalState: isComposerApprovalState,
      isReadOnly:
        derivations.isSubagentThreadView ||
        isNativeSubagentMessagingUnavailable ||
        isComposerEditorDisabled,
    }),
    prompt: draftState.prompt,
  });
  const composerSingleRow = useComposerSingleRow({
    formRef: composerFormRef,
    prompt: pendingInteractions.activePendingProgress
      ? pendingInteractions.activePendingProgress.customAnswer
      : draftState.prompt,
    prediction: composerPrediction.ghost,
    eligible:
      !isCenteredEmptyLanding &&
      !isComposerApprovalState &&
      !showPlanFollowUpPrompt &&
      !(
        automationState.pendingAutomationConversation &&
        automationState.pendingAutomationConversation.threadId === threadId
      ) &&
      !(serverThread?.snoozedUntil != null && serverThread.archivedAt == null) &&
      !composerSetup.isPreparingComposerImages &&
      draftState.composerAssistantSelections.length === 0 &&
      draftState.composerBrowserAnnotations.length === 0 &&
      draftState.composerFileComments.length === 0 &&
      draftState.composerPastedTexts.length === 0 &&
      draftState.composerPullRequestContexts.length === 0 &&
      draftState.composerFiles.length === 0 &&
      draftState.composerImages.length === 0 &&
      canvasSelectionCard === null,
  });

  const {
    backgroundSubagent: onBackgroundSubagentStripItem,
    stopSubagent: onStopSubagentStripItem,
  } = useSubagentRunControls(derivations.stripSourceThreadId);

  const secondaryActions = useChatSecondaryActions({
    threadId,
    activeThread,
    activeThreadId,
    activeProject,
    activeProjectId,
    activeRootBranch: composerSetup.activeRootBranch,
    activeThreadAssociatedWorktree,
    isServerThread,
    isLocalDraftThread,
    canCheckoutPullRequestIntoThread,
    hideHeader,
    isEditorRail,
    isMobileViewport,
    isMateChat,
    isCoordinatorConversation,
    diffOpen,
    browserOpen,
    diffEnvironmentPending,
    splitViewId: rawSearch.splitViewId ?? null,
    gitBranchSourceCwd,
    settings,
    navigate,
    queryClient,
    onToggleDiffPanel,
    onToggleBrowserPanel,
    onOpenBrowserUrl,
    onOpenTurnDiffPanel,
    onOpenLinkedThread,
    standaloneSidechatContext,
    draftState,
    pinnedMessages: derivations.pinnedMessages,
    projectInstructions,
    threadNotes: derivations.threadNotes,
    isPendingSetupBubbleId: automationState.isPendingSetupBubbleId,
    timelineControllerRef,
    setPullRequestDialogState,
    setComposerHighlightedItemId,
    setExpandedImage,
    isRevertingCheckpoint,
    setIsRevertingCheckpoint,
    setPendingFileUndo,
    hasLiveTurn,
    isSendBusy: localDispatchState.isSendBusy,
    isConnecting,
    setThreadError: composerSetup.setThreadError,
    handoffDisabled: derivations.handoffDisabled,
    blockedProviderHandoff: derivations.blockedProviderHandoff,
    scheduleComposerFocus,
    activeTurnLiveDiffState: derivations.activeTurnLiveDiffState,
    revertTurnCountByUserMessageId: derivations.revertTurnCountByUserMessageId,
    hubApprovalThreadIds: derivations.hubApprovalThreadIds,
    runningSubagentRunParentId: derivations.runningSubagentRunParentId,
    subagentRunLiveTurnId: derivations.subagentRunLiveTurnId,
    subagentRunThreads: derivations.subagentRunThreads,
    backgroundedSubagentToolUseIds: derivations.backgroundedSubagentToolUseIds,
    subagentTaskEnds: derivations.subagentTaskEnds,
    subagentRuntimeRetired: derivations.subagentRuntimeRetired,
    onStopSubagentStripItem,
    onBackgroundSubagentStripItem,
    handleNewThread,
    runProjectScript: projectScripts.runProjectScript,
    terminalState,
    setTerminalPresentationMode,
    setTerminalWorkspaceLayout,
    setTerminalWorkspaceTab,
    requestTerminalFocus,
    closeTerminal,
    storeOpenChatThreadPage,
    activeProviderHealthBannerDismissalKey: composerSetup.activeProviderHealthBannerDismissalKey,
    setDismissedProviderHealthBannerKeys,
    activeRateLimitBannerDismissalKey: composerSetup.activeRateLimitBannerDismissalKey,
    setDismissedRateLimitBannerKey,
    t,
  });

  // Hoist primitive setting before useMemo so React Compiler dependency inference matches oxlint's jsx-no-constructed-context-values rule.
  const githubLinkOpenTarget = settings.githubLinkOpenTarget;
  const chatLinkActions = useMemo<ChatLinkActions>(
    () => ({
      openInBrowserPanel: secondaryActions.openLinkInBrowser,
      openGitHubItem: secondaryActions.openGitHubItemLink,
      githubLinkOpenTarget,
    }),
    [githubLinkOpenTarget, secondaryActions.openGitHubItemLink, secondaryActions.openLinkInBrowser],
  );

  const auxiliaryPanels = useChatAuxiliaryPanels({
    threadId,
    activeThread,
    activeThreadId,
    activeLatestTurnId,
    activeThreadIsSidechat: derivations.activeThreadIsSidechat,
    activeProject,
    activeProjectId,
    activeProjectScripts,
    lastInvokedScriptByProjectId: projectScripts.lastInvokedScriptByProjectId,
    isLocalDraftThread,
    isGroupContainer,
    isMateHub,
    environmentEnabled,
    isCenteredEmptyLanding,
    isTerminalPrimarySurface,
    isTerminalEnvironmentContext,
    isMobileViewport,
    surfaceMode,
    rightDockOpenProp,
    settings,
    updateSettings,
    newChatDefault,
    gitBranchSourceCwd,
    threadWorkspaceCwd,
    resolvedThreadWorkingDirectory,
    latestTurnSettled,
    threadActivities,
    selectedProvider,
    selectedModelSelection,
    providerOptionsForDispatch,
    quotaInstanceId,
    enabledRateLimitStatus: composerSetup.enabledRateLimitStatus,
    isGitRepo,
    showGitActions,
    resolvedDiffOpen,
    diffDisabledReason,
    repoDiffTotals,
    keybindings,
    availableEditors,
    subagentRoster: derivations.subagentRoster,
    sourceThreadSidechats: derivations.sourceThreadSidechats,
    automationDefinitions: automationState.automationData.definitions,
    pinnedMessages: derivations.pinnedMessages,
    pinnedMessageTextById: derivations.pinnedMessageTextById,
    threadNotes: derivations.threadNotes,
    projectInstructions,
    serverProjectInstructions,
    setProjectInstructions,
    viewModeAction,
    summariesByProjectId,
    isCoordinatorConversation,
    hubMembers: secondaryActions.hubMembers,
    handleCopyProjectInstructionsToNotes: secondaryActions.handleCopyProjectInstructionsToNotes,
    onToggleDiff: secondaryActions.onToggleDiff,
    onOpenAutomation: secondaryActions.onOpenAutomation,
    openBrowserUrl: secondaryActions.openBrowserUrl,
    openHubThread: secondaryActions.openHubThread,
    handleJumpToPinnedMessage: secondaryActions.handleJumpToPinnedMessage,
    handleTogglePinnedMessageDone: secondaryActions.handleTogglePinnedMessageDone,
    handleUnpinMessage: secondaryActions.handleUnpinMessage,
    handleRenamePinnedMessage: secondaryActions.handleRenamePinnedMessage,
    handleNotesChange: secondaryActions.handleNotesChange,
    onRunProjectScriptFromHeader: secondaryActions.onRunProjectScriptFromHeader,
    saveProjectScript: projectScripts.saveProjectScript,
    updateProjectScript: projectScripts.updateProjectScript,
    deleteProjectScript: projectScripts.deleteProjectScript,
    onRegisterCommitAndPushTrigger,
  });

  const composerControls = useChatComposerControls({
    threadId,
    paneScopeId,
    activeThread,
    activeThreadId,
    activeProject,
    activeLatestTurn,
    activeRootBranch: composerSetup.activeRootBranch,
    activeThreadAssociatedWorktree,
    isServerThread,
    isLocalDraftThread,
    isHomeChatContainer,
    isGroupContainer,
    isContainerLandingProject,
    isMateChat,
    isFocusedPane,
    isSidechatExpired,
    isNativeSubagentMessagingUnavailable,
    isComposerApprovalState,
    isCenteredEmptyLanding,
    shouldRenderChatPaneContent,
    surfaceMode,
    hasLiveTurn,
    hasPendingThreadWork,
    hasNativeUserMessages,
    isWorking,
    isConnecting,
    isRevertingCheckpoint,
    setIsRevertingCheckpoint,
    phase,
    settings,
    updateSettings,
    newChatDefault,
    navigate,
    queryClient,
    designCanvasAccess,
    syncServerShellSnapshot,
    setStoreThreadError,
    setStoreThreadWorkspace,
    createWorktreeMutation,
    resolvedThreadWorktreePath,
    resolvedThreadWorkingDirectory,
    threadWorkspaceCwd,
    gitBranchSourceCwd,
    chatWorkspaceRoot,
    currentActiveGitBranch: composerSetup.currentActiveGitBranch,
    runtimeMode,
    interactionMode,
    turnDispatchSettings: composerSetup.turnDispatchSettings,
    computerControlChangeSequence,
    activeContextWindow: composerSetup.activeContextWindow,
    providerStatuses: composerSetup.providerStatuses,
    refreshProviderStatuses: composerSetup.refreshProviderStatuses,
    rememberCustomBinaryPathForDispatch: composerSetup.rememberCustomBinaryPathForDispatch,
    keybindings,
    showGitActions,
    isGitRepo,
    gitBranches: branchesQuery.data?.branches,
    draftState,
    setComposerDraftModelSelectionAndSticky,
    providerModels,
    composerReferences: composerSetup.composerReferences,
    pendingInteractions,
    localDispatchState,
    automationState,
    setOptimisticUserMessages,
    terminalController,
    runtimeModes,
    runProjectScript: projectScripts.runProjectScript,
    handleClearConversation,
    onOpenLinkedThread,
    onToggleDevicePanel,
    onToggleRightDock,
    onToggleDockTerminal,
    onSplitSurface,
    onToggleDiff: secondaryActions.onToggleDiff,
    onToggleBrowser: secondaryActions.onToggleBrowser,
    openRightDockPane: secondaryActions.openRightDockPane,
    closeEnvironmentPanelAfterAction: auxiliaryPanels.closeEnvironmentPanelAfterAction,
    setEnvironmentPanelPreferenceOpen: auxiliaryPanels.setEnvironmentPanelPreferenceOpen,
    environmentPanelPreferenceOpen: auxiliaryPanels.environmentPanelPreferenceOpen,
    providerSwitchBlocked: derivations.providerSwitchBlocked,
    mateEngine,
    composerReply,
    composerFormRef,
    commitAndPushTriggerRef,
    dragDepthRef,
    setIsDragOverComposer,
    focusComposer,
    toggleComposerFocus,
    sendInFlightRef,
    sendPreflightInFlightRef,
    composerSelectLockRef,
    composerMenuOpenRef,
    composerMenuItemsRef,
    activeComposerMenuItemRef,
    localDirectoryMenuRef,
    planSidebarOpen,
    setPlanSidebarOpen,
    planSidebarDismissedForTurnRef,
    planSidebarOpenOnNextThreadRef,
    setThreadFindOpen,
    setThreadFindFocusNonce,
    composerCommandPicker,
    setComposerCommandPicker,
    setIsComposerExtrasPanelOpen,
    composerHighlightedItemId,
    setComposerHighlightedItemId,
    setIsModelPickerOpen,
    setIsTraitsPickerOpen,
    dismissedClaudeSwitchKey,
    setDismissedClaudeSwitchKey,
    submittedClaudeSwitchKey,
    setSubmittedClaudeSwitchKey,
    composerFooterTier,
    setComposerFooterTier,
    composerFooterTierRef,
    composerFooterDemotionWidthsRef,
    composerFooterLayoutSyncRef,
    isComposerFooterCompact,
    setTailAnchor,
    setSettledThreadBranchWarningDismissedThreadId,
    markWorkflowRunPaused,
    markWorkflowRunDismissed,
    workflowRunState: derivations.workflowRunState,
    composerSubagentStripItems: derivations.composerSubagentStripItems,
    onBackgroundSubagentStripItem,
    activeProposedPlan: derivations.activeProposedPlan,
    sidebarProposedPlan: derivations.sidebarProposedPlan,
    activeTaskList: derivations.activeTaskList,
    showPlanFollowUpPrompt,
    visibleQueuedComposerTurns,
    promptHistory: derivations.promptHistory,
    threadNotes: derivations.threadNotes,
    sidechatTargetProviders: composerSetup.sidechatTargetProviders,
    selectedProviderInstanceLabel,
    supportsFastSlashCommand: composerSetup.supportsFastSlashCommand,
    fastModeEnabled: composerSetup.fastModeEnabled,
    canCompactThread: composerSetup.canCompactThread,
    canExecuteSideCommand: composerSetup.canExecuteSideCommand,
    canOfferExportCommand: composerSetup.canOfferExportCommand,
    canOfferDesignCommand: composerSetup.canOfferDesignCommand,
    canOfferSwarmCommand: composerSetup.canOfferSwarmCommand,
    supportsTextNativeReviewCommand: composerSetup.supportsTextNativeReviewCommand,
    providerNativeCommands: composerSetup.providerNativeCommands,
    isLocalFolderBrowserOpen: composerSetup.isLocalFolderBrowserOpen,
    localFolderBrowseRootPath: composerSetup.localFolderBrowseRootPath,
    composerMenuItems: composerSetup.composerMenuItems,
    setThreadError: composerSetup.setThreadError,
    enqueueComposerImages: composerSetup.enqueueComposerImages,
    isPreparingComposerImages: composerSetup.isPreparingComposerImages,
    waitForPendingComposerImages: composerSetup.waitForPendingComposerImages,
    isVoiceRecording: composerSetup.isVoiceRecording,
    isVoiceTranscribing: composerSetup.isVoiceTranscribing,
    startComposerVoiceRecording: composerSetup.startComposerVoiceRecording,
    submitComposerVoiceRecording: composerSetup.submitComposerVoiceRecording,
    composerAutoSendRequest: composerSetup.composerAutoSendRequest,
    setComposerAutoSendRequest: composerSetup.setComposerAutoSendRequest,
    finishComposerVoiceRecordingFromEnter: composerSetup.finishComposerVoiceRecordingFromEnter,
    addPastedTextToDraft: composerSetup.addPastedTextToDraft,
    cycleEffort: composerSetup.cycleEffort,
    handleModelPickerOpenChange: composerSetup.handleModelPickerOpenChange,
    handleTraitsPickerOpenChange: composerSetup.handleTraitsPickerOpenChange,
    dismissEffortPreview: composerSetup.dismissEffortPreview,
    scheduleComposerFocus,
    armTranscriptAutoFollow: transcriptScroll.armTranscriptAutoFollow,
    tailAnchorScrollInFlightRef: transcriptScroll.tailAnchorScrollInFlightRef,
    composerPredictionController: composerPrediction.controller,
    onHandoffToWorktree: secondaryActions.onHandoffToWorktree,
    onHandoffToLocal: secondaryActions.onHandoffToLocal,
    confirmWorktreeHandoff: secondaryActions.confirmWorktreeHandoff,
    setOpenAgentActivityId: derivations.setOpenAgentActivityId,
    handleComputerControlModeChange,
    t,
  });

  useChatViewLayoutEffects({
    threadId,
    activeThread,
    activeThreadId,
    activeLatestTurn,
    latestTurnSettled,
    isInactiveSplitPane,
    composerFocusOnRequest,
    isFocusedPane,
    isCenteredEmptyLanding,
    anchorSentMessagesToTop: settings.anchorSentMessagesToTop,
    markThreadVisited,
    setComposerCommandPicker,
    setIsComposerExtrasPanelOpen,
    setIsModelPickerOpen,
    setIsTraitsPickerOpen,
    setThreadFindOpen,
    threadFindHighlightStore,
    activeThreadBranchAtActivation,
    setActiveThreadBranchAtActivation,
    setSettledThreadBranchWarningDismissedThreadId,
    pendingThreadBranchActivationRef,
    pendingFileUndo,
    setPendingFileUndo,
    setIsRevertingCheckpoint,
    openAgentActivityId: derivations.openAgentActivityId,
    setOpenAgentActivityId: derivations.setOpenAgentActivityId,
    agentActivityDetailById: derivations.agentActivityTimelineState.detailById,
    activeTurnLayoutKey,
    activeTurnLayoutLive,
    previousActiveTurnLayoutKeyRef,
    previousActiveTurnLayoutLiveRef,
    setKeepSettledActiveTurnLayout,
    composerMenuOpen: composerSetup.composerMenuOpen,
    composerMenuItems: composerSetup.composerMenuItems,
    activeComposerMenuItem: composerSetup.activeComposerMenuItem,
    composerMenuOpenRef,
    composerMenuItemsRef,
    activeComposerMenuItemRef,
    pendingComposerFocusRef,
    resolveComposerFocusTarget,
    focusComposer,
    scheduleComposerFocus,
    tailAnchorScrollInFlightRef: transcriptScroll.tailAnchorScrollInFlightRef,
    setTailAnchor,
    composerFormRef,
    composerStatusRowRef,
    composerFooterHasWideActions,
    setIsComposerFooterCompact,
    setComposerFooterTier,
    composerFooterTierRef,
    composerFooterDemotionWidthsRef,
    composerFooterLayoutSyncRef,
    composerFormHeightRef,
    planSidebarOpenOnNextThreadRef,
    planSidebarDismissedForTurnRef,
    setPullRequestDialogState,
    setRenameDialogOpen,
    setPlanSidebarOpen,
    setExpandedImage,
    setWorktreeHandoffDialogOpen: secondaryActions.setWorktreeHandoffDialogOpen,
    dragDepthRef,
    promptRef: draftState.promptRef,
    setComposerHighlightedItemId,
    setComposerCursor: draftState.setComposerCursor,
    setComposerTrigger: draftState.setComposerTrigger,
    setIsDragOverComposer,
    terminalState,
    terminalWorkspaceOpen,
    terminalOpenByThreadRef,
    activatedThreadIdRef,
    requestTerminalFocus,
    storeOpenTerminalThreadPage,
  });

  if (!activeThread) {
    return (
      <ChatViewEmptyThreadShell
        hideHeader={hideHeader}
        desktopTopBarTrafficLightGutterClassName={desktopTopBarTrafficLightGutterClassName}
        desktopTopBarWindowControlsGutterClassName={desktopTopBarWindowControlsGutterClassName}
      />
    );
  }

  const showOpenThreadTabs =
    settings.showOpenThreadTabs && !isMobileViewport && surfaceMode === "single" && !isEditorRail;

  const branchToolbarProps: ComponentProps<typeof BranchToolbar> = {
    threadId: activeThread.id,
    onEnvModeChange: composerControls.handleEnvModeChange,
    envLocked: Boolean(
      activeThread.messages.length > 0 ||
      (activeThread.session !== null && activeThread.session.status !== "closed"),
    ),
    threadDetailReady: threadDetailHydration === "ready",
    ...(derivations.handoffAvailability.workspaceHandoff
      ? {
          onHandoffToWorktree: composerControls.handleHandoffToWorktree,
          onHandoffToLocal: composerControls.handleHandoffToLocal,
          handoffBusy: secondaryActions.handoffBusy,
        }
      : {}),
    onComposerFocusRequest: scheduleComposerFocus,
    ...(isGroupContainer ? { fixedLocalWorkspaceCwd: threadWorkspaceCwd } : {}),
    ...(canCheckoutPullRequestIntoThread
      ? { onCheckoutPullRequestRequest: secondaryActions.openPullRequestDialog }
      : {}),
  };

  const runtimeUsageControlsProps = {
    provider: selectedProvider,
    runtimeModel: selectedRuntimeModel,
    providerStatus: composerSetup.activeProviderStatus,
    runtimeMode,
    activeRuntimeMode: activeThread.session?.activeTurnId
      ? activeThread.session.runtimeMode
      : undefined,
    onRuntimeModeChange: runtimeModes.handleRuntimeModeChange,
    contextWindow: composerSetup.activeContextWindow,
    cumulativeCostUsd: composerSetup.activeCumulativeCostUsd,
    activeContextWindowLabel: composerControls.contextWindowSelectionStatus.activeLabel,
    pendingContextWindowLabel: composerControls.contextWindowSelectionStatus.pendingSelectedLabel,
  };

  const pickerProps = {
    showProviderInstancePicker: shouldShowComposerProviderInstancePicker({
      selectedProviderInstanceId,
      providerInstances: selectedProviderInstances,
    }),
    providerModels,
    isComposerFooterCompact,
    composerModelEffortPickerWidthClassName:
      composerControls.composerModelEffortPickerWidthClassName,
    composerFooterControlsPlan: composerControls.composerFooterControlsPlan,
    composerContextWindowLabel: composerControls.composerContextWindowLabel,
    composerStatusInBar,
    composerFastModeNotice: composerControls.composerFastModeNotice,
    providerStatuses: composerSetup.providerStatuses,
    threadId,
    selectedProviderModelOptions: composerSetup.currentProviderModelOptions,
    prompt: draftState.prompt,
    settings,
    isComposerModelEffortPickerOpen,
    keybindings,
    onProviderInstanceChange: composerControls.onProviderInstanceSelect,
    onManageAccounts: composerControls.openProviderAccountSettings,
    onPromptChange: composerControls.setPromptFromTraits,
    onProviderModelChange: composerControls.handleProviderModelChange,
    onSelectionCommitted: scheduleComposerFocus,
    onOpenChange: composerControls.handleComposerModelEffortPickerOpenChange,
  };

  const mateComposerStatusRow = composerStatusTarget ? (
    <MateComposerStatusRow
      composerStatusRowRef={composerStatusRowRef}
      pickerProps={pickerProps}
      runtimeUsageControlsProps={runtimeUsageControlsProps}
    />
  ) : null;

  const relocatedLeadingControls = composerControls.composerFooterControlsPlan
    .relocateLeadingControls ? (
    <ChatComposerRelocatedLeadingControls
      isComposerExtrasPanelOpen={isComposerExtrasPanelOpen}
      toggleComposerExtras={composerControls.toggleComposerExtras}
      isVoiceRecording={composerSetup.isVoiceRecording}
      isVoiceTranscribing={composerSetup.isVoiceTranscribing}
      runtimeUsageControlsProps={runtimeUsageControlsProps}
    />
  ) : null;

  const composerSection = shouldRenderChatPaneContent ? (
    <ChatComposerSection
      threadId={threadId}
      paneScopeId={paneScopeId}
      activeThread={activeThread}
      serverThread={serverThread}
      activeProject={activeProject}
      activeProjectDisplayName={activeProjectDisplayName}
      draftThread={draftThread}
      draftState={draftState}
      pendingInteractions={pendingInteractions}
      automationState={automationState}
      hasTemporaryThreadMarker={hasTemporaryThreadMarker}
      isServerThread={isServerThread}
      isLocalDraftThread={isLocalDraftThread}
      isHomeChatContainer={isHomeChatContainer}
      isGroupContainer={isGroupContainer}
      isCenteredEmptyLanding={isCenteredEmptyLanding}
      isEmptyChatLanding={isEmptyChatLanding}
      isComposerFooterCompact={isComposerFooterCompact}
      isComposerApprovalState={isComposerApprovalState}
      isSidechatExpired={isSidechatExpired}
      isNativeSubagentMessagingUnavailable={isNativeSubagentMessagingUnavailable}
      isMateChat={isMateChat}
      isWorking={isWorking}
      isSendBusy={localDispatchState.isSendBusy}
      isConnecting={isConnecting}
      isPreparingWorktree={localDispatchState.isPreparingWorktree}
      isGitRepo={isGitRepo}
      hasLiveTurn={hasLiveTurn}
      environmentEnabled={environmentEnabled}
      composerStatusInBar={composerStatusInBar}
      composerSingleRow={composerSingleRow}
      isComposerExtrasPanelOpen={isComposerExtrasPanelOpen}
      showComposerLiveChangesHeader={
        latestTurnLive && derivations.activeTurnLiveDiffState.hasChanges
      }
      composerFrameClassName={providerModels.composerProviderState.composerFrameClassName}
      composerSurfaceClassName={providerModels.composerProviderState.composerSurfaceClassName}
      composerFormRef={composerFormRef}
      composerStatusRowRef={composerStatusRowRef}
      localDirectoryMenuRef={localDirectoryMenuRef}
      usageLimitInputs={usageLimitInputs}
      visibleActiveRateLimitStatus={composerSetup.visibleActiveRateLimitStatus}
      usageLimitCardOpen={usageLimitCardOpen}
      activeUsageLimitCardKey={activeUsageLimitCardKey}
      setCollapsedUsageLimitCardKey={setCollapsedUsageLimitCardKey}
      planSidebarOpen={planSidebarOpen}
      setPlanSidebarOpen={setPlanSidebarOpen}
      showComposerComputerControlEffortHint={shouldShowComputerControlEffortHint({
        enableComputerControl,
        computerControlAvailable,
        dismissed: settings.dismissedComputerControlEffortHint,
        provider: selectedProvider,
        traits: composerControls.composerTraitSelection,
      })}
      selectedProvider={selectedProvider}
      setDismissedClaudeSwitchKey={setDismissedClaudeSwitchKey}
      gitStatusPr={gitStatusQuery.data?.pr ?? null}
      pendingQuestionOpen={pendingQuestionOpen}
      setCollapsedPendingUserInputKey={setCollapsedPendingUserInputKey}
      visibleQueuedComposerTurns={visibleQueuedComposerTurns}
      threadWorkspaceCwd={threadWorkspaceCwd}
      composerReply={composerReply ?? null}
      isCoordinatorConversation={isCoordinatorConversation}
      renderHubApprovals={renderHubApprovals}
      openHubWorkerThreadId={openHubWorkerThreadId ?? null}
      renderTranscript={renderTranscript}
      renderPendingApproval={renderPendingApproval}
      approvalRuleAction={approvalRuleAction}
      threadProvider={threadProvider ?? selectedProvider}
      quotaInstanceId={quotaInstanceId ?? selectedProvider}
      resolvedThreadWorkingDirectory={resolvedThreadWorkingDirectory}
      resolvedThreadWorktreePath={resolvedThreadWorktreePath}
      branchToolbarProps={branchToolbarProps}
      showPlanFollowUpPrompt={showPlanFollowUpPrompt}
      interactionMode={interactionMode}
      handleInteractionModeChange={runtimeModes.handleInteractionModeChange}
      setIsComposerExtrasPanelOpen={setIsComposerExtrasPanelOpen}
      scheduleComposerFocus={scheduleComposerFocus}
      serverHomeDir={serverConfigQuery.data?.homeDir ?? null}
      resolvedTheme={resolvedTheme}
      composerCommandPicker={composerCommandPicker}
      canvasSelectionCard={canvasSelectionCard}
      setExpandedImage={setExpandedImage}
      standaloneSidechatContext={standaloneSidechatContext}
      standaloneSidechatItemNoun={standaloneSidechatItemNoun}
      composerPlaceholder={composerPlaceholder}
      composerPredictionGhost={composerPrediction.ghost}
      isComposerEditorDisabled={isComposerEditorDisabled}
      runtimeUsageControlsProps={runtimeUsageControlsProps}
      pickerProps={pickerProps}
      runtimeUsageContextWindow={composerSetup.activeContextWindow}
      activeCumulativeCostUsd={composerSetup.activeCumulativeCostUsd}
      phase={phase}
      canCollapsePastedTextToDraft={canCollapsePastedTextToDraft}
      derivations={derivations}
      composerSetup={composerSetup}
      composerControls={composerControls}
      secondaryActions={secondaryActions}
    />
  ) : null;

  return (
    <ChatLinkActionsContext.Provider value={chatLinkActions}>
      <BackgroundTaskStopContext.Provider
        value={backgroundTaskStopThreadId ? stopBackgroundTask : null}
      >
        <ChatViewSurface
          threadId={threadId}
          activeThread={activeThread}
          activeProject={activeProject}
          activeProjectId={activeProjectId}
          activeProjectDisplayName={activeProjectDisplayName}
          activeProjectScripts={activeProjectScripts}
          lastInvokedScriptByProjectId={projectScripts.lastInvokedScriptByProjectId}
          hideHeader={hideHeader}
          headerAtWindowEdge={headerAtWindowEdge}
          paneChrome={paneChrome}
          surfaceMode={surfaceMode}
          isEditorRail={isEditorRail}
          isInactiveSplitPane={isInactiveSplitPane}
          isContainerLandingProject={isContainerLandingProject}
          isHomeChatContainer={isHomeChatContainer}
          isCenteredEmptyLanding={isCenteredEmptyLanding}
          isEmptyChatLanding={isEmptyChatLanding}
          isLocalDraftThread={isLocalDraftThread}
          isServerThread={isServerThread}
          isSidechatExpired={isSidechatExpired}
          isGitRepo={isGitRepo}
          showGitActions={showGitActions}
          resolvedDiffOpen={resolvedDiffOpen}
          diffDisabledReason={diffDisabledReason}
          onToggleRightDock={onToggleRightDock}
          onCloseThreadPane={onCloseThreadPane}
          showOpenThreadTabs={showOpenThreadTabs}
          activeThreadDisplayTitle={derivations.activeThreadDisplayTitle}
          threadBreadcrumbs={derivations.threadBreadcrumbs}
          setRenameDialogOpen={setRenameDialogOpen}
          renameDialogOpen={renameDialogOpen}
          keybindings={keybindings}
          availableEditors={availableEditors}
          handoffActionLabel={composerSetup.handoffActionLabel}
          handoffTargets={composerSetup.handoffTargets}
          showProviderHandoffAction={
            derivations.handoffAvailability.providerHandoff && settings.showHeaderHandoff
          }
          settings={settings}
          threadWorkspaceCwd={threadWorkspaceCwd}
          threadArtifactWorkspaceRoot={threadArtifactWorkspaceRoot}
          gitCwd={gitCwd}
          threadTerminalRuntimeEnv={threadTerminalRuntimeEnv}
          canAddTerminalContextToChat={composerSetup.canAddTerminalContextToChat}
          addTerminalContextToDraft={composerSetup.addTerminalContextToDraft}
          repoDiffTotals={repoDiffTotals}
          terminalController={terminalController}
          projectScripts={projectScripts}
          onRegisterCommitAndPushTrigger={onRegisterCommitAndPushTrigger}
          desktopTopBarTrafficLightGutterClassName={desktopTopBarTrafficLightGutterClassName}
          desktopTopBarWindowControlsGutterClassName={desktopTopBarWindowControlsGutterClassName}
          shouldRenderChatPaneContent={shouldRenderChatPaneContent}
          isDragOverComposer={isDragOverComposer}
          threadFindOpen={threadFindOpen}
          threadFindFocusNonce={threadFindFocusNonce}
          setThreadFindOpen={setThreadFindOpen}
          handleThreadFindJump={handleThreadFindJump}
          threadFindHighlightStore={threadFindHighlightStore}
          handleThreadFindActiveMatchChange={handleThreadFindActiveMatchChange}
          automationState={automationState}
          shouldShowProviderHealthBanner={shouldShowProviderHealthBanner}
          visibleActiveProviderStatus={composerSetup.visibleActiveProviderStatus}
          showEmptyLandingProjectPicker={
            isCenteredEmptyLanding && isLocalDraftThread && activeProject?.kind === "project"
          }
          composerSection={composerSection}
          relocatedLeadingControls={relocatedLeadingControls}
          renderTranscript={renderTranscript}
          hasPendingThreadWork={hasPendingThreadWork}
          isRevertingCheckpoint={isRevertingCheckpoint}
          composerTranscriptInsetPx={composerTranscriptInsetPx}
          composerOverlayBottomClearancePx={composerOverlayBottomClearancePx}
          threadDetailHydration={threadDetailHydration}
          recoverableTurnId={recoverableTurnId}
          turnRecoveryDisabled={turnRecoveryDisabled}
          pendingInteractions={pendingInteractions}
          activeTurnIdForTranscript={activeTurnIdForTranscript}
          isWorking={isWorking}
          isConnecting={isConnecting}
          providerDisplayName={providerDisplayName}
          localDispatchState={localDispatchState}
          activeTurnInProgress={activeTurnInProgress}
          activeWorkStartedAt={activeWorkStartedAt}
          legendListRef={legendListRef}
          timelineControllerRef={timelineControllerRef}
          tailAnchor={tailAnchor}
          forkSource={forkSource}
          isThreadTemporary={draftThread?.isTemporary === true || hasTemporaryThreadMarker}
          timelineMessages={timelineMessages}
          isCoordinatorConversation={isCoordinatorConversation}
          enableComputerControl={enableComputerControl}
          onRespondToAsyncUserInput={onRespondToAsyncUserInput}
          editableUserMessageId={editableUserMessageId}
          hasStreamingAssistantText={hasStreamingAssistantText}
          resolvedTheme={resolvedTheme}
          timestampFormat={timestampFormat}
          transcriptScroll={transcriptScroll}
          transcriptSelectionAction={transcriptSelectionAction}
          composerOverlayHeightPx={composerOverlayHeightPx}
          composerOverlayRef={composerOverlayRef}
          composerStatusInBar={composerStatusInBar}
          composerStatusTarget={composerStatusTarget}
          mateComposerStatusRow={mateComposerStatusRow}
          pullRequestDialogState={pullRequestDialogState}
          environmentEnabled={environmentEnabled}
          branchToolbarProps={branchToolbarProps}
          projectInstructions={projectInstructions}
          planSidebarOpen={planSidebarOpen}
          setPlanSidebarOpen={setPlanSidebarOpen}
          planSidebarDismissedForTurnRef={planSidebarDismissedForTurnRef}
          selectedModel={selectedModel}
          selectedPromptEffortLabel={
            composerControls.composerTraitSelection.effortLevels.find(
              (level) => level.value === selectedPromptEffort,
            )?.label ?? selectedPromptEffort
          }
          interactionMode={interactionMode}
          activeContextWindow={composerSetup.activeContextWindow}
          activeCumulativeCostUsd={composerSetup.activeCumulativeCostUsd}
          activeRateLimitStatus={composerSetup.activeRateLimitStatus}
          selectionChatEnvMode={selectionChatEnvMode}
          selectedModelSelection={selectedModelSelection}
          selectedPromptEffort={selectedPromptEffort}
          providerOptionsForDispatch={providerOptionsForDispatch}
          runtimeMode={runtimeMode}
          handleNewThread={handleNewThread}
          expandedImage={expandedImage}
          closeExpandedImage={closeExpandedImage}
          navigateExpandedImage={navigateExpandedImage}
          derivations={derivations}
          composerSetup={composerSetup}
          composerControls={composerControls}
          auxiliaryPanels={auxiliaryPanels}
          secondaryActions={secondaryActions}
        />
      </BackgroundTaskStopContext.Provider>
    </ChatLinkActionsContext.Provider>
  );
}
