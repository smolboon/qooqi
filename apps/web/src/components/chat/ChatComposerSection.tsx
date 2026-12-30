import type {
  ModelSlug,
  PendingClaudeCacheReview,
  ProviderInstanceId,
  ProviderInteractionMode,
  ProviderKind,
  ResolvedKeybindingsConfig,
  ServerProviderStatus,
  ThreadId,
} from "@qooqi/contracts";
import { isProviderDeliveryBlockDetail } from "@qooqi/shared/providerDeliveryBlock";
import {
  type ComponentProps,
  type FormEventHandler,
  type ReactNode,
  type RefObject,
  useMemo,
} from "react";
import { useTranslation } from "~/i18n";
import {
  CheckboxCheckedIcon,
  CheckboxUncheckedIcon,
  CircleQuestionIcon,
  FolderIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  TemporaryThreadIcon,
  WorktreeIcon,
} from "~/lib/icons";
import { dispatchThreadSnoozedUntil, resolveSnoozeDeadline } from "~/lib/threadSnooze";
import { cn } from "~/lib/utils";
import type { AppSettings } from "../../appSettings";
import { formatShortcutLabel, shortcutLabelForCommand } from "../../keybindings";
import { collapseExpandedComposerCursor } from "../../composer-logic";
import type { DraftThreadEnvMode, useComposerDraftStore } from "../../composerDraftStore";
import { useTemporaryThreadStore } from "../../temporaryThreadStore";
import { proposedPlanTitle } from "../../proposedPlan";
import type {
  ActiveTaskListState,
  LatestProposedPlanState,
  derivePhase,
} from "../../session-logic";
import { pendingRequestInstanceKey } from "@qooqi/shared/threadSummary";
import type { Project, Thread } from "../../types";
import BranchToolbar, { RuntimeUsageControls } from "../BranchToolbar";
import {
  shouldShowResolveApprovalPlaceholder,
  type SettledThreadBranchMismatch,
} from "../ChatView.logic";
import { ComposerPromptEditor } from "../ComposerPromptEditor";
import type { composerFooterPlanForTier } from "../composerFooterLayout";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { CanvasSelectionCard, type CanvasSelectionCardData } from "../canvas/CanvasSelectionChip";
import { ChatComposerFooter } from "./ChatComposerFooter";
import {
  COMPOSER_EXTRAS_PANEL_ID,
  EMPTY_LANDING_COMPACT_LABEL_CLASS_NAME,
} from "./ChatView.shared";
import { ComposerActiveTaskListCard } from "./ComposerActiveTaskListCard";
import { ComposerBlockedHandoffNotice } from "./ComposerBlockedHandoffNotice";
import { ComposerBranchMismatchBanner } from "./ComposerBranchMismatchBanner";
import { ComposerCapsule, ComposerCapsuleRow } from "./ComposerCapsule";
import {
  ComposerClaudeCacheReviewPanel,
  isClaudeCacheReviewPanelVisible,
  type ClaudeCacheReviewDecision,
} from "./ComposerClaudeCacheReviewPanel";
import { ComposerColumnFrame } from "./ComposerColumnFrame";
import { ComposerCommandMenu, type ComposerCommandItem } from "./ComposerCommandMenu";
import { ComposerComputerControlEffortHint } from "./ComposerComputerControlEffortHint";
import { ComposerDelegatedThreadsCapsule } from "./ComposerDelegatedThreadsCapsule";
import { ComposerExpiredUserInputNotice } from "./ComposerExpiredUserInputNotice";
import { ComposerExtrasPanel } from "./ComposerExtrasPanel";
import { ComposerExtrasTrigger } from "./ComposerExtrasTrigger";
import { ComposerGoalHeader } from "./ComposerGoalHeader";
import { ComposerInputBanners } from "./ComposerInputBanners";
import { ComposerLiveChangesHeader } from "./ComposerLiveChangesHeader";
import {
  ComposerLocalDirectoryMenu,
  type ComposerLocalDirectoryMenuHandle,
} from "./ComposerLocalDirectoryMenu";
import { ComposerModelPicker, type ComposerModelSelectionOptions } from "./ComposerModelPicker";
import { ComposerPendingApprovalPanel } from "./ComposerPendingApprovalPanel";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import {
  COMPOSER_COLUMN_FRAME_CLASS_NAME,
  COMPOSER_COMMAND_MENU_FLOATING_WRAPPER_CLASS_NAME,
  COMPOSER_EDITOR_PADDING_CLASS_NAME,
  COMPOSER_INPUT_SHELL_CLASS_NAME,
  COMPOSER_INPUT_SURFACE_CLASS_NAME,
  COMPOSER_PLACEHOLDER_TEXT_CLASS_NAME,
  COMPOSER_SINGLE_ROW_EDITOR_CLASS_NAME,
  COMPOSER_SINGLE_ROW_SURFACE_CLASS_NAME,
  COMPOSER_TOOLBAR_CAPSULE_HOVER_CLASS_NAME,
  COMPOSER_TOOLBAR_CHIP_TRIGGER_CLASS_NAME,
  COMPOSER_TOOLBAR_TRIGGER_TEXT_CLASS_NAME,
} from "./composerPickerStyles";
import { ComposerPullRequestAutoFixHint } from "./ComposerPullRequestAutoFixHint";
import { ComposerQueuedHeader } from "./ComposerQueuedHeader";
import { ComposerReferenceAttachments } from "./ComposerReferenceAttachments";
import { ComposerReplyNote, type ComposerReply } from "./ComposerReplyNote";
import { ComposerRunningAgentsCapsule } from "./ComposerRunningAgentsCapsule";
import { COMPOSER_STACKED_PANEL_ICON_CLASS_NAME } from "./composerStackedPanelStyles";
import { ComposerTipRow } from "./ComposerTipRow";
import { ComposerTransportNotice } from "./ComposerTransportNotice";
import { ComposerUsageLimitCapsules, ComposerUsageLimitCard } from "./ComposerUsageLimitCapsules";
import { ContextWindowMeter } from "./ContextWindowMeter";
import { ExpiredSidechatNotice } from "./ExpiredSidechatNotice";
import { ProjectPicker } from "./ProjectPicker";
import { ProviderInstancePicker } from "./ProviderInstancePicker";
import { HubPendingApprovals, type HubPendingApprovalsProps } from "./group/HubPendingApprovals";
import { WorkflowRunCapsule } from "./WorkflowRunCard";
import type { ChatPendingApprovalSlotInput } from "./chatTranscriptSlot";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import type { useChatAutomationSetup } from "./useChatAutomationSetup";
import type { useChatComposerDraft } from "./useChatComposerDraft";
import type { useChatPendingInteractions } from "./useChatPendingInteractions";
import type { useChatProviderModels } from "./useChatProviderModels";
import type { useChatWorkLog } from "./useChatWorkLog";
import type { useMateRuleAction } from "../mates/thread/useMateRuleOffer";
import type { BlockedProviderHandoff } from "../../lib/threadHandoff";
import type { ContextWindowSelectionStatus, ContextWindowSnapshot } from "../../lib/contextWindow";
import type { RateLimitStatus } from "~/lib/rateLimitStatus";
import { NewChatComputerPicker } from "../hosts/ComputerPicker";

function ComposerControlSkeleton(props: { widthClassName: string }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "flex h-8 shrink-0 items-center rounded-md border border-[color:var(--color-border-light)] px-2",
        props.widthClassName,
      )}
    >
      <Skeleton className="h-3.5 w-full rounded-full" />
    </div>
  );
}

function ComposerModelLoadingControl(props: { widthClassName: string }) {
  const { t } = useTranslation();

  return (
    <div
      aria-label={t("chat:providerModelPicker_loadingModels")}
      className={cn(
        "flex h-8 shrink-0 items-center gap-2 rounded-md border border-[color:var(--color-border-light)] px-2 text-muted-foreground",
        props.widthClassName,
      )}
    >
      <RefreshCwIcon aria-hidden="true" className="size-3.5 animate-spin" />
      <span className="truncate text-ui-xs">{t("chat:providerModelPicker_loadingModels")}</span>
    </div>
  );
}

export interface ComposerPickerControlsProps {
  showProviderInstancePicker: boolean;
  providerModels: ReturnType<typeof useChatProviderModels>;
  isComposerFooterCompact: boolean;
  composerModelEffortPickerWidthClassName: string;
  composerFooterControlsPlan: ReturnType<typeof composerFooterPlanForTier>;
  composerContextWindowLabel: string | null;
  composerStatusInBar: boolean;
  composerFastModeNotice: ReturnType<typeof import("~/lib/fastModeState").deriveFastModeNotice>;
  providerStatuses: ServerProviderStatus[];
  threadId: ThreadId;
  selectedProviderModelOptions: Thread["modelSelection"]["options"] | undefined;
  prompt: string;
  settings: AppSettings;
  isComposerModelEffortPickerOpen: boolean;
  keybindings: ResolvedKeybindingsConfig;
  onProviderInstanceChange: (instanceId: ProviderInstanceId) => void;
  onManageAccounts: () => void;
  onPromptChange: (nextPrompt: string) => void;
  onProviderModelChange: (
    provider: ProviderKind,
    model: ModelSlug,
    selectionOptions?: ComposerModelSelectionOptions,
  ) => Promise<void>;
  onSelectionCommitted: () => void;
  onOpenChange: (open: boolean) => void;
}

function ComposerPickerControls(props: ComposerPickerControlsProps) {
  const {
    lockedProvider,
    selectedProvider,
    providerInstances,
    selectedProviderInstanceId,
    modelOptionsByProvider,
    modelOptionsByProviderInstance,
    loadingModelProviders,
    refreshModels,
    discoveryErrorsByProvider,
    runtimeModelsByProvider,
    runtimeModelsByProviderInstance,
    dynamicAgents,
    selectedProviderRuntimeModelDiscoveryPending,
    selectedRuntimeModel,
    selectedModelForPickerWithCustomFallback,
    showComposerModelBootstrapSkeleton,
  } = props.providerModels;
  const modelPickerShortcutLabel = useMemo(
    () =>
      shortcutLabelForCommand(props.keybindings, "modelPicker.toggle") ??
      formatShortcutLabel({
        key: "m",
        metaKey: false,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
        modKey: true,
      }),
    [props.keybindings],
  );
  const composerModelAndTraitsControls = showComposerModelBootstrapSkeleton ? (
    selectedProviderRuntimeModelDiscoveryPending ? (
      <ComposerModelLoadingControl widthClassName={props.composerModelEffortPickerWidthClassName} />
    ) : (
      <ComposerControlSkeleton widthClassName={props.composerModelEffortPickerWidthClassName} />
    )
  ) : (
    <ComposerModelPicker
      collapseAccountName={!props.composerFooterControlsPlan.showAccountName}
      hideContextWindowLabel={!props.composerFooterControlsPlan.showContextWindowLabel}
      contextWindowLabel={props.composerContextWindowLabel}
      showEffortBars={
        props.settings.composerEffortBars &&
        props.composerFooterControlsPlan.showEffortBars &&
        !props.composerStatusInBar
      }
      showEffortLabel={props.settings.composerEffortLabel}
      fastModeNotice={props.composerFastModeNotice}
      effortControl={props.settings.composerEffortSlider ? "slider" : "menu"}
      provider={selectedProvider}
      model={selectedModelForPickerWithCustomFallback}
      lockedProvider={lockedProvider}
      providers={props.providerStatuses}
      modelOptionsByProvider={modelOptionsByProvider}
      modelOptionsByProviderInstance={modelOptionsByProviderInstance}
      loadingModelProviders={loadingModelProviders}
      onRefreshModels={refreshModels}
      discoveryErrorsByProvider={discoveryErrorsByProvider}
      hiddenProviders={props.settings.hiddenProviders}
      providerOrder={props.settings.providerOrder}
      providerInstances={providerInstances}
      selectedProviderInstanceId={selectedProviderInstanceId}
      threadId={props.threadId}
      runtimeModel={selectedRuntimeModel}
      runtimeModelsByProvider={runtimeModelsByProvider}
      runtimeModelsByProviderInstance={runtimeModelsByProviderInstance}
      runtimeAgents={dynamicAgents}
      modelOptions={props.selectedProviderModelOptions}
      prompt={props.prompt}
      onPromptChange={props.onPromptChange}
      onProviderModelChange={props.onProviderModelChange}
      onSelectionCommitted={props.onSelectionCommitted}
      open={props.isComposerModelEffortPickerOpen}
      onOpenChange={props.onOpenChange}
      shortcutLabel={modelPickerShortcutLabel}
    />
  );

  return (
    <>
      {props.showProviderInstancePicker ? (
        showComposerModelBootstrapSkeleton ? (
          <ComposerControlSkeleton
            widthClassName={props.isComposerFooterCompact ? "w-10" : "w-32"}
          />
        ) : (
          <ProviderInstancePicker
            provider={selectedProvider}
            providerInstances={providerInstances}
            providers={props.providerStatuses}
            selectedProviderInstanceId={selectedProviderInstanceId}
            selectionLocked={lockedProvider !== null}
            compact={props.isComposerFooterCompact}
            hideLabel={!props.composerFooterControlsPlan.showAccountName}
            onProviderInstanceChange={props.onProviderInstanceChange}
            onManageAccounts={props.onManageAccounts}
          />
        )
      ) : null}
      {composerModelAndTraitsControls}
    </>
  );
}

export function ChatComposerRelocatedLeadingControls(props: {
  isComposerExtrasPanelOpen: boolean;
  toggleComposerExtras: () => void;
  isVoiceRecording: boolean;
  isVoiceTranscribing: boolean;
  runtimeUsageControlsProps: Omit<
    ComponentProps<typeof RuntimeUsageControls>,
    "className" | "hideLabel"
  >;
}) {
  return (
    <div className={COMPOSER_COLUMN_FRAME_CLASS_NAME}>
      <div className="flex w-full items-center gap-1">
        <div className="flex shrink-0 items-center gap-1 pl-1">
          <ComposerExtrasTrigger
            open={props.isComposerExtrasPanelOpen}
            panelId={COMPOSER_EXTRAS_PANEL_ID}
            onToggle={props.toggleComposerExtras}
          />
          {!props.isVoiceRecording && !props.isVoiceTranscribing ? (
            <RuntimeUsageControls
              {...props.runtimeUsageControlsProps}
              className="shrink-0"
              hideLabel
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function MateComposerStatusRow({
  composerStatusRowRef,
  pickerProps,
  runtimeUsageControlsProps,
}: {
  composerStatusRowRef: RefObject<HTMLDivElement | null>;
  pickerProps: ComposerPickerControlsProps;
  runtimeUsageControlsProps: Omit<
    ComponentProps<typeof RuntimeUsageControls>,
    "className" | "hideLabel"
  >;
}) {
  return (
    <div
      ref={composerStatusRowRef}
      data-chat-composer-status-row=""
      className="flex min-w-0 items-center gap-1 overflow-hidden"
    >
      <div className="flex shrink-0 items-center gap-2">
        <ComposerPickerControls {...pickerProps} />
      </div>
      <RuntimeUsageControls {...runtimeUsageControlsProps} className="shrink-0" />
    </div>
  );
}

export interface ChatComposerSectionProps {
  threadId: ThreadId;
  paneScopeId: string;
  activeThread: Thread;
  serverThread: Thread | undefined;
  activeProject: Project | undefined;
  activeProjectDisplayName: string | undefined;
  draftThread:
    | ReturnType<typeof useComposerDraftStore.getState>["draftThreadsByThreadId"][ThreadId]
    | null;
  draftState: ReturnType<typeof useChatComposerDraft>;
  pendingInteractions: ReturnType<typeof useChatPendingInteractions>;
  automationState: ReturnType<typeof useChatAutomationSetup>;
  hasTemporaryThreadMarker: boolean;
  isServerThread: boolean;
  isLocalDraftThread: boolean;
  isHomeChatContainer: boolean;
  isGroupContainer: boolean;
  isCenteredEmptyLanding: boolean;
  isEmptyChatLanding: boolean;
  isComposerFooterCompact: boolean;
  isComposerApprovalState: boolean;
  isSidechatExpired: boolean;
  isNativeSubagentMessagingUnavailable: boolean;
  isMateChat: boolean;
  isWorking: boolean;
  isSendBusy: boolean;
  isConnecting: boolean;
  isPreparingWorktree: boolean;
  isGitRepo: boolean;
  hasLiveTurn: boolean;
  environmentEnabled: boolean;
  composerStatusInBar: boolean;
  composerSingleRow: boolean;
  isComposerExtrasPanelOpen: boolean;
  showComposerLiveChangesHeader: boolean;
  composerFrameClassName: string | undefined;
  composerSurfaceClassName: string | undefined;
  composerFormRef: RefObject<HTMLFormElement | null>;
  composerStatusRowRef: RefObject<HTMLDivElement | null>;
  localDirectoryMenuRef: RefObject<ComposerLocalDirectoryMenuHandle | null>;
  usageLimitInputs: {
    rateLimitStatus: RateLimitStatus | null;
    recovery: ComponentProps<typeof ComposerUsageLimitCapsules>["recovery"];
  };
  visibleActiveRateLimitStatus: RateLimitStatus | null;
  usageLimitCardOpen: boolean;
  activeUsageLimitCardKey: string | null;
  setCollapsedUsageLimitCardKey: (key: string | null) => void;
  planSidebarOpen: boolean;
  setPlanSidebarOpen: (open: boolean) => void;
  selectedProvider: ProviderKind;
  setDismissedClaudeSwitchKey: (key: string | null) => void;
  gitStatusPr: ComponentProps<typeof ComposerPullRequestAutoFixHint>["pullRequest"];
  pendingQuestionOpen: boolean;
  setCollapsedPendingUserInputKey: (key: string | null) => void;
  threadWorkspaceCwd: string | null;
  composerReply: ComposerReply | null;
  isCoordinatorConversation: boolean;
  renderHubApprovals: ((input: HubPendingApprovalsProps) => ReactNode) | undefined;
  openHubWorkerThreadId: ThreadId | null;
  renderTranscript: unknown;
  renderPendingApproval: ((input: ChatPendingApprovalSlotInput) => ReactNode) | undefined;
  approvalRuleAction: ReturnType<typeof useMateRuleAction>;
  threadProvider: ProviderKind;
  quotaInstanceId: ProviderInstanceId | ProviderKind;
  resolvedThreadWorkingDirectory: string | null;
  resolvedThreadWorktreePath: string | null;
  branchToolbarProps: ComponentProps<typeof BranchToolbar>;
  showPlanFollowUpPrompt: boolean;
  interactionMode: ProviderInteractionMode;
  handleInteractionModeChange: (mode: ProviderInteractionMode) => void;
  setIsComposerExtrasPanelOpen: (open: boolean) => void;
  scheduleComposerFocus: () => void;
  serverHomeDir: string | null;
  resolvedTheme: "light" | "dark";
  composerCommandPicker: null | "fork-target" | "review-target";
  canvasSelectionCard: CanvasSelectionCardData | null;
  setExpandedImage: (preview: ExpandedImagePreview | null) => void;
  canCollapsePastedTextToDraft: boolean;
  standaloneSidechatContext: Thread["sidechatContext"] | null;
  standaloneSidechatItemNoun: string;
  composerPlaceholder: string | undefined;
  composerPredictionGhost: string | null;
  isComposerEditorDisabled: boolean;
  runtimeUsageControlsProps: Omit<
    ComponentProps<typeof RuntimeUsageControls>,
    "className" | "hideLabel"
  >;
  pickerProps: ComposerPickerControlsProps;
  runtimeUsageContextWindow: ContextWindowSnapshot | null;
  activeCumulativeCostUsd: number | null;
  phase: ReturnType<typeof derivePhase>;
  derivations: {
    activeTurnLiveDiffState: {
      hasChanges: boolean;
      fileCount: number | null;
      additions: number;
      deletions: number;
      turnId: Thread["latestTurn"] extends infer _
        ? import("@qooqi/contracts").TurnId | null
        : never;
    };
    activeTaskList: ActiveTaskListState | null;
    composerBackgroundTaskCount: number;
    workflowRunState: ReturnType<typeof useChatWorkLog>["workflowRunState"];
    runningAgents: { count: number };
    hubApprovalThreadIds: ThreadId[];
    visibleHubThreads: ReadonlySet<ThreadId> | undefined;
    visibleBlockedProviderHandoff: BlockedProviderHandoff | null;
    setDismissedBlockedHandoffId: (id: string | null) => void;
    activeProposedPlan: LatestProposedPlanState | null;
    planSidebarToggleTitle: string;
    planSidebarToggleLabel: string;
    sidebarProposedPlan: ReturnType<typeof import("../../session-logic").findSidebarProposedPlan>;
  };
  composerSetup: {
    composerOverlayOpen: boolean;
    composerExtrasPanelOpen: boolean;
    settledThreadBranchMismatch: SettledThreadBranchMismatch | null;
    handleModelPickerOpenChange: (open: boolean) => void;
    claudeCompactDisabledReason: string | null;
    cacheReviewIsCompactionRequest: boolean;
    onRespondToClaudeCacheReview: (
      review: PendingClaudeCacheReview,
      decision: ClaudeCacheReviewDecision,
    ) => Promise<void>;
    envMode: DraftThreadEnvMode;
    isLocalFolderBrowserOpen: boolean;
    mentionTriggerQuery: string;
    localFolderBrowseRootPath: string | null;
    composerMenuItems: ComposerCommandItem[];
    isComposerMenuLoading: boolean;
    effectiveComposerTriggerKind: ReturnType<
      typeof import("./useComposerDiscovery").useComposerDiscovery
    >["effectiveComposerTriggerKind"];
    activeComposerMenuItem: ComposerCommandItem | null;
    isPreparingComposerImages: boolean;
    pendingComposerImageCount: number;
    nonPersistedComposerImageIdSet: ReadonlySet<string>;
    composerReferences: {
      selectedComposerMentions: ComponentProps<typeof ComposerPromptEditor>["mentionReferences"];
    };
    setIsContextWindowMeterOpen: (open: boolean) => void;
    standaloneClaudeCompactDisabledReason: string | null;
    isRequestingClaudeCompaction: boolean;
    onCompactClaudeContext: () => Promise<boolean>;
    showVoiceNotesControl: boolean;
    isVoiceRecording: boolean;
    isVoiceStarting: boolean;
    isVoiceWaitingForAudio: boolean;
    isVoiceTranscribing: boolean;
    voiceRecordingDurationLabel: string;
    voiceWaveformLevels: readonly number[];
    cancelComposerVoiceRecording: () => void;
    submitComposerVoiceRecording: () => Promise<boolean>;
  };
  composerControls: {
    steerInFlight: boolean;
    isThreadDragOverComposer: boolean;
    onSend: FormEventHandler<HTMLFormElement>;
    onInterruptFromStopControl: () => void;
    onStopWorkflowRun: () => Promise<void>;
    onPauseWorkflowRun: () => Promise<void>;
    onResumeWorkflowRun: () => Promise<void>;
    onDismissWorkflowRun: () => void;
    editThreadGoalInComposer: () => void;
    setThreadGoalPaused: (paused: boolean) => Promise<boolean>;
    clearThreadGoal: () => Promise<void>;
    onShowRunningAgents: () => void;
    applyComputerControlEffortHint: () => void;
    dismissComputerControlEffortHint: () => void;
    showClaudeModelSwitchNote: boolean;
    switchesClaudeAccount: boolean;
    claudeSwitchKey: string | null;
    onSteerQueuedComposerTurn: ComponentProps<typeof ComposerQueuedHeader>["onSteer"];
    removeQueuedComposerTurn: ComponentProps<typeof ComposerQueuedHeader>["onRemove"];
    onEditQueuedComposerTurn: ComponentProps<typeof ComposerQueuedHeader>["onEdit"];
    queuePause: ComponentProps<typeof ComposerQueuedHeader>["pause"];
    onResumeQueuedComposerTurns: NonNullable<
      ComponentProps<typeof ComposerQueuedHeader>["onResume"]
    >;
    onEditPausedQueuedComposerTurn: NonNullable<
      ComponentProps<typeof ComposerQueuedHeader>["onEditPaused"]
    >;
    threadMentionDropzoneProps: Record<string, unknown>;
    handleSelectWorkspaceRoot: ComponentProps<typeof ProjectPicker>["onSelectWorkspaceRoot"];
    handleResetWorkspaceToHome: ComponentProps<typeof ProjectPicker>["onResetToHome"];
    handleSelectProjectForEmptyDraft: ComponentProps<typeof ProjectPicker>["onSelectProject"];
    handleCreateProjectFromPickerPath: ComponentProps<
      typeof ProjectPicker
    >["onCreateProjectFromPath"];
    handleEnvModeChange: (envMode: DraftThreadEnvMode) => void;
    composerTraitSelection: {
      caps: { supportsFastMode: boolean };
      fastModeEnabled: boolean;
      primarySelectDescriptor: { id: string } | null | undefined;
      effort: string | null | undefined;
      effortLevels: readonly { value: string }[];
    };
    addComposerAttachments: (files: readonly File[]) => void;
    toggleFastMode: () => void;
    insertGoalSlashCommandInComposer: () => void;
    handleSelectLocalDirectoryMention: (absolutePath: string) => void;
    handleNavigateLocalFolder: ComponentProps<
      typeof ComposerLocalDirectoryMenu
    >["onNavigateFolder"];
    onComposerMenuItemHighlighted: ComponentProps<
      typeof ComposerCommandMenu
    >["onHighlightedItemChange"];
    onSelectComposerItem: (item: ComposerCommandItem) => void;
    removeComposerFile: (fileId: string) => void;
    removeComposerImage: (imageId: string) => void;
    handlePromptChange: ComponentProps<typeof ComposerPromptEditor>["onChange"];
    handleComposerCommandKey: NonNullable<
      ComponentProps<typeof ComposerPromptEditor>["onCommandKeyDown"]
    >;
    handleComposerPaste: ComponentProps<typeof ComposerPromptEditor>["onPaste"];
    handleCollapsePastedText: (text: string) => void;
    composerFooterControlsPlan: ReturnType<typeof composerFooterPlanForTier>;
    toggleComposerExtras: () => void;
    contextWindowSelectionStatus: ContextWindowSelectionStatus;
    handleResetInteractionMode: () => void;
    togglePlanSidebar: () => void;
    toggleComposerVoiceRecording: () => void;
    onImplementPlanInNewThread: () => Promise<void>;
    showComposerResume: boolean;
    onResumeFromComposer: () => void;
  };
  secondaryActions: {
    dismissActiveRateLimitBanner: () => void;
    onReviewComposerLiveChanges: () => void;
    openHubThread: (threadId: ThreadId) => Promise<void>;
    startReplacementSidechat: () => void;
    onStopTasksAndSwitchProvider: () => Promise<void>;
  };
  visibleQueuedComposerTurns: ReturnType<typeof useChatComposerDraft>["queuedComposerTurns"];
  showComposerComputerControlEffortHint: boolean;
}

export function ChatComposerSection({
  composerFormRef,
  composerStatusRowRef,
  localDirectoryMenuRef,
  ...props
}: ChatComposerSectionProps) {
  const { t } = useTranslation();
  const markTemporaryThread = useTemporaryThreadStore((store) => store.markTemporaryThread);
  const clearTemporaryThread = useTemporaryThreadStore((store) => store.clearTemporaryThread);
  const {
    prompt,
    composerImages,
    composerFiles,
    composerAssistantSelections,
    composerBrowserAnnotations,
    composerFileComments,
    composerTerminalContexts,
    composerPastedTexts,
    composerPullRequestContexts,
    composerSendState,
    durablyPersistedComposerImageIds,
    setDraftThreadContext,
    promptRef,
    composerCursor,
    setComposerCursor,
    composerEditorRef,
    clearComposerAssistantSelectionsFromDraft,
    removeComposerBrowserAnnotationFromDraft,
    clearComposerFileCommentsFromDraft,
    removeComposerPastedTextFromDraft,
    showComposerPastedTextInField,
    removeComposerPullRequestContextFromDraft,
    removeComposerTerminalContextFromDraft,
  } = props.draftState;
  const {
    respondingRequestKeys,
    pendingApprovals,
    pendingUserInputs,
    expiredQuestionDrafts,
    activePendingDraftAnswers,
    activePendingQuestionIndex,
    activePendingProgress,
    activePendingQuestion,
    activePendingResolvedAnswers,
    activePendingIsResponding,
    activePendingApproval,
    activePendingUserInputKey,
    userInputSubmissionVersion,
    onRespondToApproval,
    onCancelActivePendingUserInput,
    onToggleActivePendingUserInputOption,
    onAdvanceActivePendingUserInput,
    onPreviousActivePendingUserInputQuestion,
  } = props.pendingInteractions;
  const { pendingAutomationConversation, cancelAutomationConversation } = props.automationState;
  const {
    activeTurnLiveDiffState,
    activeTaskList,
    composerBackgroundTaskCount,
    workflowRunState,
    runningAgents,
    hubApprovalThreadIds,
    visibleHubThreads,
    visibleBlockedProviderHandoff,
    setDismissedBlockedHandoffId,
    activeProposedPlan,
    planSidebarToggleTitle,
    planSidebarToggleLabel,
    sidebarProposedPlan,
  } = props.derivations;
  const {
    composerOverlayOpen,
    composerExtrasPanelOpen,
    settledThreadBranchMismatch,
    handleModelPickerOpenChange,
    claudeCompactDisabledReason,
    cacheReviewIsCompactionRequest,
    onRespondToClaudeCacheReview,
    envMode,
    isLocalFolderBrowserOpen,
    mentionTriggerQuery,
    localFolderBrowseRootPath,
    composerMenuItems,
    isComposerMenuLoading,
    effectiveComposerTriggerKind,
    activeComposerMenuItem,
    isPreparingComposerImages,
    pendingComposerImageCount,
    nonPersistedComposerImageIdSet,
    composerReferences: { selectedComposerMentions },
    setIsContextWindowMeterOpen,
    standaloneClaudeCompactDisabledReason,
    isRequestingClaudeCompaction,
    onCompactClaudeContext,
    showVoiceNotesControl,
    isVoiceRecording,
    isVoiceStarting,
    isVoiceWaitingForAudio,
    isVoiceTranscribing,
    voiceRecordingDurationLabel,
    voiceWaveformLevels,
    cancelComposerVoiceRecording,
    submitComposerVoiceRecording,
  } = props.composerSetup;
  const {
    steerInFlight,
    isThreadDragOverComposer,
    onSend,
    onInterruptFromStopControl,
    onStopWorkflowRun,
    onPauseWorkflowRun,
    onResumeWorkflowRun,
    onDismissWorkflowRun,
    editThreadGoalInComposer,
    setThreadGoalPaused,
    clearThreadGoal,
    onShowRunningAgents,
    applyComputerControlEffortHint,
    dismissComputerControlEffortHint,
    showClaudeModelSwitchNote,
    switchesClaudeAccount,
    claudeSwitchKey,
    onSteerQueuedComposerTurn,
    removeQueuedComposerTurn,
    onEditQueuedComposerTurn,
    queuePause,
    onResumeQueuedComposerTurns,
    onEditPausedQueuedComposerTurn,
    threadMentionDropzoneProps,
    handleSelectWorkspaceRoot,
    handleResetWorkspaceToHome,
    handleSelectProjectForEmptyDraft,
    handleCreateProjectFromPickerPath,
    handleEnvModeChange,
    composerTraitSelection,
    addComposerAttachments,
    toggleFastMode,
    insertGoalSlashCommandInComposer,
    handleSelectLocalDirectoryMention,
    handleNavigateLocalFolder,
    onComposerMenuItemHighlighted,
    onSelectComposerItem,
    removeComposerFile,
    removeComposerImage,
    handlePromptChange,
    handleComposerCommandKey,
    handleComposerPaste,
    handleCollapsePastedText,
    composerFooterControlsPlan,
    toggleComposerExtras,
    contextWindowSelectionStatus,
    handleResetInteractionMode,
    togglePlanSidebar,
    toggleComposerVoiceRecording,
    onImplementPlanInNewThread,
    showComposerResume,
    onResumeFromComposer,
  } = props.composerControls;
  const {
    dismissActiveRateLimitBanner,
    onReviewComposerLiveChanges,
    openHubThread,
    startReplacementSidechat,
    onStopTasksAndSwitchProvider,
  } = props.secondaryActions;
  const runningAgentsCount = runningAgents.count;
  const supportsFastMode = composerTraitSelection.caps.supportsFastMode;
  const fastModeEnabled = composerTraitSelection.fastModeEnabled;

  const composerStatusBelow = !props.isCenteredEmptyLanding;
  const relocateComposerLeadingControls = composerFooterControlsPlan.relocateLeadingControls;
  const composerExtrasTrigger = (
    <ComposerExtrasTrigger
      open={props.isComposerExtrasPanelOpen}
      panelId={COMPOSER_EXTRAS_PANEL_ID}
      onToggle={toggleComposerExtras}
    />
  );
  const composerContextMeter =
    (composerStatusBelow || (!isVoiceRecording && !isVoiceTranscribing)) &&
    props.runtimeUsageContextWindow &&
    composerFooterControlsPlan.showContextMeter ? (
      <ContextWindowMeter
        usage={props.runtimeUsageContextWindow}
        showClaudeCache={props.activeThread.session?.provider === "claudeAgent"}
        onOpenChange={setIsContextWindowMeterOpen}
        {...(props.selectedProvider === "claudeAgent" &&
        props.activeThread.session?.provider === "claudeAgent" &&
        props.isServerThread
          ? {
              compactAction: {
                disabledReason: standaloneClaudeCompactDisabledReason,
                isSubmitting: isRequestingClaudeCompaction,
                onCompact: onCompactClaudeContext,
              },
            }
          : {})}
        {...(props.activeCumulativeCostUsd != null
          ? { cumulativeCostUsd: props.activeCumulativeCostUsd }
          : {})}
        {...(contextWindowSelectionStatus.activeLabel !== undefined
          ? {
              activeWindowLabel: contextWindowSelectionStatus.activeLabel,
            }
          : {})}
        {...(contextWindowSelectionStatus.pendingSelectedLabel !== undefined
          ? {
              pendingWindowLabel: contextWindowSelectionStatus.pendingSelectedLabel,
            }
          : {})}
      />
    ) : null;

  const composerPickerControls = <ComposerPickerControls {...props.pickerProps} />;

  const showEmptyLandingBranchToolbar =
    props.isCenteredEmptyLanding &&
    props.activeProject?.kind === "project" &&
    !props.isHomeChatContainer;
  const isThreadTemporary =
    props.draftThread?.isTemporary === true || props.hasTemporaryThreadMarker;
  const toggleDraftTemporary = () => {
    const next = !isThreadTemporary;
    setDraftThreadContext(props.threadId, { isTemporary: next });
    if (next) {
      markTemporaryThread(props.threadId);
    } else {
      clearTemporaryThread(props.threadId);
    }
  };
  const showEmptyLandingProjectPicker =
    props.isCenteredEmptyLanding &&
    props.isLocalDraftThread &&
    props.activeProject?.kind === "project";
  const showContainerChatWorkspacePicker =
    props.isEmptyChatLanding && (props.isHomeChatContainer || props.isGroupContainer);
  const emptyLandingProjectChip =
    !showContainerChatWorkspacePicker &&
    !showEmptyLandingProjectPicker &&
    props.activeProjectDisplayName ? (
      <span
        className={cn(
          "inline-flex min-w-0 max-w-56 shrink items-center gap-2 overflow-hidden rounded-full px-2 py-1 sm:max-w-64",
          COMPOSER_TOOLBAR_TRIGGER_TEXT_CLASS_NAME,
        )}
      >
        <FolderIcon className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate">{props.activeProjectDisplayName}</span>
      </span>
    ) : null;
  const showEmptyLandingControls =
    props.isCenteredEmptyLanding &&
    (props.isEmptyChatLanding ||
      showEmptyLandingProjectPicker ||
      emptyLandingProjectChip !== null ||
      showEmptyLandingBranchToolbar);

  const emptyLandingControls = showEmptyLandingControls ? (
    <div
      data-empty-landing-controls="true"
      // Top strip of the composer tray on the empty landing: the project / environment /
      // branch chips wrap above the normal new-chat composer card. A size container: where
      // the strip is narrow (a Qooqi Infinity pane, a phone) the computer and Temporary
      // chips fold to their icons, then Worktree, so the project and branch keep their names.
      className="@container flex min-h-8 w-full min-w-0 flex-nowrap items-center gap-x-1.5 overflow-hidden px-1 pb-1 pt-0.5 sm:min-h-7"
    >
      {props.isLocalDraftThread ? (
        <NewChatComputerPicker labelClassName={EMPTY_LANDING_COMPACT_LABEL_CLASS_NAME} />
      ) : null}
      {showContainerChatWorkspacePicker ? (
        <ProjectPicker
          align="start"
          side="top"
          triggerVariant="ghost"
          triggerClassName={COMPOSER_TOOLBAR_CHIP_TRIGGER_CLASS_NAME}
          showResetToHome={Boolean(
            props.isGroupContainer
              ? props.resolvedThreadWorkingDirectory
              : props.resolvedThreadWorktreePath,
          )}
          selectedWorkspaceRoot={
            props.isGroupContainer
              ? props.resolvedThreadWorkingDirectory
              : props.resolvedThreadWorktreePath
          }
          onSelectWorkspaceRoot={handleSelectWorkspaceRoot}
          onResetToHome={handleResetWorkspaceToHome}
          {...(!props.isGroupContainer
            ? {
                onSelectProject: handleSelectProjectForEmptyDraft,
                onCreateProjectFromPath: handleCreateProjectFromPickerPath,
              }
            : {})}
        />
      ) : showEmptyLandingProjectPicker && props.activeProject ? (
        <ProjectPicker
          align="start"
          side="top"
          triggerVariant="ghost"
          triggerClassName={COMPOSER_TOOLBAR_CHIP_TRIGGER_CLASS_NAME}
          selectionMode="project"
          selectedProjectId={props.activeProject.id}
          selectedWorkspaceRoot={props.activeProject.cwd}
          showResetToHome
          onSelectProject={handleSelectProjectForEmptyDraft}
          onCreateProjectFromPath={handleCreateProjectFromPickerPath}
          onResetToHome={handleResetWorkspaceToHome}
        />
      ) : (
        emptyLandingProjectChip
      )}
      <div
        aria-hidden={showEmptyLandingBranchToolbar ? undefined : true}
        // Sized by its branch, not by what is left over: with a zero basis the branch was
        // the first thing squeezed out of a narrow strip, before any chip gave way.
        className={cn(
          "flex min-w-0 flex-[1_1_auto] items-center transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none",
          showEmptyLandingBranchToolbar
            ? "translate-y-0 opacity-100"
            : "pointer-events-none opacity-0",
        )}
      >
        {showEmptyLandingBranchToolbar ? (
          <BranchToolbar
            {...props.branchToolbarProps}
            className="mx-0 min-w-0 flex-1 !justify-start !px-0 !pb-0 !pt-0"
            showBranchSelector={props.isGitRepo}
          />
        ) : null}
      </div>
      {showEmptyLandingBranchToolbar ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-pressed={isThreadTemporary}
          onClick={toggleDraftTemporary}
          title={
            isThreadTemporary
              ? t("chat:temporaryChat_tooltipKeep")
              : t("chat:temporaryChat_tooltipMake")
          }
          aria-label={t("chat:temporaryChat_ariaLabel")}
          className={cn(
            "ml-auto shrink-0 gap-1.5 whitespace-nowrap px-2 @min-[34rem]:px-2.5",
            COMPOSER_TOOLBAR_CAPSULE_HOVER_CLASS_NAME,
            COMPOSER_TOOLBAR_TRIGGER_TEXT_CLASS_NAME,
            isThreadTemporary && "!text-[var(--color-text-accent)]",
          )}
        >
          <TemporaryThreadIcon className="size-3.5" />
          <span className={EMPTY_LANDING_COMPACT_LABEL_CLASS_NAME}>
            {t("chat:temporaryChat_label")}
          </span>
        </Button>
      ) : null}
      {showEmptyLandingBranchToolbar && (props.isGitRepo || envMode === "worktree") ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          role="checkbox"
          aria-checked={envMode === "worktree"}
          data-slot="checkbox"
          onClick={() => handleEnvModeChange(envMode === "worktree" ? "local" : "worktree")}
          title={t("common:worktreeMode_worktree")}
          className={cn(
            "shrink-0 gap-1.5 whitespace-nowrap px-2 @min-[34rem]:px-2.5 [:hover,[data-pressed]]:bg-transparent data-pressed:bg-transparent",
            COMPOSER_TOOLBAR_TRIGGER_TEXT_CLASS_NAME,
          )}
        >
          {/* The narrowest strip keeps the worktree glyph beside the box instead of the word. */}
          <WorktreeIcon aria-hidden="true" className="hidden size-3.5 @max-[24rem]:block" />
          <span className="@max-[24rem]:sr-only">{t("common:worktreeMode_worktree")}</span>
          {envMode === "worktree" ? (
            <CheckboxCheckedIcon className="size-4" />
          ) : (
            <CheckboxUncheckedIcon className={cn("size-4", COMPOSER_PLACEHOLDER_TEXT_CLASS_NAME)} />
          )}
        </Button>
      ) : null}
    </div>
  ) : null;

  const composerStatusRow =
    composerStatusBelow && !props.composerStatusInBar ? (
      <div
        ref={composerStatusRowRef}
        data-chat-composer-status-row=""
        className="@container flex min-h-8 w-full min-w-0 flex-wrap items-center gap-1 px-0.5 pb-0.5 pt-1"
      >
        <RuntimeUsageControls {...props.runtimeUsageControlsProps} className="shrink-0" />
        <div className="ml-auto flex min-w-0 shrink items-center gap-2 pr-0.5">
          {composerPickerControls}
          {composerContextMeter ? <span className="ms-1 flex">{composerContextMeter}</span> : null}
        </div>
      </div>
    ) : null;

  const activeThreadGoalText = props.activeThread.goal?.trim() ?? "";
  const expiredFirstDraft = expiredQuestionDrafts[0];
  const snoozedServerThread = props.serverThread;

  return (
    <div
      className={cn(props.isCenteredEmptyLanding ? "w-full overflow-visible" : "contents")}
      data-chat-composer-slot=""
      data-empty-landing-composer-block={props.isCenteredEmptyLanding ? "true" : undefined}
    >
      <form
        ref={composerFormRef}
        onSubmit={onSend}
        className="relative z-10 w-full overflow-visible"
        data-chat-composer-form="true"
        data-composer-tray-host={props.composerStatusInBar ? undefined : ""}
        data-chat-pane-scope={props.paneScopeId}
      >
        <ComposerColumnFrame>
          <div>
            <ComposerCapsuleRow>
              <ComposerTransportNotice />
              <ComposerUsageLimitCapsules
                {...props.usageLimitInputs}
                showWarning={
                  !props.environmentEnabled && props.visibleActiveRateLimitStatus !== null
                }
                cardOpen={props.usageLimitCardOpen}
                onOpenCard={() => props.setCollapsedUsageLimitCardKey(null)}
                onDismissWarning={dismissActiveRateLimitBanner}
                onCancelRecovery={onInterruptFromStopControl}
              />
              {props.showComposerLiveChangesHeader ? (
                <ComposerLiveChangesHeader
                  fileCount={activeTurnLiveDiffState.fileCount}
                  additions={activeTurnLiveDiffState.additions}
                  deletions={activeTurnLiveDiffState.deletions}
                  onReview={
                    activeTurnLiveDiffState.turnId ? onReviewComposerLiveChanges : undefined
                  }
                />
              ) : null}
              {activeTaskList && !props.planSidebarOpen ? (
                <ComposerActiveTaskListCard
                  activeTaskList={activeTaskList}
                  backgroundTaskCount={composerBackgroundTaskCount}
                  onOpenSidebar={() => props.setPlanSidebarOpen(true)}
                />
              ) : null}
              {workflowRunState ? (
                <WorkflowRunCapsule
                  workflowRun={workflowRunState}
                  onOpenThread={openHubThread}
                  onStop={onStopWorkflowRun}
                  onPause={onPauseWorkflowRun}
                  onResume={onResumeWorkflowRun}
                  onDismiss={onDismissWorkflowRun}
                />
              ) : null}
              {activeThreadGoalText.length > 0 ? (
                <ComposerGoalHeader
                  goal={activeThreadGoalText}
                  goalStartedAt={props.activeThread.goalStartedAt}
                  goalPausedAt={props.activeThread.goalPausedAt}
                  canPause={props.isServerThread}
                  onEdit={editThreadGoalInComposer}
                  onSetPaused={async (paused) => {
                    await setThreadGoalPaused(paused);
                  }}
                  onClear={clearThreadGoal}
                />
              ) : null}
              {runningAgentsCount > 0 ? (
                <ComposerRunningAgentsCapsule
                  count={runningAgentsCount}
                  onShow={onShowRunningAgents}
                />
              ) : null}
              {props.isServerThread ? (
                <ComposerDelegatedThreadsCapsule
                  creatorThreadId={props.activeThread.id}
                  onOpenThread={openHubThread}
                />
              ) : null}
              {props.showComposerComputerControlEffortHint ? (
                <ComposerComputerControlEffortHint
                  onApply={applyComputerControlEffortHint}
                  onDismiss={dismissComputerControlEffortHint}
                />
              ) : null}
              {showClaudeModelSwitchNote ? (
                <ComposerTipRow
                  icon={
                    <RefreshCwIcon
                      aria-hidden="true"
                      className={COMPOSER_STACKED_PANEL_ICON_CLASS_NAME}
                    />
                  }
                  message={
                    props.selectedProvider !== "claudeAgent"
                      ? "Chat context uses the new provider’s allowance."
                      : switchesClaudeAccount
                        ? "Chat context uses the new account’s allowance."
                        : "Next reply may use more Claude allowance."
                  }
                  onDismiss={() => props.setDismissedClaudeSwitchKey(claudeSwitchKey)}
                  testId="composer-claude-model-switch-note"
                />
              ) : null}
              <ComposerPullRequestAutoFixHint
                threadId={props.threadId}
                isServerThread={props.isServerThread}
                pullRequest={props.gitStatusPr}
                isWorking={props.isWorking}
              />
              {!activePendingApproval &&
              pendingUserInputs.length > 0 &&
              activePendingUserInputKey !== null &&
              !props.pendingQuestionOpen ? (
                <ComposerCapsule
                  icon={<CircleQuestionIcon aria-hidden="true" className="size-3.5 shrink-0" />}
                  onClick={() => props.setCollapsedPendingUserInputKey(null)}
                  ariaLabel={t("chat:composerPendingUserInputPanel_showQuestion")}
                  title={activePendingQuestion?.question}
                  contentDir="auto"
                  testId="composer-pending-question-capsule"
                >
                  {activePendingQuestion?.question ??
                    t("chat:composerPendingUserInputPanel_questionPending")}
                </ComposerCapsule>
              ) : null}
            </ComposerCapsuleRow>
            {props.isSidechatExpired ? (
              <ExpiredSidechatNotice onStartNew={startReplacementSidechat} />
            ) : null}
            <ComposerQueuedHeader
              queuedTurns={props.visibleQueuedComposerTurns}
              onSteer={onSteerQueuedComposerTurn}
              onRemove={removeQueuedComposerTurn}
              onEdit={onEditQueuedComposerTurn}
              pause={queuePause ?? null}
              onResume={onResumeQueuedComposerTurns}
              resumeDisabled={props.activeThread.usageLimitRecovery != null}
              onEditPaused={onEditPausedQueuedComposerTurn}
              cwd={props.threadWorkspaceCwd ?? undefined}
            />
            {settledThreadBranchMismatch ? (
              <div className="pb-2">
                <ComposerBranchMismatchBanner {...settledThreadBranchMismatch} />
              </div>
            ) : null}
            {props.composerReply ? (
              <div className="pb-2">
                <ComposerReplyNote reply={props.composerReply} />
              </div>
            ) : null}
            {props.isCoordinatorConversation ? (
              props.renderHubApprovals ? (
                props.renderHubApprovals({
                  threadIds: hubApprovalThreadIds,
                  hubProjectId: props.activeThread.projectId,
                  coordinatorThreadId: props.activeThread.id,
                  openWorkerThreadId: props.openHubWorkerThreadId,
                  onOpenThread: openHubThread,
                })
              ) : (
                <HubPendingApprovals
                  visibleThreads={visibleHubThreads}
                  threadIds={hubApprovalThreadIds}
                  hubProjectId={props.activeThread.projectId}
                  coordinatorThreadId={props.activeThread.id}
                  openWorkerThreadId={props.openHubWorkerThreadId}
                  onOpenThread={openHubThread}
                />
              )
            ) : null}
            {props.renderTranscript ? null : activePendingApproval ? (
              <div className="pb-2">
                {props.renderPendingApproval ? (
                  props.renderPendingApproval({
                    approval: activePendingApproval,
                    pendingCount: pendingApprovals.length,
                    isResponding: respondingRequestKeys.includes(
                      pendingRequestInstanceKey(
                        activePendingApproval.requestId,
                        activePendingApproval.lifecycleGeneration,
                      ),
                    ),
                    onRespond: onRespondToApproval,
                  })
                ) : (
                  <ComposerPendingApprovalPanel
                    approval={activePendingApproval}
                    pendingCount={pendingApprovals.length}
                    isResponding={respondingRequestKeys.includes(
                      pendingRequestInstanceKey(
                        activePendingApproval.requestId,
                        activePendingApproval.lifecycleGeneration,
                      ),
                    )}
                    onRespond={onRespondToApproval}
                    ruleAction={props.approvalRuleAction}
                  />
                )}
              </div>
            ) : pendingUserInputs.length > 0 && props.pendingQuestionOpen ? (
              <div className="pb-2">
                <ComposerPendingUserInputPanel
                  pendingUserInputs={pendingUserInputs}
                  submissionVersion={userInputSubmissionVersion}
                  isResponding={activePendingIsResponding}
                  answers={activePendingDraftAnswers}
                  questionIndex={activePendingQuestionIndex}
                  onToggleOption={onToggleActivePendingUserInputOption}
                  onAdvance={onAdvanceActivePendingUserInput}
                  onPrevious={onPreviousActivePendingUserInputQuestion}
                  onCancel={onCancelActivePendingUserInput}
                  onHide={() => props.setCollapsedPendingUserInputKey(activePendingUserInputKey)}
                />
              </div>
            ) : null}
            {props.usageLimitCardOpen ? (
              <div className="pb-2">
                <ComposerUsageLimitCard
                  {...props.usageLimitInputs}
                  provider={props.threadProvider}
                  instanceId={props.quotaInstanceId}
                  onCollapse={() =>
                    props.setCollapsedUsageLimitCardKey(props.activeUsageLimitCardKey)
                  }
                  onCancelRecovery={onInterruptFromStopControl}
                  onChangeModel={() => handleModelPickerOpenChange(true)}
                />
              </div>
            ) : null}
            {props.activeThread.claudeCacheReview &&
            isClaudeCacheReviewPanelVisible(props.activeThread.claudeCacheReview) ? (
              <div className="pb-2">
                <ComposerClaudeCacheReviewPanel
                  key={`${props.threadId}:${props.activeThread.claudeCacheReview.reviewId}`}
                  review={props.activeThread.claudeCacheReview}
                  compactDisabledReason={claudeCompactDisabledReason}
                  isCompactionRequest={cacheReviewIsCompactionRequest}
                  onRespond={onRespondToClaudeCacheReview}
                />
              </div>
            ) : null}
            {visibleBlockedProviderHandoff ? (
              <ComposerBlockedHandoffNotice
                key={visibleBlockedProviderHandoff.activityId}
                blocked={visibleBlockedProviderHandoff}
                onStopTasksAndSwitch={onStopTasksAndSwitchProvider}
                onDismiss={() =>
                  setDismissedBlockedHandoffId(visibleBlockedProviderHandoff?.activityId ?? null)
                }
              />
            ) : null}
            {expiredFirstDraft && pendingUserInputs.length === 0 && !activePendingApproval ? (
              <ComposerExpiredUserInputNotice
                threadId={props.threadId}
                requestKey={expiredFirstDraft[0]}
                draft={expiredFirstDraft[1]}
                onRestore={(nextPrompt) => {
                  promptRef.current = nextPrompt;
                  setComposerCursor(collapseExpandedComposerCursor(nextPrompt, nextPrompt.length));
                  props.scheduleComposerFocus();
                }}
              />
            ) : null}
          </div>
          <div
            className={cn(
              COMPOSER_INPUT_SHELL_CLASS_NAME,
              props.composerFrameClassName,
              composerOverlayOpen && !props.isComposerApprovalState && "overflow-visible",
              props.isSidechatExpired && "pointer-events-none opacity-60",
              isThreadDragOverComposer && "ring-1 ring-info/65",
            )}
            aria-disabled={props.isSidechatExpired}
            data-composer-tray={props.composerStatusInBar ? undefined : ""}
            data-composer-layout={props.composerSingleRow ? "row" : undefined}
            {...threadMentionDropzoneProps}
          >
            {emptyLandingControls}
            <div
              data-chat-composer-surface=""
              className={cn(
                COMPOSER_INPUT_SURFACE_CLASS_NAME,
                props.composerSurfaceClassName,
                props.composerSingleRow && COMPOSER_SINGLE_ROW_SURFACE_CLASS_NAME,
                composerOverlayOpen && !props.isComposerApprovalState && "overflow-visible",
              )}
            >
              <ComposerInputBanners
                roundedTopReset={false}
                planFollowUp={
                  !activePendingApproval &&
                  pendingUserInputs.length === 0 &&
                  props.showPlanFollowUpPrompt &&
                  activeProposedPlan
                    ? {
                        id: activeProposedPlan.id,
                        title: proposedPlanTitle(activeProposedPlan.planMarkdown) ?? null,
                      }
                    : null
                }
                automationSetup={
                  !activePendingApproval &&
                  pendingUserInputs.length === 0 &&
                  pendingAutomationConversation &&
                  pendingAutomationConversation.threadId === props.threadId
                    ? { onCancel: cancelAutomationConversation }
                    : null
                }
                snooze={
                  snoozedServerThread?.snoozedUntil != null &&
                  snoozedServerThread.archivedAt == null
                    ? {
                        snoozedUntil: snoozedServerThread.snoozedUntil,
                        onReturnNow: () =>
                          void dispatchThreadSnoozedUntil(snoozedServerThread.id, null),
                        onReschedule: (duration) =>
                          void dispatchThreadSnoozedUntil(
                            snoozedServerThread.id,
                            resolveSnoozeDeadline(duration, Date.now()).toISOString(),
                          ),
                      }
                    : null
                }
              />
              <div
                className={cn(
                  props.composerSingleRow
                    ? COMPOSER_SINGLE_ROW_EDITOR_CLASS_NAME
                    : COMPOSER_EDITOR_PADDING_CLASS_NAME,
                  props.composerSingleRow && (isVoiceRecording || isVoiceTranscribing) && "hidden",
                  composerOverlayOpen && !props.isComposerApprovalState && "overflow-visible",
                )}
              >
                {composerOverlayOpen && !props.isComposerApprovalState ? (
                  <div className={COMPOSER_COMMAND_MENU_FLOATING_WRAPPER_CLASS_NAME}>
                    {composerExtrasPanelOpen ? (
                      <ComposerExtrasPanel
                        panelId={COMPOSER_EXTRAS_PANEL_ID}
                        interactionMode={props.interactionMode}
                        supportsFastMode={supportsFastMode}
                        fastModeEnabled={fastModeEnabled}
                        threadId={props.threadId}
                        onAddAttachments={addComposerAttachments}
                        onToggleFastMode={toggleFastMode}
                        onInteractionModeChange={props.handleInteractionModeChange}
                        onInsertGoal={insertGoalSlashCommandInComposer}
                        onClose={() => {
                          props.setIsComposerExtrasPanelOpen(false);
                          props.scheduleComposerFocus();
                        }}
                      />
                    ) : isLocalFolderBrowserOpen ? (
                      <ComposerLocalDirectoryMenu
                        mentionQuery={mentionTriggerQuery}
                        rootLabel={localFolderBrowseRootPath ?? "Local folders unavailable"}
                        homeDir={props.serverHomeDir}
                        onSelectEntry={(absolutePath) =>
                          handleSelectLocalDirectoryMention(absolutePath)
                        }
                        onNavigateFolder={handleNavigateLocalFolder}
                        handleRef={localDirectoryMenuRef}
                      />
                    ) : (
                      <ComposerCommandMenu
                        items={composerMenuItems}
                        resolvedTheme={props.resolvedTheme}
                        isLoading={isComposerMenuLoading}
                        triggerKind={
                          props.composerCommandPicker !== null
                            ? "slash-command"
                            : effectiveComposerTriggerKind
                        }
                        activeItemId={activeComposerMenuItem?.id ?? null}
                        onHighlightedItemChange={onComposerMenuItemHighlighted}
                        onSelect={onSelectComposerItem}
                      />
                    )}
                  </div>
                ) : null}
                {!props.isComposerApprovalState &&
                  pendingUserInputs.length === 0 &&
                  isPreparingComposerImages && (
                    <div
                      className="flex items-center gap-1.5 px-1 text-ui leading-snug text-muted-foreground"
                      role="status"
                    >
                      <LoaderCircleIcon className="size-3.5 animate-spin" />
                      {t("chat:optimizing")}{" "}
                      {pendingComposerImageCount === 1 ? t("common:image") : t("chat:images")}…
                    </div>
                  )}
                {!props.isComposerApprovalState &&
                  pendingUserInputs.length === 0 &&
                  (props.canvasSelectionCard !== null ||
                    composerAssistantSelections.length > 0 ||
                    composerBrowserAnnotations.length > 0 ||
                    composerFileComments.length > 0 ||
                    composerPastedTexts.length > 0 ||
                    composerPullRequestContexts.length > 0 ||
                    composerFiles.length > 0 ||
                    composerImages.length > 0 ||
                    durablyPersistedComposerImageIds.length > 0) && (
                    <ComposerReferenceAttachments
                      leadingAttachment={
                        props.canvasSelectionCard ? (
                          <CanvasSelectionCard card={props.canvasSelectionCard} />
                        ) : null
                      }
                      assistantSelections={composerAssistantSelections}
                      browserAnnotations={composerBrowserAnnotations}
                      fileComments={composerFileComments}
                      pastedTexts={composerPastedTexts}
                      pullRequestContexts={composerPullRequestContexts}
                      files={composerFiles}
                      images={composerImages}
                      persistedImages={durablyPersistedComposerImageIds}
                      nonPersistedImageIdSet={nonPersistedComposerImageIdSet}
                      onExpandImage={props.setExpandedImage}
                      onRemoveAssistantSelections={clearComposerAssistantSelectionsFromDraft}
                      onRemoveBrowserAnnotation={removeComposerBrowserAnnotationFromDraft}
                      onRemoveFileComments={clearComposerFileCommentsFromDraft}
                      onRemovePastedText={removeComposerPastedTextFromDraft}
                      onShowPastedTextInField={showComposerPastedTextInField}
                      onRemovePullRequestContext={removeComposerPullRequestContextFromDraft}
                      onRemoveFile={removeComposerFile}
                      onRemoveImage={removeComposerImage}
                    />
                  )}
                <ComposerPromptEditor
                  key={props.threadId}
                  ref={composerEditorRef}
                  value={
                    props.isComposerApprovalState
                      ? ""
                      : activePendingProgress
                        ? activePendingProgress.customAnswer
                        : prompt
                  }
                  cursor={composerCursor}
                  terminalContexts={
                    !props.isComposerApprovalState && pendingUserInputs.length === 0
                      ? composerTerminalContexts
                      : []
                  }
                  mentionReferences={selectedComposerMentions ?? []}
                  onRemoveTerminalContext={removeComposerTerminalContextFromDraft}
                  onChange={handlePromptChange}
                  onCommandKeyDown={handleComposerCommandKey}
                  onPaste={handleComposerPaste}
                  {...(props.canCollapsePastedTextToDraft
                    ? { onCollapsePastedText: handleCollapsePastedText }
                    : {})}
                  placeholder={
                    props.isNativeSubagentMessagingUnavailable
                      ? t("chat:subagentReadOnly")
                      : shouldShowResolveApprovalPlaceholder({
                            isComposerApprovalState: props.isComposerApprovalState,
                            isMateChat: props.isMateChat,
                          })
                        ? t("chat:placeholder_resolveApproval")
                        : activePendingProgress
                          ? activePendingProgress.activeQuestion?.allowCustomAnswer === false
                            ? ""
                            : activePendingProgress.activeQuestion?.options.length === 0
                              ? t("chat:placeholder_typeAnswer")
                              : t("chat:orTypeYourOwnAnswer")
                          : props.showPlanFollowUpPrompt && activeProposedPlan
                            ? t("chat:placeholder_refinePlan")
                            : props.activeThread.parentThreadId
                              ? t("chat:messageThisSubagent")
                              : (props.hasLiveTurn || steerInFlight) && !props.isMateChat
                                ? t("chat:placeholder_followUp")
                                : props.standaloneSidechatContext
                                  ? t("chat:askAboutItem", {
                                      item: props.standaloneSidechatItemNoun,
                                    })
                                  : (props.composerPlaceholder ?? t("chat:doAnythingInQooqi"))
                  }
                  prediction={props.composerPredictionGhost}
                  disabled={
                    props.isComposerEditorDisabled ||
                    activePendingProgress?.activeQuestion?.allowCustomAnswer === false
                  }
                  singleLine={props.composerSingleRow}
                />
              </div>
              {activePendingApproval && !props.renderTranscript ? null : (
                <ChatComposerFooter
                  layout={props.composerSingleRow ? "row" : "block"}
                  isComposerFooterCompact={props.isComposerFooterCompact}
                  leadingControls={
                    composerStatusBelow ? (
                      composerExtrasTrigger
                    ) : relocateComposerLeadingControls ? null : (
                      <>
                        {composerExtrasTrigger}
                        {!isVoiceRecording && !isVoiceTranscribing ? (
                          <RuntimeUsageControls
                            {...props.runtimeUsageControlsProps}
                            className="shrink-0"
                            hideLabel={false}
                          />
                        ) : null}
                      </>
                    )
                  }
                  composerPickerControls={composerStatusBelow ? null : composerPickerControls}
                  contextMeter={composerStatusBelow ? null : composerContextMeter}
                  interactionMode={props.interactionMode}
                  resetInteractionMode={handleResetInteractionMode}
                  sidebarAction={
                    activeTaskList || sidebarProposedPlan || props.planSidebarOpen
                      ? {
                          title: planSidebarToggleTitle,
                          label: planSidebarToggleLabel,
                          onClick: togglePlanSidebar,
                        }
                      : null
                  }
                  voice={{
                    enabled: showVoiceNotesControl,
                    recording: isVoiceRecording,
                    starting: isVoiceStarting,
                    waitingForAudio: isVoiceWaitingForAudio,
                    transcribing: isVoiceTranscribing,
                    durationLabel: voiceRecordingDurationLabel,
                    waveformLevels: voiceWaveformLevels,
                    onCancel: cancelComposerVoiceRecording,
                    onSubmit: submitComposerVoiceRecording,
                    onToggle: toggleComposerVoiceRecording,
                  }}
                  pendingInput={
                    activePendingProgress
                      ? {
                          progress: activePendingProgress,
                          responding: activePendingIsResponding,
                          answersComplete: Boolean(activePendingResolvedAnswers),
                        }
                      : null
                  }
                  submission={{
                    phase: props.phase,
                    steerInFlight: steerInFlight,
                    recoveryStopAvailable: isProviderDeliveryBlockDetail(props.activeThread.error),
                    usageLimitStopAvailable:
                      props.activeThread.usageLimitRecovery != null && props.phase !== "running",
                    busy: props.isSendBusy,
                    connecting: props.isConnecting,
                    expired: props.isSidechatExpired || props.isNativeSubagentMessagingUnavailable,
                    hasPendingCacheReview: props.activeThread.claudeCacheReview != null,
                    preparingImages: isPreparingComposerImages,
                    preparingWorktree: props.isPreparingWorktree,
                    hasContent: composerSendState.hasSendableContent,
                    hasPendingUserInputs: pendingUserInputs.length > 0,
                    showPlanFollowUp: props.showPlanFollowUpPrompt,
                    hasPrompt: prompt.trim().length > 0,
                    onInterrupt: onInterruptFromStopControl,
                    onImplementInNewThread: onImplementPlanInNewThread,
                    ...(props.isMateChat ? { sendsWhileRunning: true } : {}),
                    ...(showComposerResume && !props.isMateChat
                      ? { onResume: onResumeFromComposer }
                      : {}),
                  }}
                />
              )}
            </div>
            {composerStatusRow}
          </div>
        </ComposerColumnFrame>
      </form>
    </div>
  );
}
