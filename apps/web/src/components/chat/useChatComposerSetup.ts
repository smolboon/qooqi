import type {
  AssistantDeliveryMode,
  GitBranch,
  OrchestrationThreadActivity,
  PendingClaudeCacheReview,
  ProviderInstanceId,
  ProviderInteractionMode,
  ProviderKind,
  RuntimeMode,
  ServerConfig,
  ThreadId,
} from "@qooqi/contracts";
import type { resolveComputerInvocationMode } from "@qooqi/shared/computerInvocation";
import { getModelCapabilities } from "@qooqi/shared/model";
import { providerSupportsMcpConnectors } from "@qooqi/shared/mcpConnectors";
import { isSidechatThread } from "@qooqi/shared/sidechatThread";
import { resolveThreadWorkspaceState } from "@qooqi/shared/threadEnvironment";
import { threadExportBlockedReason } from "@qooqi/shared/threadExport";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { AppSettings } from "../../appSettings";
import { MCP_CONNECTORS_ON, SWARMS_ON } from "../../betaFeatures";
import {
  collapseExpandedComposerCursor,
  detectComposerTrigger,
  expandCollapsedComposerCursor,
  stripComposerTriggerText,
} from "../../composer-logic";
import {
  useComposerDraftStore,
  type ComposerImageAttachment,
  type DraftThreadEnvMode,
} from "../../composerDraftStore";
import {
  canExecuteSideSlashCommand,
  canOfferForkSlashCommand,
  canOfferReviewSlashCommand,
  canOfferSideSlashCommand,
  hasProviderNativeSlashCommand,
  resolveComposerSlashRootBranch,
} from "../../composerSlashCommands";
import { useRefreshProviderStatusesNow } from "~/hooks/useProviderStatusRefresh";
import { useRateLimitStatus } from "~/hooks/useRateLimitStatus";
import { useClaudeContextCompaction } from "../../hooks/useClaudeContextCompaction";
import { useComposerCommandMenuItems } from "../../hooks/useComposerCommandMenuItems";
import { useComposerImageIntake } from "../../hooks/useComposerImageIntake";
import { findProviderStatus, resolveVoiceTranscriptionTarget } from "~/lib/providerAvailability";
import { effectiveComposerAttachmentCount } from "../../lib/composerAttachmentCapacity";
import { deriveCumulativeCostUsd, deriveLatestContextWindowState } from "../../lib/contextWindow";
import { createPastedTextDraft } from "../../lib/composerPastedText";
import { getLocalFolderBrowseRootPath } from "../../lib/localFolderMentions";
import { mcpConnectorsQueryOptions } from "../../lib/mcpConnectorsReactQuery";
import {
  insertInlineTerminalContextPlaceholder,
  type TerminalContextSelection,
} from "../../lib/terminalContext";
import { registerTerminalContextComposerTarget } from "../../lib/terminalContextComposerRegistry";
import { resolveThreadEnvironmentMode } from "../../lib/threadEnvironment";
import { resolveAvailableHandoffTargets } from "../../lib/threadHandoff";
import { isMacNavigatorPlatform, newCommandId, randomUUID } from "~/lib/utils";
import { readNativeApi } from "~/nativeApi";
import { useMatesStore } from "~/mates/matesStore";
import type {
  deriveActiveBackgroundTasksState,
  PendingApproval,
  PendingUserInput,
} from "../../session-logic";
import { useStore } from "../../store";
import { createComposerThreadMentionSourcesSelector } from "../../storeSelectors";
import { getThreadFromState } from "../../threadDerivation";
import type { Project, Thread } from "../../types";
import { FORK_THREAD_TARGET_LABELS } from "../../lib/threadFork";
import {
  appendVoiceTranscriptToPrompt,
  resolveComposerHighlightedItemId,
  resolveSettledThreadBranchMismatch,
  type TurnDispatchSettings,
} from "../ChatView.logic";
import type { ClaudeCacheReviewDecision } from "./ComposerClaudeCacheReviewPanel";
import type { useChatComposerDraft } from "./useChatComposerDraft";
import type { useChatLocalDispatch } from "./useChatLocalDispatch";
import type { useChatProviderModels } from "./useChatProviderModels";
import { useChatProviderStatus } from "./useChatProviderStatus";
import { useComposerDiscovery } from "./useComposerDiscovery";
import { useComposerEffortCycle } from "./useComposerEffortCycle";
import { useComposerReferences } from "./useComposerReferences";
import { useComposerVoiceController } from "./useComposerVoiceController";
import {
  EMPTY_THREAD_SOURCES,
  VOICE_RECORDER_ACTION_ARM_DELAY_MS,
  getProviderHealthBannerDismissalKey,
  getRateLimitBannerDismissalKey,
  selectNoThreadSources,
  warnVoiceGuard,
} from "./ChatView.shared";
import { useTranslation } from "~/i18n";

interface UseChatComposerSetupInput {
  threadId: ThreadId;
  paneScopeId: string;
  activeThread: Thread | undefined;
  activeThreadId: ThreadId | null;
  activeProject: Project | undefined;
  draftThread:
    | ReturnType<typeof useComposerDraftStore.getState>["draftThreadsByThreadId"][ThreadId]
    | null;
  isServerThread: boolean;
  isGroupContainer: boolean;
  isContainerLandingProject: boolean;
  shouldRenderChatPaneContent: boolean;
  hideHeader: boolean;
  designCanvasAccess: string;
  settings: AppSettings;
  updateSettings: (patch: Partial<AppSettings>) => void;
  assistantDeliveryMode: AssistantDeliveryMode;
  draftState: ReturnType<typeof useChatComposerDraft>;
  providerModels: ReturnType<typeof useChatProviderModels>;
  serverConfigQuery: UseQueryResult<ServerConfig>;
  threadActivities: OrchestrationThreadActivity[];
  threadProvider: ProviderKind | undefined;
  quotaInstanceId: ProviderInstanceId | ProviderKind | undefined;
  dismissedProviderHealthBannerKeys: ReadonlyArray<string>;
  dismissedRateLimitBannerKey: string | null;
  hasLiveTurn: boolean;
  isWorking: boolean;
  isConnecting: boolean;
  activePendingApproval: PendingApproval | null;
  pendingUserInputs: PendingUserInput[];
  activeBackgroundTasks: ReturnType<typeof deriveActiveBackgroundTasksState>;
  localDispatchState: ReturnType<typeof useChatLocalDispatch>;
  threadProjects: Project[];
  gitCwd: string | null;
  branchesQueryData: { branches: readonly GitBranch[]; isRepo: boolean } | undefined;
  gitStatusQueryData: { branch: string | null } | undefined;
  resolvedThreadEnvMode: DraftThreadEnvMode | null;
  resolvedThreadWorktreePath: string | null;
  settledThreadBranchAtActivation: string | null | undefined;
  settledThreadBranchWarningDismissedThreadId: ThreadId | null;
  composerCommandPicker: null | "fork-target" | "review-target";
  isComposerExtrasPanelOpen: boolean;
  composerHighlightedItemId: string | null;
  setComposerHighlightedItemId: Dispatch<SetStateAction<string | null>>;
  setIsModelPickerOpen: Dispatch<SetStateAction<boolean>>;
  setIsTraitsPickerOpen: Dispatch<SetStateAction<boolean>>;
  setStoreThreadError: (threadId: ThreadId, error: string | null) => void;
  setLocalDraftErrorsByThreadId: Dispatch<SetStateAction<Record<ThreadId, string | null>>>;
  computerControlMode: ReturnType<typeof resolveComputerInvocationMode>;
  enableComputerControl: boolean;
  computerControlGeneration: number;
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;
  scheduleComposerFocus: () => void;
  t: ReturnType<typeof useTranslation>["t"];
}

export function useChatComposerSetup({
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
  activePendingApproval,
  pendingUserInputs,
  activeBackgroundTasks,
  localDispatchState,
  threadProjects,
  gitCwd,
  branchesQueryData,
  gitStatusQueryData,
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
}: UseChatComposerSetupInput) {
  const {
    selectedProvider,
    selectedProviderInstanceId,
    providerInstances,
    providerModelDiscoveryCwd,
    providerOptionsForDispatch,
    searchableModelOptions,
    selectedModel,
    selectedRuntimeModel,
    selectedModelSelection,
    composerModelOptions,
    dynamicAgents,
  } = providerModels;
  const activeContextWindowState = useMemo(
    () => deriveLatestContextWindowState(threadActivities),
    [threadActivities],
  );
  const activeContextWindow = activeContextWindowState.snapshot;
  const activeCumulativeCostUsd = useMemo(
    () => deriveCumulativeCostUsd(threadActivities),
    [threadActivities],
  );
  const activeRateLimitStatus = useRateLimitStatus(
    threadActivities,
    threadProvider,
    quotaInstanceId,
  );
  const enabledRateLimitStatus =
    activeRateLimitStatus?.status === "allowed_warning" && !settings.showRateLimitWarnings
      ? null
      : activeRateLimitStatus;
  const activeRateLimitBannerDismissalKey = useMemo(
    () => getRateLimitBannerDismissalKey(activeRateLimitStatus, activeThreadId),
    [activeRateLimitStatus, activeThreadId],
  );
  const visibleActiveRateLimitStatus =
    activeRateLimitBannerDismissalKey === dismissedRateLimitBannerKey
      ? null
      : enabledRateLimitStatus;
  const { rememberCustomBinaryPathForDispatch, providerStatuses } = useChatProviderStatus({
    activeThread,
    settings,
    configuredProviderStatuses: serverConfigQuery.data?.providers,
  });
  const activeThreadProvider = activeThread?.modelSelection.provider ?? null;
  const activeThreadProviderInstanceId =
    activeThread?.session?.providerInstanceId ?? activeThread?.modelSelection.instanceId;
  const handoffTargets = useMemo(
    () =>
      activeThreadProvider
        ? resolveAvailableHandoffTargets({
            sourceProvider: activeThreadProvider,
            sourceProviderInstanceId: activeThreadProviderInstanceId,
            providerInstances,
            providerStatuses,
          })
        : [],
    [activeThreadProvider, activeThreadProviderInstanceId, providerInstances, providerStatuses],
  );
  const sidechatTargetProviders = useMemo(
    () => [...new Set(handoffTargets.map((target) => target.provider))],
    [handoffTargets],
  );
  const handoffActionLabel = activeThread ? t("chat:handOffThread") : t("chat:createHandoffThread");
  const activeProviderStatus = useMemo(
    () => findProviderStatus(providerStatuses, selectedProvider, selectedProviderInstanceId),
    [selectedProvider, selectedProviderInstanceId, providerStatuses],
  );
  const activeProviderHealthBannerDismissalKey = useMemo(
    () => getProviderHealthBannerDismissalKey(activeProviderStatus),
    [activeProviderStatus],
  );
  const visibleActiveProviderStatus =
    activeProviderHealthBannerDismissalKey &&
    dismissedProviderHealthBannerKeys.includes(activeProviderHealthBannerDismissalKey)
      ? null
      : activeProviderStatus;
  const voiceProviderTarget = useMemo(
    () =>
      resolveVoiceTranscriptionTarget({
        statuses: providerStatuses,
        providerInstances,
        selectedProvider,
        selectedProviderInstanceId,
      }),
    [providerInstances, providerStatuses, selectedProvider, selectedProviderInstanceId],
  );
  const voiceProviderStatus = voiceProviderTarget?.status ?? null;
  const refreshProviderStatuses = useRefreshProviderStatusesNow();
  const {
    prompt,
    composerImages,
    composerTerminalContexts,
    composerSkills,
    composerMentions,
    nonPersistedComposerImageIds,
    durablyPersistedComposerImageIds,
    promptRef,
    composerCursor,
    setComposerCursor,
    composerTrigger,
    setComposerTrigger,
    composerEditorRef,
    setPrompt,
    discardPromptHistoryNavigationForComposerMutation,
    addComposerImagesToDraft,
    insertComposerDraftTerminalContext,
    addComposerDraftPastedTexts,
  } = draftState;

  const composerReferences = useComposerReferences({
    threadId,
    selectedProvider,
    prompt,
    composerSkills,
    composerMentions,
  });
  const { selectedComposerSkills, selectedComposerMentions } = composerReferences;

  const localFolderBrowseRootPath = getLocalFolderBrowseRootPath(
    serverConfigQuery.data?.homeDir ?? null,
    isMacNavigatorPlatform(),
  );
  const [isContextWindowMeterOpen, setIsContextWindowMeterOpen] = useState(false);
  const {
    mentionTriggerQuery,
    isLocalFolderBrowserOpen,
    providerPlugins,
    providerNativeCommands,
    providerArtifacts,
    providerSkills,
    workspaceEntries,
    effectiveComposerTrigger,
    effectiveComposerTriggerKind,
    supportsTextNativeReviewCommand,
    isComposerMenuLoading,
    canCompactThread,
    isNativeCommandDiscoveryPending,
  } = useComposerDiscovery({
    threadId,
    selectedProvider,
    selectedProviderInstanceId,
    composerTrigger,
    composerCommandPicker,
    providerModelDiscoveryCwd,
    providerOptionsForDispatch,
    gitCwd,
    piAgentDir: settings.piAgentDir,
    ompAgentDir: settings.ompAgentDir,
    discoverNativeCompaction:
      selectedProvider === "claudeAgent" &&
      (isContextWindowMeterOpen || activeThread?.claudeCacheReview != null),
  });
  const canRequestNativeClaudeCompaction =
    selectedProvider === "claudeAgent" &&
    hasProviderNativeSlashCommand(
      "claudeAgent",
      providerNativeCommands.map((command) => command.name),
      "compact",
    );
  const claudeCompactDisabledReason = !canRequestNativeClaudeCompaction
    ? isNativeCommandDiscoveryPending
      ? "Checking Claude's available commands..."
      : "Compaction is unavailable for this Claude session."
    : hasLiveTurn || isConnecting || (activeBackgroundTasks?.activeCount ?? 0) > 0
      ? "Wait for Claude and its background tasks to finish."
      : activePendingApproval || pendingUserInputs.length > 0
        ? "Resolve the pending request before compacting."
        : null;
  const standaloneClaudeCompactDisabledReason =
    activeThread?.claudeCacheReview != null
      ? "Choose how to resume the held message above."
      : isWorking
        ? "Wait for Claude to finish before compacting."
        : claudeCompactDisabledReason;
  const { compact: onCompactClaudeContext, isSubmitting: isRequestingClaudeCompaction } =
    useClaudeContextCompaction({
      threadId,
      disabledReason: standaloneClaudeCompactDisabledReason,
      onBegin: localDispatchState.beginLocalDispatch,
      onAccepted: localDispatchState.armLocalDispatchAckFallback,
      onFailure: localDispatchState.resetLocalDispatch,
    });
  const cacheReviewMessageId = activeThread?.claudeCacheReview?.messageId;
  const cacheReviewMessage = cacheReviewMessageId
    ? activeThread?.messages.find((entry) => entry.id === cacheReviewMessageId)
    : undefined;
  const cacheReviewIsCompactionRequest = /^\/compact(?:\s|$)/u.test(
    cacheReviewMessage?.text.trim() ?? "",
  );
  const onRespondToClaudeCacheReview = useCallback(
    async (review: PendingClaudeCacheReview, decision: ClaudeCacheReviewDecision) => {
      const api = readNativeApi();
      if (!api) throw new Error("Reconnect before choosing how to resume.");
      await api.orchestration.dispatchCommand({
        type: "thread.claude-cache.respond",
        commandId: newCommandId(),
        threadId,
        messageId: review.messageId,
        reviewId: review.reviewId,
        decision: decision === "never" ? "continue" : decision,
        createdAt: new Date().toISOString(),
      });
      if (decision === "never") updateSettings({ claudeConfirmColdCacheResume: false });
    },
    [threadId, updateSettings],
  );
  const activeProjectCwd = activeProject?.cwd ?? null;
  const activeThreadBranch = activeThread?.branch;
  const branchesData = branchesQueryData?.branches;
  const activeRootBranch = useMemo(
    () =>
      resolveComposerSlashRootBranch({
        branches: branchesData,
        activeProjectCwd: activeProjectCwd ?? undefined,
        activeThreadBranch,
      }),
    [activeProjectCwd, activeThreadBranch, branchesData],
  );
  const gitStatus = gitStatusQueryData;
  const gitBranches = branchesQueryData?.branches;
  const currentActiveGitBranch = useMemo(() => {
    if (gitStatus !== undefined) {
      return gitStatus.branch;
    }

    return (
      gitBranches?.find(
        (branch) =>
          branch.current === true &&
          (branch.worktreePath === null ||
            branch.worktreePath === undefined ||
            branch.worktreePath === activeProjectCwd),
      )?.name ?? null
    );
  }, [activeProjectCwd, gitBranches, gitStatus]);
  const settledThreadBranchMismatch = resolveSettledThreadBranchMismatch({
    isSettled:
      activeThread?.settledAt != null &&
      settledThreadBranchWarningDismissedThreadId !== activeThread.id,
    isLocalWorkspace: !isGroupContainer && resolvedThreadWorktreePath === null,
    threadBranch: settledThreadBranchAtActivation,
    currentBranch: currentActiveGitBranch,
  });

  const selectedModelCaps = useMemo(
    () => getModelCapabilities(selectedProvider, selectedModel),
    [selectedModel, selectedProvider],
  );
  const supportsFastSlashCommand = selectedModelCaps.supportsFastMode;
  const currentProviderModelOptions = composerModelOptions?.[selectedProvider];
  const { isEffortPreviewOpen, cycleEffort, dismissEffortPreview } = useComposerEffortCycle({
    threadId,
    provider: selectedProvider,
    providerInstanceId: selectedProviderInstanceId,
    model: selectedModel,
    runtimeModel: selectedRuntimeModel,
    modelOptions: currentProviderModelOptions,
    prompt,
  });
  const handleModelPickerOpenChange = useCallback(
    (open: boolean) => {
      dismissEffortPreview();
      setIsModelPickerOpen(open);
      if (open) {
        setIsTraitsPickerOpen(false);
      }
    },
    [dismissEffortPreview, setIsModelPickerOpen, setIsTraitsPickerOpen],
  );
  const handleOpenRecoveryModelPicker = useCallback(
    () => handleModelPickerOpenChange(true),
    [handleModelPickerOpenChange],
  );
  const handleTraitsPickerOpenChange = useCallback(
    (open: boolean) => {
      dismissEffortPreview();
      setIsTraitsPickerOpen(open);
      if (open) {
        setIsModelPickerOpen(false);
      }
    },
    [dismissEffortPreview, setIsModelPickerOpen, setIsTraitsPickerOpen],
  );
  const fastModeEnabled =
    supportsFastSlashCommand &&
    (currentProviderModelOptions as { fastMode?: boolean } | undefined)?.fastMode === true;
  const composerPromptWithoutActiveSlashTrigger =
    composerTrigger?.kind === "slash-command"
      ? stripComposerTriggerText(prompt, composerTrigger)
      : prompt;
  const canOfferReviewCommand =
    (branchesQueryData?.isRepo ?? true) &&
    canOfferReviewSlashCommand({
      prompt: composerPromptWithoutActiveSlashTrigger,
      imageCount: composerImages.length,
      terminalContextCount: composerTerminalContexts.length,
      selectedSkillCount: selectedComposerSkills.length,
      selectedMentionCount: selectedComposerMentions.length,
    });
  const canOfferForkCommand =
    isServerThread &&
    activeThread !== undefined &&
    canOfferForkSlashCommand({
      prompt: composerPromptWithoutActiveSlashTrigger,
      imageCount: composerImages.length,
      terminalContextCount: composerTerminalContexts.length,
      selectedSkillCount: selectedComposerSkills.length,
      selectedMentionCount: selectedComposerMentions.length,
      interactionMode,
    });
  const sideSlashCommandContext = {
    imageCount: composerImages.length,
    terminalContextCount: composerTerminalContexts.length,
    selectedSkillCount: selectedComposerSkills.length,
    selectedMentionCount: selectedComposerMentions.length,
    interactionMode,
    isSidechat: activeThread ? isSidechatThread(activeThread) : false,
  } as const;
  const canExecuteSideCommand =
    isServerThread &&
    activeThread !== undefined &&
    canExecuteSideSlashCommand(sideSlashCommandContext);
  const canOfferSideCommand =
    isServerThread &&
    activeThread !== undefined &&
    canOfferSideSlashCommand({
      prompt: composerPromptWithoutActiveSlashTrigger,
      ...sideSlashCommandContext,
    });
  // Export is hidden while running so archives cannot capture a partial response; same predicate as the server's 409 guard.
  const canOfferExportCommand =
    isServerThread &&
    activeThread !== undefined &&
    threadExportBlockedReason(activeThread) === null;
  const canOfferDesignCommand = designCanvasAccess !== "pending" && !hideHeader;
  const canOfferSwarmCommand =
    SWARMS_ON && !hideHeader && !isContainerLandingProject && activeProject?.kind === "project";
  const connectorsMentionable =
    MCP_CONNECTORS_ON && providerSupportsMcpConnectors(selectedProvider);
  const connectorsQuery = useQuery({
    ...mcpConnectorsQueryOptions(),
    enabled: connectorsMentionable,
  });
  const connectorsQueryData = connectorsQuery.data;
  const mentionableConnectors = useMemo(
    () =>
      connectorsMentionable
        ? (connectorsQueryData ?? []).filter((connector) => connector.status === "connected")
        : [],
    [connectorsMentionable, connectorsQueryData],
  );
  // A sidebar update can touch thousands of mention candidates; subscribe only while the @ menu needs them.
  const mentionMenuActive = effectiveComposerTriggerKind === "mention";
  const composerThreadSummaries = useStore(
    useMemo(
      () =>
        mentionMenuActive ? createComposerThreadMentionSourcesSelector() : selectNoThreadSources,
      [mentionMenuActive],
    ),
  );
  const composerMates = useMatesStore((state) =>
    mentionMenuActive && state.status === "ready" ? state.data.mates : null,
  );
  const activeThreadSession = activeThread?.session;
  const normalComposerMenuItems = useComposerCommandMenuItems({
    composerTrigger: effectiveComposerTrigger,
    provider: selectedProvider,
    providerPlugins,
    providerNativeCommands,
    providerSkills,
    workspaceEntries,
    searchableModelOptions,
    supportsFastSlashCommand,
    canOfferCompactCommand:
      canCompactThread &&
      isServerThread &&
      activeThreadSession !== null &&
      activeThreadSession?.status !== "closed",
    canOfferReviewCommand,
    canOfferForkCommand,
    canOfferSideCommand,
    canOfferExportCommand,
    canOfferDesignCommand,
    canOfferSwarmCommand,
    providerArtifacts,
    dynamicAgents,
    threadMentionSources: {
      threads: composerThreadSummaries ?? EMPTY_THREAD_SOURCES,
      projects: threadProjects,
      currentThreadId: threadId,
    },
    connectors: mentionableConnectors,
    mates: composerMates,
  });
  const activeThreadEnvMode = activeThread?.envMode;
  const activeThreadWorktreePathForFork = activeThread?.worktreePath;
  const composerMenuItems = useMemo(() => {
    if (composerCommandPicker === "fork-target") {
      return [
        {
          id: "fork-target:worktree",
          type: "fork-target" as const,
          target: "worktree" as const,
          label: FORK_THREAD_TARGET_LABELS.worktree,
          description: t("chat:continueInANewWorktree"),
        },
        {
          id: "fork-target:local",
          type: "fork-target" as const,
          target: "local" as const,
          label: FORK_THREAD_TARGET_LABELS.local,
          description:
            activeThreadWorktreePathForFork || activeThreadEnvMode === "worktree"
              ? t("chat:continueInThisLocalWorktree")
              : t("chat:continueInTheCurrentLocalThread"),
        },
      ];
    }
    if (composerCommandPicker === "review-target") {
      return [
        {
          id: "review-target:changes",
          type: "review-target" as const,
          target: "changes" as const,
          label: t("chat:reviewUncommittedChanges"),
          description: t("chat:reviewLocalUncommittedChanges"),
        },
        {
          id: "review-target:base-branch",
          type: "review-target" as const,
          target: "base-branch" as const,
          label: t("chat:reviewAgainstBaseBranch"),
          description: t("chat:reviewTheCurrentBranchDiffAgainstItsBase"),
        },
      ];
    }

    return normalComposerMenuItems;
  }, [
    activeThreadEnvMode,
    activeThreadWorktreePathForFork,
    composerCommandPicker,
    normalComposerMenuItems,
    t,
  ]);
  const composerMenuOpen = Boolean(composerTrigger || composerCommandPicker);
  const composerExtrasPanelOpen = isComposerExtrasPanelOpen && !composerMenuOpen;
  const composerOverlayOpen = composerMenuOpen || composerExtrasPanelOpen;
  const activeComposerMenuItem = useMemo(
    () =>
      composerMenuItems.find((item) => item.id === composerHighlightedItemId) ??
      composerMenuItems[0] ??
      null,
    [composerHighlightedItemId, composerMenuItems],
  );
  const resolvedComposerHighlightedItemId = useMemo(
    () =>
      resolveComposerHighlightedItemId({
        menuOpen: composerMenuOpen,
        highlightedItemId: composerHighlightedItemId,
        items: composerMenuItems,
      }),
    [composerHighlightedItemId, composerMenuItems, composerMenuOpen],
  );
  if (resolvedComposerHighlightedItemId !== composerHighlightedItemId) {
    setComposerHighlightedItemId(resolvedComposerHighlightedItemId);
  }
  const nonPersistedComposerImageIdSet = useMemo(() => {
    const durableBlobIds = new Set(
      durablyPersistedComposerImageIds
        .filter((attachment) => Boolean(attachment.blobKey))
        .map((attachment) => attachment.id),
    );
    return new Set(nonPersistedComposerImageIds.filter((id) => !durableBlobIds.has(id)));
  }, [durablyPersistedComposerImageIds, nonPersistedComposerImageIds]);

  const setThreadError = useCallback(
    (targetThreadId: ThreadId | null, error: string | null) => {
      if (!targetThreadId) return;
      if (getThreadFromState(useStore.getState(), targetThreadId)) {
        setStoreThreadError(targetThreadId, error);
        return;
      }
      setLocalDraftErrorsByThreadId((existing) => {
        if ((existing[targetThreadId] ?? null) === error) {
          return existing;
        }
        return {
          ...existing,
          [targetThreadId]: error,
        };
      });
    },
    [setLocalDraftErrorsByThreadId, setStoreThreadError],
  );
  const composerImageAttachmentCount = useCallback(
    () =>
      effectiveComposerAttachmentCount(useComposerDraftStore.getState().draftsByThreadId[threadId]),
    [threadId],
  );
  const commitPreparedComposerImages = useCallback(
    (images: ComposerImageAttachment[]) => addComposerImagesToDraft(images),
    [addComposerImagesToDraft],
  );
  const setComposerImagePreparationError = useCallback(
    (error: string | null) => setThreadError(threadId, error),
    [setThreadError, threadId],
  );
  const {
    addImages: enqueueComposerImages,
    isPreparingImages: isPreparingComposerImages,
    pendingImageCount: pendingComposerImageCount,
    waitForPending: waitForPendingComposerImages,
  } = useComposerImageIntake({
    threadId,
    existingAttachmentCount: composerImageAttachmentCount,
    commitImages: commitPreparedComposerImages,
    onError: setComposerImagePreparationError,
  });

  const appendVoiceTranscriptToComposer = useCallback(
    (transcript: string) => {
      const nextPrompt = appendVoiceTranscriptToPrompt(promptRef.current, transcript);
      if (!nextPrompt) {
        return;
      }

      promptRef.current = nextPrompt;
      setPrompt(nextPrompt);
      setComposerCursor(collapseExpandedComposerCursor(nextPrompt, nextPrompt.length));
      setComposerTrigger(detectComposerTrigger(nextPrompt, nextPrompt.length));
      scheduleComposerFocus();
    },
    [promptRef, setComposerCursor, setComposerTrigger, scheduleComposerFocus, setPrompt],
  );
  const {
    isVoiceRecording,
    isVoiceStarting,
    isVoiceWaitingForAudio,
    isVoiceTranscribing,
    voiceWaveformLevels,
    voiceRecordingDurationLabel,
    showVoiceNotesControl,
    startComposerVoiceRecording,
    submitComposerVoiceRecording,
    cancelComposerVoiceRecording,
  } = useComposerVoiceController({
    activeProject,
    activeThreadId,
    threadId,
    selectedProvider,
    selectedProviderInstanceId,
    voiceProviderInstanceId: voiceProviderTarget?.instanceId ?? "codex",
    activeProviderStatus: voiceProviderStatus,
    pendingUserInputCount: pendingUserInputs.length,
    onTranscriptReady: appendVoiceTranscriptToComposer,
    refreshVoiceStatus: refreshProviderStatuses,
    actionArmDelayMs: VOICE_RECORDER_ACTION_ARM_DELAY_MS,
    failureCopy: {
      transcriptionFailedTitle: "Couldn't transcribe voice note",
    },
    onGuardWarning: warnVoiceGuard,
  });
  const [composerAutoSendRequest, setComposerAutoSendRequest] = useState(0);
  const voiceEnterBehavior = settings.voiceEnterBehavior;
  const finishComposerVoiceRecordingFromEnter = useCallback(() => {
    const autoSend = voiceEnterBehavior === "send";
    const promptBeforeTranscript = promptRef.current;
    void submitComposerVoiceRecording().then((transcribed) => {
      if (autoSend && transcribed && promptRef.current !== promptBeforeTranscript) {
        setComposerAutoSendRequest((current) => current + 1);
      }
    });
  }, [promptRef, voiceEnterBehavior, submitComposerVoiceRecording]);

  const addTerminalContextToDraft = useCallback(
    (selection: TerminalContextSelection) => {
      if (!activeThreadId) {
        return;
      }
      discardPromptHistoryNavigationForComposerMutation();
      const snapshot = composerEditorRef.current?.readSnapshot() ?? {
        value: promptRef.current,
        cursor: composerCursor,
        expandedCursor: expandCollapsedComposerCursor(promptRef.current, composerCursor),
        selectionCollapsed: true,
        terminalContextIds: composerTerminalContexts.map((context) => context.id),
      };
      const insertion = insertInlineTerminalContextPlaceholder(
        snapshot.value,
        snapshot.expandedCursor,
      );
      const nextCollapsedCursor = collapseExpandedComposerCursor(
        insertion.prompt,
        insertion.cursor,
      );
      const inserted = insertComposerDraftTerminalContext(
        activeThreadId,
        insertion.prompt,
        {
          id: randomUUID(),
          threadId: activeThreadId,
          createdAt: new Date().toISOString(),
          ...selection,
        },
        insertion.contextIndex,
      );
      if (!inserted) {
        return;
      }
      promptRef.current = insertion.prompt;
      setComposerCursor(nextCollapsedCursor);
      setComposerTrigger(detectComposerTrigger(insertion.prompt, insertion.cursor));
      window.requestAnimationFrame(() => {
        composerEditorRef.current?.focusAt(nextCollapsedCursor);
      });
    },
    [
      promptRef,
      setComposerCursor,
      setComposerTrigger,
      composerEditorRef,
      activeThreadId,
      composerCursor,
      composerTerminalContexts,
      discardPromptHistoryNavigationForComposerMutation,
      insertComposerDraftTerminalContext,
    ],
  );
  const canAddTerminalContextToChat = activeThread !== undefined && shouldRenderChatPaneContent;
  const addTerminalContextToDraftRef = useRef(addTerminalContextToDraft);
  useLayoutEffect(() => {
    addTerminalContextToDraftRef.current = addTerminalContextToDraft;
  }, [addTerminalContextToDraftRef, addTerminalContextToDraft]);
  const addRegisteredTerminalContextToDraft = useCallback(
    (selection: TerminalContextSelection) => {
      addTerminalContextToDraftRef.current(selection);
    },
    [addTerminalContextToDraftRef],
  );
  useLayoutEffect(() => {
    if (!canAddTerminalContextToChat) {
      return;
    }
    return registerTerminalContextComposerTarget(paneScopeId, addRegisteredTerminalContextToDraft);
  }, [addRegisteredTerminalContextToDraft, canAddTerminalContextToChat, paneScopeId]);
  const addPastedTextToDraft = useCallback(
    (text: string) => {
      if (!activeThread) {
        return;
      }
      discardPromptHistoryNavigationForComposerMutation();
      addComposerDraftPastedTexts(activeThread.id, [
        createPastedTextDraft({
          id: randomUUID(),
          createdAt: new Date().toISOString(),
          text,
        }),
      ]);
    },
    [activeThread, addComposerDraftPastedTexts, discardPromptHistoryNavigationForComposerMutation],
  );

  const activeWorktreePath = isGroupContainer ? null : activeThread?.worktreePath;
  const envMode: DraftThreadEnvMode = isGroupContainer
    ? "local"
    : isServerThread
      ? resolveThreadEnvironmentMode({
          envMode: activeThread?.envMode,
          worktreePath: activeWorktreePath ?? null,
        })
      : (draftThread?.envMode ?? "local");
  const envState = resolveThreadWorkspaceState({
    envMode: resolvedThreadEnvMode,
    worktreePath: resolvedThreadWorktreePath,
  });

  // Assemble once so send callbacks depend on one value instead of six easy-to-forget ones (commit ca0e72f3e).
  const turnDispatchSettings = useMemo<TurnDispatchSettings>(
    () => ({
      modelSelection: selectedModelSelection,
      providerOptions: providerOptionsForDispatch,
      enableComputerControl,
      computerControlMode,
      computerControlGeneration,
      assistantDeliveryMode,
      runtimeMode,
      interactionMode,
      envMode,
    }),
    [
      assistantDeliveryMode,
      computerControlGeneration,
      computerControlMode,
      enableComputerControl,
      envMode,
      interactionMode,
      providerOptionsForDispatch,
      runtimeMode,
      selectedModelSelection,
    ],
  );

  return {
    activeContextWindow,
    activeCumulativeCostUsd,
    activeRateLimitStatus,
    enabledRateLimitStatus,
    activeRateLimitBannerDismissalKey,
    visibleActiveRateLimitStatus,
    rememberCustomBinaryPathForDispatch,
    providerStatuses,
    handoffTargets,
    sidechatTargetProviders,
    handoffActionLabel,
    activeProviderStatus,
    activeProviderHealthBannerDismissalKey,
    visibleActiveProviderStatus,
    refreshProviderStatuses,
    composerReferences,
    localFolderBrowseRootPath,
    isContextWindowMeterOpen,
    setIsContextWindowMeterOpen,
    mentionTriggerQuery,
    isLocalFolderBrowserOpen,
    providerNativeCommands,
    effectiveComposerTriggerKind,
    supportsTextNativeReviewCommand,
    isComposerMenuLoading,
    canCompactThread,
    canRequestNativeClaudeCompaction,
    claudeCompactDisabledReason,
    standaloneClaudeCompactDisabledReason,
    onCompactClaudeContext,
    isRequestingClaudeCompaction,
    cacheReviewIsCompactionRequest,
    onRespondToClaudeCacheReview,
    activeRootBranch,
    currentActiveGitBranch,
    settledThreadBranchMismatch,
    supportsFastSlashCommand,
    currentProviderModelOptions,
    isEffortPreviewOpen,
    cycleEffort,
    dismissEffortPreview,
    handleModelPickerOpenChange,
    handleOpenRecoveryModelPicker,
    handleTraitsPickerOpenChange,
    fastModeEnabled,
    canOfferExportCommand,
    canOfferDesignCommand,
    canOfferSwarmCommand,
    canExecuteSideCommand,
    composerMenuItems,
    composerMenuOpen,
    composerExtrasPanelOpen,
    composerOverlayOpen,
    activeComposerMenuItem,
    nonPersistedComposerImageIdSet,
    setThreadError,
    enqueueComposerImages,
    isPreparingComposerImages,
    pendingComposerImageCount,
    waitForPendingComposerImages,
    isVoiceRecording,
    isVoiceStarting,
    isVoiceWaitingForAudio,
    isVoiceTranscribing,
    voiceWaveformLevels,
    voiceRecordingDurationLabel,
    showVoiceNotesControl,
    startComposerVoiceRecording,
    submitComposerVoiceRecording,
    cancelComposerVoiceRecording,
    composerAutoSendRequest,
    setComposerAutoSendRequest,
    finishComposerVoiceRecordingFromEnter,
    addTerminalContextToDraft,
    canAddTerminalContextToChat,
    addPastedTextToDraft,
    envMode,
    envState,
    turnDispatchSettings,
  };
}
