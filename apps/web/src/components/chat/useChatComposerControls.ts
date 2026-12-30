import {
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type GitBranch,
  type MessageId,
  type ModelSelection,
  type ModelSlug,
  type ProviderInstanceId,
  type ProviderInteractionMode,
  type ProviderKind,
  type ResolvedKeybindingsConfig,
  type RuntimeMode,
  type ServerProviderStatus,
  type ThreadId,
} from "@qooqi/contracts";
import { parseComputerInvocation } from "@qooqi/shared/computerInvocation";
import { resolveApiModelId } from "@qooqi/shared/model";
import { isProviderDeliveryBlockDetail } from "@qooqi/shared/providerDeliveryBlock";
import type { QueryClient } from "@tanstack/react-query";
import type { useNavigate } from "@tanstack/react-router";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from "react";
import { useCopyThreadIdToClipboard } from "~/hooks/useCopyToClipboard";
import { useStableCallback } from "~/hooks/useStableCallback";
import { closeDockTerminalPane } from "~/hooks/useTerminalSurfaceController";
import { useThreadHandoff } from "~/hooks/useThreadHandoff";
import { useTranslation } from "~/i18n";
import { formatComposerMentionToken } from "~/lib/composerMentions";
import { deriveFastModeNotice } from "~/lib/fastModeState";
import { findProviderStatus } from "~/lib/providerAvailability";
import { holdQueuedComposerTurnsForStop } from "~/lib/queuedComposerDrain";
import { newCommandId } from "~/lib/utils";
import { readNativeApi } from "~/nativeApi";
import {
  resolveAppModelSelection,
  resolveDefaultProviderInstanceId,
  type AppSettings,
  type NewChatDefault,
} from "../../appSettings";
import { collapseExpandedComposerCursor, detectComposerTrigger } from "../../composer-logic";
import {
  takeComposerActionRequest,
  useComposerActionRequestStore,
} from "../../composerActionRequestStore";
import { composerDraftHasUnsentContent } from "../../composerDraftDomain";
import { useComposerDraftStore } from "../../composerDraftStore";
import { buildGoalSlashCommandPrompt } from "../../composerSlashCommands";
import { splitComposerDropzoneFiles, useComposerDropzone } from "../../hooks/useComposerDropzone";
import type { ComposerPredictionController } from "../../hooks/useComposerPrediction";
import { useComposerSlashCommands } from "../../hooks/useComposerSlashCommands";
import { useComposerThreadMentionDrop } from "../../hooks/useComposerThreadMentionDrop";
import { appendComposerPromptText } from "../../lib/chatReferences";
import {
  buildComposerFileAttachmentsFromFiles,
  effectiveComposerAttachmentCount,
} from "../../lib/composerSend";
import { appendThreadMentionToComposer } from "../../lib/composerThreadMention";
import {
  deriveAppliedContextWindowSelection,
  deriveComposerContextWindowLabel,
  deriveContextWindowSelectionStatus,
  deriveObservedClaudeContextBudget,
  type ContextWindowSnapshot,
} from "../../lib/contextWindow";
import {
  normalizeRuntimeModeForProvider,
  providerModelSupportsAutoRuntimeMode,
} from "../../lib/runtimeMode";
import { saveMateEngineNow } from "../../mates/mateEngineSync";
import { buildModelSelection, buildNextProviderOptions } from "../../providerModelOptions";
import type { ActiveTaskListState } from "../../session-logic";
import { providerAccountsSectionId } from "../../settingsNavigation";
import type { Project, Thread } from "../../types";
import {
  buildCollapsedCursorModelOptionsReset,
  commitAfterRuntimeModePersistence,
  resolveCommittedProviderModel,
  resolveMateFollowUpMode,
  shouldOfferComposerResume,
  turnNeedsProviderHandoff,
  type TurnDispatchSettings,
} from "../ChatView.logic";
import { composerFooterPlanForTier } from "../composerFooterLayout";
import { toastManager } from "../ui/toast";
import { EMPTY_ACTIVITIES, EMPTY_MESSAGES } from "./ChatView.shared";
import type { ChatTurnSubmissionInput, LateComposerSendHandlers } from "./chatSendTypes";
import type { ComposerCommandItem } from "./ComposerCommandMenu";
import { COMPUTER_CONTROL_HINT_EFFORT } from "./composerComputerControlHint";
import type { ComposerLocalDirectoryMenuHandle } from "./ComposerLocalDirectoryMenu";
import type { ComposerModelSelectionOptions } from "./ComposerModelPicker";
import { collectForegroundRunningSubagentStripItems } from "./ComposerSubagentStrip.logic";
import { getComposerTraitSelection } from "./composerTraits";
import { resolveProviderModelLabel } from "./ProviderModelPicker";
import { resolveRuntimeModelDescriptor } from "./runtimeModelCapabilities";
import { resolveTraitsTriggerSummary } from "./TraitsPicker";
import { useChatAutomationCreation } from "./useChatAutomationCreation";
import type { useChatAutomationSetup } from "./useChatAutomationSetup";
import { useChatComposerCommands } from "./useChatComposerCommands";
import type { useChatComposerDraft } from "./useChatComposerDraft";
import { useChatComposerEditing } from "./useChatComposerEditing";
import { useChatKeyboardShortcuts } from "./useChatKeyboardShortcuts";
import type { useChatLocalDispatch } from "./useChatLocalDispatch";
import type { useChatPendingInteractions } from "./useChatPendingInteractions";
import type { useChatProviderModels } from "./useChatProviderModels";
import { useChatQueuedTurns } from "./useChatQueuedTurns";
import type { useChatRuntimeModes } from "./useChatRuntimeModes";
import type { useChatTerminalController } from "./useChatTerminalController";
import type { useChatTimelineMessages } from "./useChatTimelineMessages";
import { useChatTurnFollowUps } from "./useChatTurnFollowUps";
import { useChatTurnSubmission } from "./useChatTurnSubmission";
import { useChatWorkspaceSelection } from "./useChatWorkspaceSelection";
import type { useChatWorkLog } from "./useChatWorkLog";
import type { useComposerReferences } from "./useComposerReferences";

interface UseChatComposerControlsInput {
  threadId: ThreadId;
  paneScopeId: string;
  activeThread: Thread | undefined;
  activeThreadId: ThreadId | null;
  activeProject: Project | undefined;
  activeLatestTurn: Thread["latestTurn"];
  activeRootBranch: string | null;
  activeThreadAssociatedWorktree: ReturnType<
    typeof import("@qooqi/shared/threadWorkspace").deriveAssociatedWorktreeMetadata
  >;
  isServerThread: boolean;
  isLocalDraftThread: boolean;
  isHomeChatContainer: boolean;
  isGroupContainer: boolean;
  isContainerLandingProject: boolean;
  isMateChat: boolean;
  isFocusedPane: boolean;
  isSidechatExpired: boolean;
  isNativeSubagentMessagingUnavailable: boolean;
  isComposerApprovalState: boolean;
  isCenteredEmptyLanding: boolean;
  shouldRenderChatPaneContent: boolean;
  surfaceMode: "single" | "split";
  hasLiveTurn: boolean;
  hasPendingThreadWork: boolean;
  hasNativeUserMessages: boolean;
  isWorking: boolean;
  isConnecting: boolean;
  isRevertingCheckpoint: boolean;
  setIsRevertingCheckpoint: Dispatch<SetStateAction<boolean>>;
  phase: ReturnType<typeof import("../../session-logic").derivePhase>;
  settings: AppSettings;
  updateSettings: (patch: Partial<AppSettings>) => void;
  newChatDefault: NewChatDefault;
  navigate: ReturnType<typeof useNavigate>;
  queryClient: QueryClient;
  designCanvasAccess: string;
  syncServerShellSnapshot: ChatTurnSubmissionInput["syncServerShellSnapshot"];
  setStoreThreadError: (threadId: ThreadId, error: string | null) => void;
  setStoreThreadWorkspace: ChatTurnSubmissionInput["setStoreThreadWorkspace"];
  createWorktreeMutation: ChatTurnSubmissionInput["createWorktreeMutation"];
  resolvedThreadWorktreePath: string | null;
  resolvedThreadWorkingDirectory: string | null;
  threadWorkspaceCwd: string | null;
  gitBranchSourceCwd: string | null;
  chatWorkspaceRoot: string | null;
  currentActiveGitBranch: string | null;
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;
  turnDispatchSettings: TurnDispatchSettings;
  computerControlChangeSequence: RefObject<number>;
  activeContextWindow: ContextWindowSnapshot | null;
  providerStatuses: ServerProviderStatus[];
  refreshProviderStatuses: ChatTurnSubmissionInput["refreshProviderStatuses"];
  rememberCustomBinaryPathForDispatch: ChatTurnSubmissionInput["rememberCustomBinaryPathForDispatch"];
  keybindings: ResolvedKeybindingsConfig;
  showGitActions: boolean;
  isGitRepo: boolean;
  gitBranches: readonly GitBranch[] | undefined;
  draftState: ReturnType<typeof useChatComposerDraft>;
  setComposerDraftModelSelectionAndSticky: (threadId: ThreadId, selection: ModelSelection) => void;
  providerModels: ReturnType<typeof useChatProviderModels>;
  composerReferences: ReturnType<typeof useComposerReferences>;
  pendingInteractions: ReturnType<typeof useChatPendingInteractions>;
  localDispatchState: ReturnType<typeof useChatLocalDispatch>;
  automationState: ReturnType<typeof useChatAutomationSetup>;
  setOptimisticUserMessages: ReturnType<
    typeof useChatTimelineMessages
  >["setOptimisticUserMessages"];
  terminalController: ReturnType<typeof useChatTerminalController>;
  runtimeModes: ReturnType<typeof useChatRuntimeModes>;
  runProjectScript: ReturnType<
    typeof import("./useChatProjectScripts").useChatProjectScripts
  >["runProjectScript"];
  handleClearConversation: () => Promise<void>;
  onOpenLinkedThread: ((threadId: ThreadId) => void) | undefined;
  onToggleDevicePanel: (() => void) | undefined;
  onToggleRightDock: (() => void) | undefined;
  onToggleDockTerminal: (() => void) | undefined;
  onSplitSurface: (() => void) | undefined;
  onToggleDiff: () => void;
  onToggleBrowser: () => void;
  openRightDockPane: (threadId: ThreadId, pane: { kind: "subagents" }) => void;
  closeEnvironmentPanelAfterAction: () => void;
  setEnvironmentPanelPreferenceOpen: Dispatch<SetStateAction<boolean | null>>;
  environmentPanelPreferenceOpen: boolean | null;
  providerSwitchBlocked: boolean;
  mateEngine: { id: string; modelSelection: ModelSelection } | null | undefined;
  composerReply: { onClear: () => void; quote?: string | null } | null | undefined;
  composerFormRef: RefObject<HTMLFormElement | null>;
  commitAndPushTriggerRef: RefObject<(() => void) | null>;
  dragDepthRef: MutableRefObject<number>;
  setIsDragOverComposer: Dispatch<SetStateAction<boolean>>;
  focusComposer: () => void;
  toggleComposerFocus: () => void;
  sendInFlightRef: MutableRefObject<boolean>;
  sendPreflightInFlightRef: MutableRefObject<boolean>;
  composerSelectLockRef: MutableRefObject<boolean>;
  composerMenuOpenRef: MutableRefObject<boolean>;
  composerMenuItemsRef: MutableRefObject<ComposerCommandItem[]>;
  activeComposerMenuItemRef: MutableRefObject<ComposerCommandItem | null>;
  localDirectoryMenuRef: RefObject<ComposerLocalDirectoryMenuHandle | null>;
  planSidebarOpen: boolean;
  setPlanSidebarOpen: Dispatch<SetStateAction<boolean>>;
  planSidebarDismissedForTurnRef: MutableRefObject<string | null>;
  planSidebarOpenOnNextThreadRef: MutableRefObject<boolean>;
  setThreadFindOpen: Dispatch<SetStateAction<boolean>>;
  setThreadFindFocusNonce: Dispatch<SetStateAction<number>>;
  composerCommandPicker: null | "fork-target" | "review-target";
  setComposerCommandPicker: Dispatch<SetStateAction<null | "fork-target" | "review-target">>;
  setIsComposerExtrasPanelOpen: Dispatch<SetStateAction<boolean>>;
  composerHighlightedItemId: string | null;
  setComposerHighlightedItemId: Dispatch<SetStateAction<string | null>>;
  setIsModelPickerOpen: Dispatch<SetStateAction<boolean>>;
  setIsTraitsPickerOpen: Dispatch<SetStateAction<boolean>>;
  dismissedClaudeSwitchKey: string | null;
  setDismissedClaudeSwitchKey: Dispatch<SetStateAction<string | null>>;
  submittedClaudeSwitchKey: string | null;
  setSubmittedClaudeSwitchKey: Dispatch<SetStateAction<string | null>>;
  composerFooterTier: number;
  setComposerFooterTier: Dispatch<SetStateAction<number>>;
  composerFooterTierRef: MutableRefObject<number>;
  composerFooterDemotionWidthsRef: MutableRefObject<ReadonlyArray<number | undefined>>;
  composerFooterLayoutSyncRef: RefObject<(() => void) | null>;
  isComposerFooterCompact: boolean;
  setTailAnchor: Dispatch<SetStateAction<{ threadId: ThreadId; messageId: MessageId } | null>>;
  setSettledThreadBranchWarningDismissedThreadId: Dispatch<SetStateAction<ThreadId | null>>;
  markWorkflowRunPaused: (threadId: ThreadId, taskId: string) => void;
  markWorkflowRunDismissed: (threadId: ThreadId, taskId: string) => void;
  workflowRunState: ReturnType<typeof useChatWorkLog>["workflowRunState"];
  composerSubagentStripItems: ReturnType<typeof useChatWorkLog>["composerSubagentStripItems"];
  onBackgroundSubagentStripItem: (
    item: Parameters<
      ReturnType<
        typeof import("./useSubagentRunControls").useSubagentRunControls
      >["backgroundSubagent"]
    >[0],
  ) => Promise<void>;
  activeProposedPlan: ReturnType<typeof import("../../session-logic").findLatestProposedPlan>;
  sidebarProposedPlan: ReturnType<typeof import("../../session-logic").findSidebarProposedPlan>;
  activeTaskList: ActiveTaskListState | null;
  showPlanFollowUpPrompt: boolean;
  visibleQueuedComposerTurns: ReturnType<typeof useChatComposerDraft>["queuedComposerTurns"];
  promptHistory: string[];
  threadNotes: string;
  sidechatTargetProviders: ProviderKind[];
  selectedProviderInstanceLabel: string;
  supportsFastSlashCommand: boolean;
  fastModeEnabled: boolean;
  canCompactThread: boolean;
  canExecuteSideCommand: boolean;
  canOfferExportCommand: boolean;
  canOfferDesignCommand: boolean;
  canOfferSwarmCommand: boolean;
  supportsTextNativeReviewCommand: boolean;
  providerNativeCommands: ReturnType<
    typeof import("./useComposerDiscovery").useComposerDiscovery
  >["providerNativeCommands"];
  isLocalFolderBrowserOpen: boolean;
  localFolderBrowseRootPath: string | null;
  composerMenuItems: ComposerCommandItem[];
  setThreadError: (targetThreadId: ThreadId | null, error: string | null) => void;
  enqueueComposerImages: (files: readonly File[]) => void;
  isPreparingComposerImages: boolean;
  waitForPendingComposerImages: () => Promise<boolean>;
  isVoiceRecording: boolean;
  isVoiceTranscribing: boolean;
  startComposerVoiceRecording: () => Promise<void>;
  submitComposerVoiceRecording: () => Promise<boolean>;
  composerAutoSendRequest: number;
  setComposerAutoSendRequest: Dispatch<SetStateAction<number>>;
  finishComposerVoiceRecordingFromEnter: () => void;
  addPastedTextToDraft: (text: string) => void;
  cycleEffort: () => boolean;
  handleModelPickerOpenChange: (open: boolean) => void;
  handleTraitsPickerOpenChange: (open: boolean) => void;
  dismissEffortPreview: () => void;
  scheduleComposerFocus: () => void;
  armTranscriptAutoFollow: (targetThreadId: ThreadId, animated?: boolean) => void;
  tailAnchorScrollInFlightRef: MutableRefObject<boolean>;
  composerPredictionController: ComposerPredictionController;
  onHandoffToWorktree: () => void;
  onHandoffToLocal: () => void;
  confirmWorktreeHandoff: () => void | Promise<void>;
  setOpenAgentActivityId: Dispatch<SetStateAction<string | null>>;
  handleComputerControlModeChange: (
    mode: Parameters<
      ReturnType<typeof useChatComposerDraft>["setComposerDraftComputerControlMode"]
    >[1],
  ) => void;
  t: ReturnType<typeof useTranslation>["t"];
}

export function useChatComposerControls({
  threadId,
  paneScopeId,
  activeThread,
  activeThreadId,
  activeProject,
  activeLatestTurn,
  activeRootBranch,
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
  currentActiveGitBranch,
  runtimeMode,
  interactionMode,
  turnDispatchSettings,
  computerControlChangeSequence,
  activeContextWindow,
  providerStatuses,
  refreshProviderStatuses,
  rememberCustomBinaryPathForDispatch,
  keybindings,
  showGitActions,
  isGitRepo,
  gitBranches,
  draftState,
  setComposerDraftModelSelectionAndSticky,
  providerModels,
  composerReferences,
  pendingInteractions,
  localDispatchState,
  automationState,
  setOptimisticUserMessages,
  terminalController,
  runtimeModes,
  runProjectScript,
  handleClearConversation,
  onOpenLinkedThread,
  onToggleDevicePanel,
  onToggleRightDock,
  onToggleDockTerminal,
  onSplitSurface,
  onToggleDiff,
  onToggleBrowser,
  openRightDockPane,
  closeEnvironmentPanelAfterAction,
  setEnvironmentPanelPreferenceOpen,
  environmentPanelPreferenceOpen,
  providerSwitchBlocked,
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
  workflowRunState,
  composerSubagentStripItems,
  onBackgroundSubagentStripItem,
  activeProposedPlan,
  sidebarProposedPlan,
  activeTaskList,
  showPlanFollowUpPrompt,
  visibleQueuedComposerTurns,
  promptHistory,
  threadNotes,
  sidechatTargetProviders,
  selectedProviderInstanceLabel,
  supportsFastSlashCommand,
  fastModeEnabled,
  canCompactThread,
  canExecuteSideCommand,
  canOfferExportCommand,
  canOfferDesignCommand,
  canOfferSwarmCommand,
  supportsTextNativeReviewCommand,
  providerNativeCommands,
  isLocalFolderBrowserOpen,
  localFolderBrowseRootPath,
  composerMenuItems,
  setThreadError,
  enqueueComposerImages,
  isPreparingComposerImages,
  waitForPendingComposerImages,
  isVoiceRecording,
  isVoiceTranscribing,
  startComposerVoiceRecording,
  submitComposerVoiceRecording,
  composerAutoSendRequest,
  setComposerAutoSendRequest,
  finishComposerVoiceRecordingFromEnter,
  addPastedTextToDraft,
  cycleEffort,
  handleModelPickerOpenChange,
  handleTraitsPickerOpenChange,
  dismissEffortPreview,
  scheduleComposerFocus,
  armTranscriptAutoFollow,
  tailAnchorScrollInFlightRef,
  composerPredictionController,
  onHandoffToWorktree,
  onHandoffToLocal,
  confirmWorktreeHandoff,
  setOpenAgentActivityId,
  handleComputerControlModeChange,
  t,
}: UseChatComposerControlsInput) {
  const {
    selectedProvider,
    selectedProviderInstanceId,
    providerModelDiscoveryCwd,
    providerOptionsForDispatch,
    selectedModel,
    selectedRuntimeModel,
    selectedModelSelection,
    selectedPromptEffort,
    selectedModelForPickerWithCustomFallback,
    lockedProvider,
    boundProvider,
    modelOptionsByProvider,
    modelOptionsByProviderInstance,
    customModelsByProvider,
    runtimeModelsByProvider,
    runtimeModelsByProviderInstance,
    dynamicAgents,
    composerModelOptions,
  } = providerModels;
  const currentProviderModelOptions = composerModelOptions?.[selectedProvider];
  const { continueThreadHandoff } = useThreadHandoff();
  const {
    composerDraft,
    prompt,
    composerTerminalContexts,
    composerSendState,
    setComposerDraftPrompt,
    setComposerDraftPromptHistorySavedDraft,
    restoreComposerDraftPromptHistorySavedDraft,
    setComposerDraftModelSelection,
    setComposerDraftProviderModelOptions,
    setComposerDraftRuntimeMode,
    setComposerDraftInteractionMode,
    setComposerDraftComputerControlMode,
    setComposerDraftComputerControl,
    insertQueuedComposerTurn,
    removeQueuedComposerTurnFromDraft,
    removeComposerDraftFile,
    addComposerDraftBrowserAnnotations,
    setComposerDraftTerminalContexts,
    clearComposerDraftContent,
    setDraftThreadContext,
    promptRef,
    composerCursor,
    setComposerCursor,
    setComposerTrigger,
    composerEditorRef,
    promptHistoryNavigationRef,
    applyingPromptHistoryNavigationRef,
    expectedPromptHistoryPromptRef,
    promptHistoryAppliedPromptRef,
    restoredQueuedSourceProposedPlanRef,
    setRestoredQueuedSourceProposedPlan,
    setPrompt,
    discardPromptHistoryNavigationForComposerMutation,
    addComposerImagesToDraft,
    addComposerFilesToDraft,
    addComposerAssistantSelectionToDraft,
    addComposerTerminalContextsToDraft,
    addComposerPastedTextsToDraft,
    addComposerFileCommentToDraft,
    removeComposerImageFromDraft,
    addComposerPullRequestContextsToDraft,
  } = draftState;
  const { updateSelectedComposerSkills, updateSelectedComposerMentions } = composerReferences;
  const {
    pendingApprovals,
    pendingUserInputs,
    pendingUserInputAnswersByRequestIdRef,
    setPendingUserInputAnswersByRequestId,
    activePendingUserInput,
    activePendingUserInputKey,
    activePendingProgress,
    activePendingQuestion,
    activePendingApproval,
    onChangeActivePendingUserInputCustomAnswer,
    onAdvanceActivePendingUserInput,
  } = pendingInteractions;
  const {
    localDispatch,
    isSendBusy,
    isAwaitingTurnStart,
    beginLocalDispatch,
    resetLocalDispatch,
    armLocalDispatchAckFallback,
  } = localDispatchState;
  const {
    automationDraftForm,
    automationDraftWarnings,
    acknowledgedAutomationWarnings,
    setIsAutomationDraftSubmitting,
    automationDraftSubmittingRef,
    resetAutomationDraftState,
  } = automationState;
  const {
    terminalState,
    terminalWorkspaceOpen,
    terminalWorkspaceTerminalTabActive,
    terminalWorkspaceChatTabActive,
    setTerminalOpen,
    setTerminalWorkspaceTab,
    toggleTerminalVisibility,
    createTerminalFromShortcut,
    openNewFullWidthTerminal,
    closeTerminal,
    closeActiveWorkspaceView,
  } = terminalController;
  const {
    persistRuntimeModeChange,
    handleInteractionModeChange,
    resetInteractionMode,
    persistThreadSettingsForNextTurn,
  } = runtimeModes;

  const activeTaskListTurnId = activeTaskList?.turnId ?? null;
  const sidebarProposedPlanTurnId = sidebarProposedPlan?.turnId ?? null;
  // The dismissal ref is written here, not inside a state updater: React may replay updaters.
  const togglePlanSidebar = useCallback(() => {
    if (planSidebarOpen) {
      planSidebarDismissedForTurnRef.current =
        activeTaskListTurnId ?? sidebarProposedPlanTurnId ?? "__dismissed__";
    } else {
      planSidebarDismissedForTurnRef.current = null;
    }
    setPlanSidebarOpen(!planSidebarOpen);
  }, [
    planSidebarOpen,
    setPlanSidebarOpen,
    planSidebarDismissedForTurnRef,
    activeTaskListTurnId,
    sidebarProposedPlanTurnId,
  ]);

  const onInterrupt = useCallback(async () => {
    const api = readNativeApi();
    if (!api || !activeThread) return;
    const releaseQueueHold = holdQueuedComposerTurnsForStop(activeThread.id);
    await api.orchestration
      .dispatchCommand({
        type: "thread.turn.interrupt",
        requestedBy: "user",
        ...(activeThread.usageLimitRecovery && phase !== "running"
          ? { usageLimitRecoveryId: activeThread.usageLimitRecovery.id }
          : {}),
        commandId: newCommandId(),
        threadId: activeThread.id,
        createdAt: new Date().toISOString(),
      })
      .catch((error: unknown) => {
        releaseQueueHold();
        throw error;
      });
  }, [activeThread, phase]);

  const onInterruptFromStopControl = useCallback(() => {
    void onInterrupt().catch((error: unknown) => {
      toastManager.add({
        type: "error",
        title: t("chat:couldNotStopTheCurrentResponse"),
        description:
          error instanceof Error
            ? error.message
            : t("chat:theInterruptRequestFailedTryAgainInAMoment"),
      });
    });
  }, [onInterrupt, t]);

  const onStopWorkflowRun = useCallback(async () => {
    const api = readNativeApi();
    if (!api || !activeThread || !workflowRunState) return;
    await api.orchestration.dispatchCommand({
      type: "thread.task.stop",
      commandId: newCommandId(),
      threadId: activeThread.id,
      taskId: workflowRunState.workflowTaskId,
      createdAt: new Date().toISOString(),
    });
  }, [activeThread, workflowRunState]);

  const onBackgroundAllForegroundSubagentStripItems = useCallback(async () => {
    const foreground = collectForegroundRunningSubagentStripItems(composerSubagentStripItems);
    await Promise.all(foreground.map((item) => onBackgroundSubagentStripItem(item)));
  }, [composerSubagentStripItems, onBackgroundSubagentStripItem]);
  const onPauseWorkflowRun = useCallback(async () => {
    if (!workflowRunState || !activeThreadId) return;
    const { workflowTaskId } = workflowRunState;
    markWorkflowRunPaused(activeThreadId, workflowTaskId);
    await onStopWorkflowRun();
  }, [activeThreadId, markWorkflowRunPaused, onStopWorkflowRun, workflowRunState]);

  const onDismissWorkflowRun = useCallback(() => {
    if (!workflowRunState || !activeThreadId) return;
    const { workflowTaskId } = workflowRunState;
    markWorkflowRunDismissed(activeThreadId, workflowTaskId);
  }, [activeThreadId, markWorkflowRunDismissed, workflowRunState]);

  const showExpandedCursorModelVariants = false;
  const onProviderModelSelect = useCallback(
    async (
      provider: ProviderKind,
      model: ModelSlug,
      selectionOptions?: ComposerModelSelectionOptions,
    ) => {
      if (!activeThread) return;
      if (lockedProvider !== null && provider !== lockedProvider) {
        scheduleComposerFocus();
        return;
      }
      const resolvedInstanceId =
        selectionOptions?.instanceId ?? resolveDefaultProviderInstanceId(settings, provider);
      const lockedInstanceId =
        lockedProvider !== null
          ? (activeThread.session?.providerInstanceId ??
            activeThread.modelSelection.instanceId ??
            selectedProviderInstanceId)
          : undefined;
      if (lockedInstanceId && resolvedInstanceId !== lockedInstanceId) {
        scheduleComposerFocus();
        return;
      }
      const resolvedModel = resolveCommittedProviderModel({
        selectedModel: model,
        availableOptions:
          modelOptionsByProviderInstance[resolvedInstanceId] ?? modelOptionsByProvider[provider],
        fallback: () => resolveAppModelSelection(provider, customModelsByProvider, model),
      });
      const runtimeModel = resolveRuntimeModelDescriptor({
        provider,
        model: resolvedModel,
        runtimeModels:
          runtimeModelsByProviderInstance[resolvedInstanceId] ?? runtimeModelsByProvider[provider],
      });
      const nextModelSelection = buildModelSelection(
        provider,
        resolvedModel,
        selectionOptions?.modelOptions,
        provider === "claudeAgent" ? runtimeModel?.supportsAutoMode : undefined,
        { instanceId: resolvedInstanceId },
      );
      const providerStatus = findProviderStatus(providerStatuses, provider, resolvedInstanceId);
      const nextRuntimeMode =
        runtimeMode === "auto" &&
        !providerModelSupportsAutoRuntimeMode(provider, runtimeModel, providerStatus)
          ? "approval-required"
          : normalizeRuntimeModeForProvider(runtimeMode, provider);
      const didCommitSelection = await commitAfterRuntimeModePersistence({
        currentRuntimeMode: runtimeMode,
        nextRuntimeMode,
        persistRuntimeMode: persistRuntimeModeChange,
        commit: () => {
          setComposerDraftModelSelectionAndSticky(activeThread.id, nextModelSelection);
          if (provider === "cursor" && !selectionOptions?.modelOptions) {
            setComposerDraftProviderModelOptions(
              activeThread.id,
              provider,
              undefined,
              buildCollapsedCursorModelOptionsReset({
                provider,
                instanceId: resolvedInstanceId,
                model: resolvedModel,
                showExpandedCursorModelVariants,
              }) ?? {
                persistSticky: true,
                model: resolvedModel,
                instanceId: resolvedInstanceId,
              },
            );
          }
        },
      });
      if (!didCommitSelection) {
        scheduleComposerFocus();
        return;
      }
      scheduleComposerFocus();
    },
    [
      activeThread,
      customModelsByProvider,
      lockedProvider,
      modelOptionsByProvider,
      modelOptionsByProviderInstance,
      persistRuntimeModeChange,
      providerStatuses,
      runtimeMode,
      runtimeModelsByProvider,
      runtimeModelsByProviderInstance,
      scheduleComposerFocus,
      selectedProviderInstanceId,
      settings,
      setComposerDraftModelSelectionAndSticky,
      setComposerDraftProviderModelOptions,
      showExpandedCursorModelVariants,
    ],
  );

  const onProviderInstanceSelect = useCallback(
    (instanceId: ProviderInstanceId) => {
      void onProviderModelSelect(selectedProvider, selectedModelForPickerWithCustomFallback, {
        instanceId,
      });
    },
    [onProviderModelSelect, selectedModelForPickerWithCustomFallback, selectedProvider],
  );
  const openProviderAccountSettings = useCallback(() => {
    void navigate({
      to: "/settings",
      search: {
        section: "accounts",
        target: providerAccountsSectionId(selectedProvider),
      },
    });
  }, [navigate, selectedProvider]);

  const copyThreadIdToClipboard = useCopyThreadIdToClipboard();

  const handleCycleEffort = useCallback(() => {
    if (!cycleEffort()) return false;
    setIsModelPickerOpen(false);
    setIsTraitsPickerOpen(false);
    return true;
  }, [cycleEffort, setIsModelPickerOpen, setIsTraitsPickerOpen]);

  const closeActiveThreadTabRef = useRef<(() => boolean) | null>(null);
  const onCloseActiveThreadTab = useStableCallback(() => {
    return closeActiveThreadTabRef.current?.() ?? false;
  });
  const confirmTerminalTabClose = settings.confirmTerminalTabClose;
  const onCloseDockTerminalPane = useStableCallback((paneId: string) => {
    if (!activeThreadId) return;
    void closeDockTerminalPane({
      hostThreadId: activeThreadId,
      paneId,
      confirmationEnabled: confirmTerminalTabClose,
    });
  });

  useChatKeyboardShortcuts({
    onToggleDevicePanel,
    onToggleRightDock,
    onToggleDockTerminal,
    onSplitSurface,
    surfaceMode,
    isFocusedPane,
    activeThreadId,
    hasLiveTurn,
    composerFormRef,
    onInterruptFromStopControl,
    composerSubagentStripItems,
    onBackgroundAllForegroundSubagentStripItems,
    isVoiceRecording,
    isVoiceTranscribing,
    onVoiceRecordingEnter: finishComposerVoiceRecordingFromEnter,
    isComposerApprovalState,
    terminalState,
    terminalWorkspaceOpen,
    terminalWorkspaceTerminalTabActive,
    terminalWorkspaceChatTabActive,
    keybindings,
    toggleComposerFocus,
    shouldRenderChatPaneContent,
    setThreadFindOpen,
    setThreadFindFocusNonce,
    handleModelPickerOpenChange,
    scheduleComposerFocus,
    modelOptionsByProvider,
    modelOptionsByProviderInstance,
    selectedProvider,
    selectedProviderInstanceId,
    selectedModel,
    onProviderModelSelect,
    handleTraitsPickerOpenChange,
    cycleEffort: handleCycleEffort,
    toggleTerminalVisibility,
    setTerminalOpen,
    closeTerminal,
    createTerminalFromShortcut,
    openNewFullWidthTerminal,
    closeActiveWorkspaceView,
    setTerminalWorkspaceTab,
    onCloseActiveThreadTab,
    onCloseDockTerminalPane,
    onToggleDiff,
    commitAndPushTriggerRef,
    showGitActions,
    isGitRepo,
    onToggleBrowser,
    copyThreadIdToClipboard,
    activeProject,
    runProjectScript,
    activeThread,
  });

  const toggleComposerVoiceRecording = useCallback(() => {
    if (isVoiceTranscribing) {
      return;
    }
    if (isVoiceRecording) {
      void submitComposerVoiceRecording();
      return;
    }
    void startComposerVoiceRecording();
  }, [
    isVoiceRecording,
    isVoiceTranscribing,
    startComposerVoiceRecording,
    submitComposerVoiceRecording,
  ]);

  const addComposerImages = useCallback(
    (files: readonly File[]) => {
      if (!activeThreadId || files.length === 0 || isSidechatExpired) return;

      if (pendingUserInputs.length > 0) {
        toastManager.add({
          type: "error",
          title: t("chat:attachImagesAfterAnsweringPlanQuestions"),
        });
        return;
      }

      enqueueComposerImages(files);
    },
    [activeThreadId, enqueueComposerImages, isSidechatExpired, pendingUserInputs.length, t],
  );

  const removeComposerImage = (imageId: string) => {
    removeComposerImageFromDraft(imageId);
  };

  const addComposerFiles = useCallback(
    (files: readonly File[]) => {
      if (!activeThreadId || files.length === 0 || isSidechatExpired) return;

      if (pendingUserInputs.length > 0) {
        toastManager.add({
          type: "error",
          title: t("chat:attachFilesAfterAnsweringPlanQuestions"),
        });
        return;
      }

      const { files: nextFiles, error } = buildComposerFileAttachmentsFromFiles({
        files,
        existingAttachmentCount: effectiveComposerAttachmentCount(
          useComposerDraftStore.getState().draftsByThreadId[activeThreadId],
        ),
      });

      const insertedCount = nextFiles.length > 0 ? addComposerFilesToDraft(nextFiles) : 0;
      setThreadError(
        activeThreadId,
        insertedCount < nextFiles.length
          ? `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} references per message.`
          : error,
      );
    },
    [
      activeThreadId,
      addComposerFilesToDraft,
      isSidechatExpired,
      pendingUserInputs.length,
      setThreadError,
      t,
    ],
  );

  const addComposerAttachments = useCallback(
    (files: readonly File[]) => {
      const { imageFiles, genericFiles } = splitComposerDropzoneFiles(files);
      if (imageFiles.length > 0) {
        addComposerImages(imageFiles);
      }
      if (genericFiles.length > 0) {
        addComposerFiles(genericFiles);
      }
    },
    [addComposerFiles, addComposerImages],
  );

  const removeComposerFile = (fileId: string) => {
    discardPromptHistoryNavigationForComposerMutation();
    removeComposerDraftFile(threadId, fileId);
  };

  const {
    onComposerPaste,
    onComposerDragEnter,
    onComposerDragOver,
    onComposerDragLeave,
    onComposerDrop,
  } = useComposerDropzone({
    disabled: isSidechatExpired,
    addImages: addComposerImages,
    fileSupport: {
      genericFiles: "accept",
      addFiles: addComposerFiles,
    },
    appendReferenceText: (referenceText) => appendComposerPromptText(threadId, referenceText),
    appendPathMentions: (paths) => {
      for (const absolutePath of paths) {
        appendComposerPromptText(threadId, formatComposerMentionToken(absolutePath));
      }
    },
    dragDepthRef,
    focusComposer,
    setIsDragOverComposer,
  });

  const { isThreadDragOverComposer, threadMentionDropzoneProps } = useComposerThreadMentionDrop({
    disabled: isSidechatExpired,
    currentThreadId: threadId,
    onDropThread: (droppedThreadId) => {
      if (!appendThreadMentionToComposer(threadId, droppedThreadId)) {
        toastManager.add({
          type: "error",
          title: t("chat:couldNotReferenceThisChat"),
          description: t("chat:thisChatIsUnavailableOrCannotBeMentionedHere"),
        });
        return;
      }
      discardPromptHistoryNavigationForComposerMutation();
    },
  });

  const clearComposerInput = useCallback(
    (targetThreadId: ThreadId) => {
      promptHistoryNavigationRef.current = null;
      applyingPromptHistoryNavigationRef.current = false;
      expectedPromptHistoryPromptRef.current = null;
      promptRef.current = "";
      setRestoredQueuedSourceProposedPlan(targetThreadId, null);
      clearComposerDraftContent(targetThreadId);
      updateSelectedComposerSkills([]);
      updateSelectedComposerMentions([]);
      setComposerHighlightedItemId(null);
      setComposerCursor(0);
      setComposerTrigger(null);
    },
    [
      promptRef,
      setComposerCursor,
      setComposerTrigger,
      promptHistoryNavigationRef,
      applyingPromptHistoryNavigationRef,
      expectedPromptHistoryPromptRef,
      setComposerHighlightedItemId,
      clearComposerDraftContent,
      setRestoredQueuedSourceProposedPlan,
      updateSelectedComposerMentions,
      updateSelectedComposerSkills,
    ],
  );

  const automationCreation = useChatAutomationCreation({
    threadId,
    activeProject,
    automationDraftSubmittingRef,
    isServerThread,
    activeThread,
    providerOptionsForDispatch,
    setIsAutomationDraftSubmitting,
    queryClient,
    clearComposerInput,
    resetAutomationDraftState,
    activeThreadAssociatedWorktree,
    threadNotes,
    selectedModelSelection,
    runtimeMode,
    interactionMode,
    automationDraftForm,
    automationDraftWarnings,
    acknowledgedAutomationWarnings,
  });
  const { submitAutomationDraft } = automationCreation;

  const lateComposerSendHandlersRef = useRef<LateComposerSendHandlers | null>(null);
  const {
    setQueuedSteerGate,
    removeQueuedComposerTurn,
    onSteerQueuedComposerTurn,
    onEditQueuedComposerTurn,
    queuePause,
    steerInFlight,
    onResumeQueuedComposerTurns,
    onEditPausedQueuedComposerTurn,
  } = useChatQueuedTurns({
    threadId,
    queuedComposerTurns: draftState.queuedComposerTurns,
    activeThread,
    promptRef,
    clearComposerDraftContent,
    setComposerDraftPrompt,
    setDraftThreadContext,
    addComposerImagesToDraft,
    addComposerFilesToDraft,
    addComposerAssistantSelectionToDraft,
    addComposerDraftBrowserAnnotations,
    addComposerFileCommentToDraft,
    addComposerTerminalContextsToDraft,
    addComposerPastedTextsToDraft,
    addComposerPullRequestContextsToDraft,
    updateSelectedComposerSkills,
    updateSelectedComposerMentions,
    setRestoredQueuedSourceProposedPlan,
    setComposerDraftModelSelection,
    setComposerDraftRuntimeMode,
    setComposerDraftInteractionMode,
    setComposerDraftComputerControlMode,
    setComposerDraftComputerControl,
    setComposerCursor,
    setComposerTrigger,
    scheduleComposerFocus,
    removeQueuedComposerTurnFromDraft,
    lateComposerSendHandlersRef,
    insertQueuedComposerTurn,
    phase,
    localDispatch,
    isLocalDraftThread,
    activeLatestTurn,
    isConnecting,
    activePendingApproval,
    activePendingProgress,
    pendingUserInputs,
    hasPendingCacheReview: activeThread?.claudeCacheReview != null,
    sendInFlightRef,
    sendPreflightInFlightRef,
  });

  const canSendWithProviderHandoff = useStableCallback(
    (modelSelection?: ModelSelection): boolean => {
      const target = modelSelection ?? selectedModelSelection;
      if (
        !activeThread ||
        !providerSwitchBlocked ||
        !turnNeedsProviderHandoff({ thread: activeThread, modelSelection: target })
      ) {
        return true;
      }
      const targetName =
        target.provider === activeThread.modelSelection.provider
          ? (providerModels.providerInstances.find(
              (instance) => instance.instanceId === target.instanceId,
            )?.label ?? target.provider)
          : (PROVIDER_DISPLAY_NAMES[target.provider] ?? target.provider);
      toastManager.add({
        type: "error",
        title: `Cannot switch to ${targetName} yet`,
        description:
          "Wait for the current turn to finish and answer any pending request, then send again.",
      });
      return false;
    },
  );
  const prepareProviderHandoffForSend = useStableCallback(
    async (threadForSend: Thread, selectionForSend: ModelSelection): Promise<void> => {
      if (mateEngine) {
        await saveMateEngineNow(threadForSend.id, selectionForSend);
        return;
      }
      await continueThreadHandoff(
        threadForSend,
        selectionForSend.provider,
        selectionForSend.instanceId,
        selectionForSend,
      );
    },
  );

  const mateFollowUpMode = isMateChat
    ? resolveMateFollowUpMode(
        activeThread?.session?.provider ?? activeThread?.modelSelection.provider ?? "",
      )
    : null;
  const composerReplyQuoteRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    composerReplyQuoteRef.current = composerReply?.quote ?? null;
  }, [composerReply]);
  const { onSend: submitComposerTurn } = useChatTurnSubmission({
    threadId,
    composerReplyQuoteRef,
    hasLiveTurn,
    ...(mateFollowUpMode ? { mateFollowUpMode } : {}),
    canSendWithProviderHandoff,
    prepareProviderHandoffForSend,
    lateComposerSendHandlersRef,
    activeThread,
    isConnecting,
    sendPreflightInFlightRef,
    sendInFlightRef,
    turnDispatchSettings,
    computerControlChangeSequence,
    showPlanFollowUpPrompt,
    activeProposedPlan,
    canQueueFollowUp:
      (hasLiveTurn && activeThread?.session?.activeTurnId != null) ||
      (isAwaitingTurnStart && !isSendBusy),
    clearComposerInput,
    scheduleComposerFocus,
    activeProject,
    threadWorkspaceCwd,
    refreshProviderStatuses,
    isServerThread,
    hasNativeUserMessages,
    chatWorkspaceRoot,
    isHomeChatContainer,
    isGroupContainer,
    resolvedThreadWorktreePath,
    resolvedThreadWorkingDirectory,
    currentActiveGitBranch,
    isContainerLandingProject,
    syncServerShellSnapshot,
    gitBranchSourceCwd,
    setStoreThreadError,
    queryClient,
    isCenteredEmptyLanding,
    setEnvironmentPanelPreferenceOpen,
    environmentPanelPreferenceOpen,
    setTailAnchor,
    setThreadError,
    setComposerHighlightedItemId,
    setStoreThreadWorkspace,
    createWorktreeMutation,
    isLocalDraftThread,
    threadNotes,
    setSettledThreadBranchWarningDismissedThreadId,
    setQueuedSteerGate,
    planSidebarDismissedForTurnRef,
    setPlanSidebarOpen,
    settings,
    isVoiceTranscribing,
    waitForPendingComposerImages,
    armTranscriptAutoFollow,
    tailAnchorScrollInFlightRef,
    providerStatuses,
    rememberCustomBinaryPathForDispatch,
    setOptimisticUserMessages,
    runProjectScript,
    persistThreadSettingsForNextTurn,
    draftState,
    providerModels,
    composerReferences,
    pendingInteractions,
    localDispatchState,
    automationState,
    automationCreation,
  });

  const {
    onSubmitPlanFollowUp,
    onResumeTurn,
    onEditUserMessage,
    onResumeWorkflowRun,
    onImplementPlanInNewThread,
  } = useChatTurnFollowUps({
    threadId,
    activeThread,
    isServerThread,
    isConnecting,
    sendInFlightRef,
    setThreadError,
    setTailAnchor,
    anchorSentMessagesToTop: settings.anchorSentMessagesToTop,
    turnDispatchSettings,
    computerControlChangeSequence,
    setComposerDraftComputerControlMode,
    activeProposedPlan,
    setQueuedSteerGate,
    planSidebarDismissedForTurnRef,
    setPlanSidebarOpen,
    isRevertingCheckpoint,
    setIsRevertingCheckpoint,
    isSendBusy,
    beginLocalDispatch,
    armLocalDispatchAckFallback,
    resetLocalDispatch,
    selectedProvider,
    selectedModel,
    selectedPromptEffort,
    setOptimisticUserMessages,
    armTranscriptAutoFollow,
    tailAnchorScrollInFlightRef,
    persistThreadSettingsForNextTurn,
    canSendWithProviderHandoff,
    prepareProviderHandoffForSend,
    setComposerDraftInteractionMode,
    rememberCustomBinaryPathForDispatch,
    workflowRunState,
    lateComposerSendHandlersRef,
    activeThreadId,
    markWorkflowRunDismissed,
    activeProject,
    activeThreadAssociatedWorktree,
    syncServerShellSnapshot,
    planSidebarOpenOnNextThreadRef,
    navigate,
  });

  const setPromptFromTraits = useCallback(
    (nextPrompt: string) => {
      const currentPrompt = promptRef.current;
      if (nextPrompt === currentPrompt) {
        scheduleComposerFocus();
        return;
      }
      promptRef.current = nextPrompt;
      setPrompt(nextPrompt);
      const nextCursor = collapseExpandedComposerCursor(nextPrompt, nextPrompt.length);
      setComposerCursor(nextCursor);
      setComposerTrigger(detectComposerTrigger(nextPrompt, nextPrompt.length));
      scheduleComposerFocus();
    },
    [promptRef, setComposerCursor, setComposerTrigger, scheduleComposerFocus, setPrompt],
  );
  const selectedProviderModelOptions = composerModelOptions?.[selectedProvider];
  const composerTraitSelection = getComposerTraitSelection(
    selectedProvider,
    selectedModel,
    prompt,
    selectedProviderModelOptions,
    selectedRuntimeModel,
    t,
  );
  const runtimeUsageContextWindow = activeContextWindow;
  const switchesClaudeAccount =
    selectedProvider === "claudeAgent" &&
    activeThread?.modelSelection.provider === "claudeAgent" &&
    (selectedModelSelection.instanceId ?? selectedProvider) !==
      (activeThread.modelSelection.instanceId ?? selectedProvider);
  const claudeSwitchKey =
    (activeThread?.messages.length ?? 0) > 0 &&
    boundProvider === "claudeAgent" &&
    activeThread?.modelSelection.provider === "claudeAgent" &&
    (selectedProvider !== "claudeAgent" ||
      switchesClaudeAccount ||
      resolveApiModelId(selectedModelSelection) !== resolveApiModelId(activeThread.modelSelection))
      ? JSON.stringify([
          threadId,
          resolveApiModelId(activeThread.modelSelection),
          selectedProvider,
          selectedModelSelection.instanceId,
          resolveApiModelId(selectedModelSelection),
        ])
      : null;
  if (
    claudeSwitchKey === null &&
    (dismissedClaudeSwitchKey !== null || submittedClaudeSwitchKey !== null)
  ) {
    setDismissedClaudeSwitchKey(null);
    setSubmittedClaudeSwitchKey(null);
  }
  const showComposerResume =
    !showPlanFollowUpPrompt &&
    !composerSendState.hasSendableContent &&
    shouldOfferComposerResume({
      isServerThread,
      messages: activeThread?.messages ?? EMPTY_MESSAGES,
      latestTurn: activeLatestTurn,
      hasLiveWork: isWorking,
      hasPendingRequests: pendingApprovals.length > 0 || pendingUserInputs.length > 0,
      hasUsageLimitRecovery: activeThread?.usageLimitRecovery != null,
      hasQueuedTurns: visibleQueuedComposerTurns.length > 0,
      hasCacheReview: activeThread?.claudeCacheReview != null,
      deliveryBlocked: isProviderDeliveryBlockDetail(activeThread?.error),
    });
  const onResumeFromComposer = useCallback(() => {
    void onResumeTurn();
  }, [onResumeTurn]);
  const [submittingMateThread, setSubmittingMateThread] = useState<ThreadId | null>(null);
  const canStartMateSubmission = useStableCallback(
    () => isMateChat && !hasPendingThreadWork && !sendPreflightInFlightRef.current,
  );
  const onSend = useCallback(
    async (...args: Parameters<typeof submitComposerTurn>) => {
      if (isNativeSubagentMessagingUnavailable) {
        args[0]?.preventDefault();
        return false;
      }
      if (showComposerResume && args[2] === undefined) {
        args[0]?.preventDefault();
        return onResumeTurn();
      }
      const switchKeyForSend = claudeSwitchKey;
      const startMate = args[2] === undefined && canStartMateSubmission();
      if (startMate) setSubmittingMateThread(threadId);
      const submission = submitComposerTurn(...args);
      const accepted = await (startMate
        ? submission.finally(() => {
            setSubmittingMateThread((current) => (current === threadId ? null : current));
          })
        : submission);
      if (accepted && switchKeyForSend !== null && args[2] === undefined) {
        setSubmittedClaudeSwitchKey(switchKeyForSend);
      }
      if (accepted && args[2] === undefined) composerReply?.onClear();
      return accepted;
    },
    [
      canStartMateSubmission,
      claudeSwitchKey,
      composerReply,
      isNativeSubagentMessagingUnavailable,
      onResumeTurn,
      setSubmittedClaudeSwitchKey,
      showComposerResume,
      submitComposerTurn,
      threadId,
    ],
  );
  const showClaudeModelSwitchNote =
    claudeSwitchKey !== null &&
    claudeSwitchKey !== dismissedClaudeSwitchKey &&
    claudeSwitchKey !== submittedClaudeSwitchKey &&
    !isSendBusy &&
    !isConnecting &&
    !isRevertingCheckpoint &&
    !isAwaitingTurnStart &&
    !activePendingApproval &&
    pendingUserInputs.length === 0 &&
    activeThread?.claudeCacheReview == null;
  const threadActivities = activeThread?.activities ?? EMPTY_ACTIVITIES;
  const appliedContextWindowSelection = useMemo(
    () => deriveAppliedContextWindowSelection(threadActivities),
    [threadActivities],
  );
  const contextWindowSelectionStatus = useMemo(
    () =>
      deriveContextWindowSelectionStatus({
        activeSnapshot: runtimeUsageContextWindow,
        ...(selectedProvider === "claudeAgent"
          ? { appliedValue: appliedContextWindowSelection }
          : {}),
        selectedValue:
          selectedProvider === "claudeAgent" ? composerTraitSelection.contextWindow : null,
      }),
    [
      runtimeUsageContextWindow,
      composerTraitSelection.contextWindow,
      selectedProvider,
      appliedContextWindowSelection,
    ],
  );
  const observedClaudeContextBudget = useMemo(
    () => deriveObservedClaudeContextBudget(threadActivities),
    [threadActivities],
  );
  const composerContextWindowLabel = deriveComposerContextWindowLabel({
    provider: selectedProvider,
    model: selectedModel,
    snapshot: runtimeUsageContextWindow,
    status: contextWindowSelectionStatus,
    observedBudget: observedClaudeContextBudget,
  });
  // Claude reports the speed it actually serves; the selection is only a request.
  const composerFastModeNotice = useMemo(
    () => (selectedProvider === "claudeAgent" ? deriveFastModeNotice(threadActivities, t) : null),
    [selectedProvider, threadActivities, t],
  );
  const composerFooterControlsPlan = useMemo(
    () => composerFooterPlanForTier(composerFooterTier, Boolean(runtimeUsageContextWindow)),
    [composerFooterTier, runtimeUsageContextWindow],
  );
  const composerFooterModelLabel = resolveProviderModelLabel({
    provider: selectedProvider,
    lockedProvider,
    model: selectedModelForPickerWithCustomFallback,
    modelOptionsByProvider,
    modelOptionsByProviderInstance,
    selectedProviderInstanceId,
  });
  const composerFooterTraitsSummary = resolveTraitsTriggerSummary(
    {
      provider: selectedProvider,
      model: selectedModelForPickerWithCustomFallback,
      prompt,
      modelOptions: selectedProviderModelOptions,
      ...(selectedRuntimeModel ? { runtimeModel: selectedRuntimeModel } : {}),
      runtimeAgents: dynamicAgents,
    },
    t,
  );
  const composerFooterPlanInputsKey = [
    selectedProviderInstanceLabel,
    composerFooterModelLabel,
    composerFooterTraitsSummary.summaryText,
    composerContextWindowLabel,
    Boolean(runtimeUsageContextWindow),
  ].join(":");
  useLayoutEffect(() => {
    composerFooterDemotionWidthsRef.current = [];
    composerFooterTierRef.current = 0;
    setComposerFooterTier(0);
    composerFooterLayoutSyncRef.current?.();
  }, [
    setComposerFooterTier,
    composerFooterTierRef,
    composerFooterDemotionWidthsRef,
    composerFooterLayoutSyncRef,
    composerFooterPlanInputsKey,
  ]);
  useLayoutEffect(() => {
    composerFooterLayoutSyncRef.current?.();
  }, [composerFooterLayoutSyncRef, composerFooterTier]);
  const composerModelEffortPickerWidthClassName = isComposerFooterCompact ? "w-40" : "w-44 sm:w-52";
  const handleComposerModelEffortPickerOpenChange = useCallback(
    (open: boolean) => {
      if (open) {
        handleModelPickerOpenChange(true);
      } else {
        dismissEffortPreview();
        setIsModelPickerOpen(false);
        setIsTraitsPickerOpen(false);
      }
    },
    [
      dismissEffortPreview,
      setIsModelPickerOpen,
      setIsTraitsPickerOpen,
      handleModelPickerOpenChange,
    ],
  );
  // Handlers read live thread and draft state and are recreated per token or keystroke; one identity stops children re-rendering.
  const handleProviderModelChange = useStableCallback(onProviderModelSelect);

  const toggleFastMode = useCallback(() => {
    if (!composerTraitSelection.caps.supportsFastMode) {
      scheduleComposerFocus();
      return;
    }
    setComposerDraftProviderModelOptions(
      threadId,
      selectedProvider,
      buildNextProviderOptions(selectedProvider, selectedProviderModelOptions, {
        fastMode: !composerTraitSelection.fastModeEnabled,
      }),
      { instanceId: selectedProviderInstanceId, persistSticky: true },
    );
    scheduleComposerFocus();
  }, [
    composerTraitSelection.caps.supportsFastMode,
    composerTraitSelection.fastModeEnabled,
    scheduleComposerFocus,
    selectedProvider,
    selectedProviderInstanceId,
    selectedProviderModelOptions,
    setComposerDraftProviderModelOptions,
    threadId,
  ]);

  const {
    onEnvModeChange,
    handleResetWorkspaceToHome,
    handleSelectWorkspaceRoot,
    handleSelectProjectForEmptyDraft,
    handleCreateProjectFromPickerPath,
  } = useChatWorkspaceSelection({
    threadId,
    activeThread,
    activeProject,
    activeRootBranch,
    gitBranches,
    isServerThread,
    isLocalDraftThread,
    isHomeChatContainer,
    isGroupContainer,
    hasNativeUserMessages,
    composerEditorRef,
    scheduleComposerFocus,
    newChatDefault,
  });

  const {
    applyPromptReplacement,
    resolveActiveComposerTrigger,
    applyComposerTriggerReplacement,
    handleSelectLocalDirectoryMention,
    handleNavigateLocalFolder,
    setComposerPromptValue,
    clearComposerSlashDraft,
  } = useChatComposerEditing({
    threadId,
    promptRef,
    activePendingProgress,
    activePendingUserInputKey,
    pendingUserInputAnswersByRequestIdRef,
    setPendingUserInputAnswersByRequestId,
    setPrompt,
    setComposerCursor,
    setComposerTrigger,
    composerEditorRef,
    composerCursor,
    composerTerminalContexts,
    setComposerHighlightedItemId,
    setRestoredQueuedSourceProposedPlan,
    clearComposerDraftContent,
    scheduleComposerFocus,
  });

  const onSendVisualChoice = useCallback(
    (message: string) => {
      const draft = (
        composerEditorRef.current?.readSnapshot()?.value ?? promptRef.current
      ).trimEnd();
      const stagedDraft = useComposerDraftStore.getState().draftsByThreadId[threadId];
      const hasStagedContext =
        isPreparingComposerImages ||
        (stagedDraft !== undefined &&
          (composerDraftHasUnsentContent({ ...stagedDraft, prompt: "" }) ||
            stagedDraft.skills.length > 0 ||
            stagedDraft.mentions.length > 0));
      if (draft.length > 0 || hasStagedContext) {
        setComposerPromptValue(draft.length > 0 ? `${draft}\n\n${message}` : message);
        return;
      }
      setComposerPromptValue(message);
      setComposerAutoSendRequest((current) => current + 1);
    },
    [
      composerEditorRef,
      promptRef,
      setComposerAutoSendRequest,
      setComposerPromptValue,
      threadId,
      isPreparingComposerImages,
    ],
  );

  const handleEnableComputerControlFromDenial = useCallback(() => {
    const currentPrompt = composerEditorRef.current?.readSnapshot()?.value ?? promptRef.current;
    if (!parseComputerInvocation(currentPrompt)) {
      setComposerPromptValue(`/computer-use ${currentPrompt}`);
    }
    handleComputerControlModeChange("request");
  }, [composerEditorRef, promptRef, setComposerPromptValue, handleComputerControlModeChange]);

  const slashEditorActions = useMemo(
    () => ({
      resolveActiveComposerTrigger,
      applyPromptReplacement,
      clearComposerSlashDraft,
      setComposerPromptValue,
      scheduleComposerFocus,
      setComposerHighlightedItemId,
    }),
    [
      setComposerHighlightedItemId,
      applyPromptReplacement,
      clearComposerSlashDraft,
      resolveActiveComposerTrigger,
      scheduleComposerFocus,
      setComposerPromptValue,
    ],
  );

  const activeThreadSession = activeThread?.session;
  const {
    handleForkFromMessage,
    handleForkTargetSelection,
    handleReviewTargetSelection,
    isSlashStatusDialogOpen,
    setIsSlashStatusDialogOpen,
    handleStandaloneSlashCommand,
    handleSlashCommandSelection,
    clearThreadGoal,
    setThreadGoalPaused,
  } = useComposerSlashCommands({
    activeProject,
    activeThread,
    activeRootBranch,
    isServerThread,
    isLocalDraftThread,
    supportsFastSlashCommand,
    canOfferCompactCommand:
      canCompactThread &&
      isServerThread &&
      activeThreadSession !== null &&
      activeThreadSession?.status !== "closed",
    canExecuteSideCommand,
    sidechatTargetProviders,
    canOfferExportCommand,
    canOfferDesignCommand,
    canOfferSwarmCommand,
    designCanvasLocked: designCanvasAccess === "locked",
    openDesignLibrary: () => void navigate({ to: "/canvas", search: { type: "designs" } }),
    supportsTextNativeReviewCommand,
    fastModeEnabled,
    providerNativeCommands,
    providerCommandDiscoveryCwd: providerModelDiscoveryCwd,
    selectedProvider,
    currentProviderModelOptions,
    selectedModelSelection,
    runtimeMode,
    interactionMode,
    threadId,
    syncServerShellSnapshot,
    navigateToThread: (nextThreadId, options) =>
      onOpenLinkedThread
        ? Promise.resolve(onOpenLinkedThread(nextThreadId))
        : navigate({
            to: "/$threadId",
            params: { threadId: nextThreadId },
            ...(options?.splitViewId
              ? { search: () => ({ splitViewId: options.splitViewId }) }
              : {}),
          }),
    handleClearConversation,
    handleInteractionModeChange,
    openForkTargetPicker: () => {
      setComposerCommandPicker("fork-target");
      setComposerHighlightedItemId("fork-target:worktree");
    },
    openReviewTargetPicker: () => {
      setComposerCommandPicker("review-target");
      setComposerHighlightedItemId("review-target:changes");
    },
    setComposerDraftProviderModelOptions,
    editorActions: slashEditorActions,
  });

  const insertGoalSlashCommandInComposer = useCallback(() => {
    const currentPrompt = promptRef.current;
    if (/^\s*\/goal\b/i.test(currentPrompt)) {
      scheduleComposerFocus();
      return;
    }
    setComposerPromptValue(buildGoalSlashCommandPrompt(currentPrompt));
  }, [promptRef, scheduleComposerFocus, setComposerPromptValue]);

  const editThreadGoalInComposer = useCallback(() => {
    const currentGoal = activeThread?.goal?.trim();
    if (!activeThread || !currentGoal) {
      return;
    }
    const nextPrompt = buildGoalSlashCommandPrompt(currentGoal);
    promptRef.current = nextPrompt;
    clearComposerDraftContent(activeThread.id);
    setComposerDraftPrompt(activeThread.id, nextPrompt);
    setComposerCursor(collapseExpandedComposerCursor(nextPrompt, nextPrompt.length));
    setComposerTrigger(detectComposerTrigger(nextPrompt, nextPrompt.length));
    scheduleComposerFocus();
  }, [
    promptRef,
    setComposerCursor,
    setComposerTrigger,
    activeThread,
    clearComposerDraftContent,
    scheduleComposerFocus,
    setComposerDraftPrompt,
  ]);

  // Refreshed in a layout effect: the queued dispatcher can run from the same commit's follow-up work and must not see old handlers.
  useLayoutEffect(() => {
    lateComposerSendHandlersRef.current = {
      send: onSend,
      submitPlanFollowUp: onSubmitPlanFollowUp,
      advanceActivePendingUserInput: onAdvanceActivePendingUserInput,
      handleStandaloneSlashCommand,
    };
  });

  useEffect(() => {
    if (composerAutoSendRequest === 0) return;
    void lateComposerSendHandlersRef.current?.send();
  }, [composerAutoSendRequest]);

  // A surface outside the chat (Qooqi Infinity's dock) sends through this composer or stops
  // its turn: the same send (after any draft here) and Stop as the composer's own buttons.
  const composerActionRequest = useComposerActionRequestStore(
    (store) => store.requestsByThreadId[threadId],
  );
  useEffect(() => {
    if (!composerActionRequest) return;
    if (!takeComposerActionRequest(composerActionRequest, paneScopeId)) return;
    const action = composerActionRequest.action;
    if (action.kind === "interrupt") {
      onInterruptFromStopControl();
      return;
    }
    const draft = (composerEditorRef.current?.readSnapshot()?.value ?? promptRef.current).trimEnd();
    setComposerPromptValue(draft.length > 0 ? `${draft}\n\n${action.text}` : action.text);
    setComposerAutoSendRequest((current) => current + 1);
  }, [
    composerActionRequest,
    composerEditorRef,
    onInterruptFromStopControl,
    paneScopeId,
    promptRef,
    setComposerAutoSendRequest,
    setComposerPromptValue,
  ]);

  const {
    onSelectComposerItem,
    onComposerMenuItemHighlighted,
    onPromptChange,
    onComposerCommandKey,
  } = useChatComposerCommands({
    threadId,
    composerSelectLockRef,
    setComposerCommandPicker,
    setComposerHighlightedItemId,
    handleForkTargetSelection,
    handleReviewTargetSelection,
    resolveActiveComposerTrigger,
    applyComposerTriggerReplacement,
    handleNavigateLocalFolder,
    localFolderBrowseRootPath,
    handleSlashCommandSelection,
    selectedProvider,
    scheduleComposerFocus,
    updateSelectedComposerSkills,
    updateSelectedComposerMentions,
    onProviderModelSelect,
    composerMenuItems,
    composerHighlightedItemId,
    activePendingQuestion,
    activePendingUserInput,
    promptHistoryNavigationRef,
    restoreComposerDraftPromptHistorySavedDraft,
    promptRef,
    setPrompt,
    expectedPromptHistoryPromptRef,
    onChangeActivePendingUserInputCustomAnswer,
    setComposerDraftPromptHistorySavedDraft,
    applyingPromptHistoryNavigationRef,
    promptHistory,
    promptHistoryAppliedPromptRef,
    restoredQueuedSourceProposedPlanRef,
    setRestoredQueuedSourceProposedPlan,
    composerCommandPicker,
    composerTerminalContexts,
    setComposerDraftTerminalContexts,
    setComposerCursor,
    setComposerTrigger,
    clearComposerSlashDraft,
    composerMenuOpenRef,
    onSend,
    settings,
    hasLiveTurn,
    isAwaitingTurnStart,
    isLocalFolderBrowserOpen,
    localDirectoryMenuRef,
    composerMenuItemsRef,
    activeComposerMenuItemRef,
    activePendingProgress,
    isComposerApprovalState,
    pendingUserInputs,
    composerDraft,
    composerEditorRef,
    composerPrediction: composerPredictionController,
  });

  const composerEffortOptionId = composerTraitSelection.primarySelectDescriptor?.id ?? "effort";
  const applyComputerControlEffortHint = useCallback(() => {
    setComposerDraftProviderModelOptions(
      threadId,
      selectedProvider,
      buildNextProviderOptions(selectedProvider, selectedProviderModelOptions, {
        [composerEffortOptionId]: COMPUTER_CONTROL_HINT_EFFORT,
      }),
      { model: selectedModelForPickerWithCustomFallback, persistSticky: true },
    );
    updateSettings({ dismissedComputerControlEffortHint: true });
    scheduleComposerFocus();
  }, [
    composerEffortOptionId,
    scheduleComposerFocus,
    selectedModelForPickerWithCustomFallback,
    selectedProvider,
    selectedProviderModelOptions,
    setComposerDraftProviderModelOptions,
    threadId,
    updateSettings,
  ]);
  const dismissComputerControlEffortHint = useCallback(() => {
    updateSettings({ dismissedComputerControlEffortHint: true });
    scheduleComposerFocus();
  }, [scheduleComposerFocus, updateSettings]);

  const toggleComposerExtras = useStableCallback(() => {
    setIsComposerExtrasPanelOpen((open) => !open);
    scheduleComposerFocus();
  });
  const handlePromptChange = useStableCallback(onPromptChange);
  const handleComposerCommandKey = useStableCallback(onComposerCommandKey);
  const handleComposerPaste = useStableCallback(onComposerPaste);
  const handleCollapsePastedText = useStableCallback(addPastedTextToDraft);
  const handleEnvModeChange = useStableCallback(onEnvModeChange);
  const handleHandoffToWorktree = useStableCallback(onHandoffToWorktree);
  const handleHandoffToLocal = useStableCallback(onHandoffToLocal);
  const handleConfirmWorktreeHandoff = useStableCallback(confirmWorktreeHandoff);
  const handleResetInteractionMode = useStableCallback(resetInteractionMode);
  const closeAgentActivityDetail = useStableCallback(() => setOpenAgentActivityId(null));
  const onShowRunningAgents = useStableCallback(() => {
    if (!activeThreadId) return;
    openRightDockPane(activeThreadId, { kind: "subagents" });
    closeEnvironmentPanelAfterAction();
  });

  return {
    togglePlanSidebar,
    onInterruptFromStopControl,
    onStopWorkflowRun,
    onPauseWorkflowRun,
    onDismissWorkflowRun,
    onProviderInstanceSelect,
    openProviderAccountSettings,
    closeActiveThreadTabRef,
    toggleComposerVoiceRecording,
    addComposerImages,
    removeComposerImage,
    addComposerAttachments,
    removeComposerFile,
    onComposerDragEnter,
    onComposerDragOver,
    onComposerDragLeave,
    onComposerDrop,
    isThreadDragOverComposer,
    threadMentionDropzoneProps,
    submitAutomationDraft,
    removeQueuedComposerTurn,
    onSteerQueuedComposerTurn,
    onEditQueuedComposerTurn,
    queuePause,
    steerInFlight,
    onResumeQueuedComposerTurns,
    onEditPausedQueuedComposerTurn,
    onResumeTurn,
    onEditUserMessage,
    onResumeWorkflowRun,
    onImplementPlanInNewThread,
    setPromptFromTraits,
    composerTraitSelection,
    switchesClaudeAccount,
    claudeSwitchKey,
    showComposerResume,
    onResumeFromComposer,
    submittingMateThread,
    onSend,
    showClaudeModelSwitchNote,
    contextWindowSelectionStatus,
    composerContextWindowLabel,
    composerFastModeNotice,
    composerFooterControlsPlan,
    composerModelEffortPickerWidthClassName,
    handleComposerModelEffortPickerOpenChange,
    handleProviderModelChange,
    toggleFastMode,
    handleResetWorkspaceToHome,
    handleSelectWorkspaceRoot,
    handleSelectProjectForEmptyDraft,
    handleCreateProjectFromPickerPath,
    handleSelectLocalDirectoryMention,
    handleNavigateLocalFolder,
    onSendVisualChoice,
    handleEnableComputerControlFromDenial,
    handleForkFromMessage,
    isSlashStatusDialogOpen,
    setIsSlashStatusDialogOpen,
    clearThreadGoal,
    setThreadGoalPaused,
    insertGoalSlashCommandInComposer,
    editThreadGoalInComposer,
    onSelectComposerItem,
    onComposerMenuItemHighlighted,
    applyComputerControlEffortHint,
    dismissComputerControlEffortHint,
    toggleComposerExtras,
    handlePromptChange,
    handleComposerCommandKey,
    handleComposerPaste,
    handleCollapsePastedText,
    handleEnvModeChange,
    handleHandoffToWorktree,
    handleHandoffToLocal,
    handleConfirmWorktreeHandoff,
    handleResetInteractionMode,
    closeAgentActivityDetail,
    onShowRunningAgents,
  };
}
