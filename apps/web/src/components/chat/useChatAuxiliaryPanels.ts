import type {
  AutomationDefinition,
  EditorId,
  MessageId,
  ModelSelection,
  OrchestrationThreadActivity,
  PinnedMessage,
  ProjectAgentSummary,
  ProjectId,
  ProjectScript,
  ProviderInstanceId,
  ProviderKind,
  ProviderStartOptions,
  ResolvedKeybindingsConfig,
  ThreadId,
} from "@qooqi/contracts";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useComputerPreviewBudgetPx } from "~/hooks/useComputerPreviewBudgetPx";
import { useThreadRecap } from "~/hooks/useThreadRecap";
import { gitGithubRepositoryQueryOptions } from "~/lib/gitReactQuery";
import type { RateLimitStatus } from "~/lib/rateLimitStatus";
import { resolveAuxiliaryTextGenerationSelection } from "~/lib/textGenerationCapabilities";
import { automationsForThread } from "../../routes/-automations.shared";
import type { AppSettings, NewChatDefault } from "../../appSettings";
import {
  selectThreadComputerPreviewLayout,
  selectThreadComputerPreviewSession,
  useComputerPreviewStore,
} from "../../computerPreviewStore";
import { resolveDraftFallbackModelSelection } from "../../lib/draftFallbackModelSelection";
import type { RepoDiffTotals } from "../../hooks/useRepoDiffTotals";
import { selectRightDockState, useRightDockStore } from "../../rightDockStore";
import type { Project, Thread } from "../../types";
import { isMissingCheckpointBaselineActivity } from "../../workLog";
import {
  resolveDefaultEnvironmentPanelOpen,
  resolveEnvironmentPanelOpen,
  resolveEnvironmentPanelPreferenceUpdate,
  resolveEnvironmentPanelVisible,
} from "../ChatView.logic";
import { resolveProjectPanelEnabled } from "./auxiliary/auxiliaryPanel.logic";
import { useAuxiliarySurface } from "./auxiliary/useAuxiliarySurface";
import {
  ENVIRONMENT_DOCKED_CONTENT_INSET_PX,
  ENVIRONMENT_DOCKED_MIN_COLUMN_WIDTH_PX,
  type EnvironmentPanelProps,
} from "./environment/EnvironmentPanel";
import type { usePinnedMessageActions } from "./environment/usePinnedMessageActions";
import {
  createGroupAttentionCountSelector,
  type GroupNeedsAttentionGroup,
} from "./project/groupOverview.logic";
import type { useProjectInstructionsSource } from "./project/useProjectInstructionsSource";
import { useStore } from "../../store";

interface UseChatAuxiliaryPanelsInput {
  threadId: ThreadId;
  activeThread: Thread | undefined;
  activeThreadId: ThreadId | null;
  activeLatestTurnId: string | null;
  activeThreadIsSidechat: boolean;
  activeProject: Project | undefined;
  activeProjectId: ProjectId | null;
  activeProjectScripts: ProjectScript[] | undefined;
  lastInvokedScriptByProjectId: Record<string, string | undefined>;
  isLocalDraftThread: boolean;
  isGroupContainer: boolean;
  isMateHub: boolean;
  environmentEnabled: boolean;
  isCenteredEmptyLanding: boolean;
  isTerminalPrimarySurface: boolean;
  isTerminalEnvironmentContext: boolean;
  isMobileViewport: boolean;
  surfaceMode: "single" | "split";
  rightDockOpenProp: boolean | undefined;
  settings: AppSettings;
  updateSettings: (patch: Partial<AppSettings>) => void;
  newChatDefault: NewChatDefault;
  gitBranchSourceCwd: string | null;
  threadWorkspaceCwd: string | null;
  resolvedThreadWorkingDirectory: string | null;
  latestTurnSettled: boolean;
  threadActivities: OrchestrationThreadActivity[];
  selectedProvider: ProviderKind;
  selectedModelSelection: ModelSelection;
  providerOptionsForDispatch: ProviderStartOptions | undefined;
  quotaInstanceId: ProviderInstanceId | ProviderKind | undefined;
  enabledRateLimitStatus: RateLimitStatus | null;
  isGitRepo: boolean;
  showGitActions: boolean;
  resolvedDiffOpen: boolean;
  diffDisabledReason: string | null;
  repoDiffTotals: RepoDiffTotals;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  subagentRoster: EnvironmentPanelProps["subagentRoster"] | undefined;
  sourceThreadSidechats: ReadonlyArray<{
    id: ThreadId;
    title: string;
    sidechatExpiredAt?: string | null;
  }>;
  automationDefinitions: readonly AutomationDefinition[];
  pinnedMessages: ReadonlyArray<PinnedMessage>;
  pinnedMessageTextById: ReadonlyMap<MessageId, string>;
  threadNotes: string;
  projectInstructions: string;
  serverProjectInstructions: ReturnType<typeof useProjectInstructionsSource>;
  setProjectInstructions: (projectId: ProjectId, instructions: string) => void;
  viewModeAction: { label: string; active: boolean; onClick: () => void } | null;
  summariesByProjectId: ReadonlyMap<ProjectId, ProjectAgentSummary>;
  isCoordinatorConversation: boolean;
  hubMembers: Set<ThreadId>;
  handleCopyProjectInstructionsToNotes: () => void;
  onToggleDiff: () => void;
  onOpenAutomation: (automationId: string) => void;
  openBrowserUrl: (url: string) => void;
  openHubThread: (threadId: ThreadId) => Promise<void>;
  handleJumpToPinnedMessage: (messageId: MessageId) => void;
  handleTogglePinnedMessageDone: ReturnType<
    typeof usePinnedMessageActions
  >["handleTogglePinnedMessageDone"];
  handleUnpinMessage: ReturnType<typeof usePinnedMessageActions>["handleUnpinMessage"];
  handleRenamePinnedMessage: ReturnType<
    typeof usePinnedMessageActions
  >["handleRenamePinnedMessage"];
  handleNotesChange: ReturnType<typeof usePinnedMessageActions>["handleNotesChange"];
  onRunProjectScriptFromHeader: (script: ProjectScript) => void;
  saveProjectScript: EnvironmentPanelProps["projectActions"] extends
    | { onAddScript: infer F }
    | undefined
    ? F
    : never;
  updateProjectScript: EnvironmentPanelProps["projectActions"] extends
    | { onUpdateScript: infer F }
    | undefined
    ? F
    : never;
  deleteProjectScript: EnvironmentPanelProps["projectActions"] extends
    | { onDeleteScript: infer F }
    | undefined
    ? F
    : never;
  onRegisterCommitAndPushTrigger: (trigger: (() => void) | null) => void;
}

export function useChatAuxiliaryPanels({
  threadId,
  activeThread,
  activeThreadIsSidechat,
  activeLatestTurnId,
  activeProject,
  activeProjectId,
  activeProjectScripts,
  lastInvokedScriptByProjectId: _lastInvokedScriptByProjectId,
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
  enabledRateLimitStatus,
  isGitRepo,
  showGitActions,
  resolvedDiffOpen,
  diffDisabledReason,
  repoDiffTotals,
  keybindings,
  availableEditors,
  subagentRoster,
  sourceThreadSidechats,
  automationDefinitions,
  pinnedMessages,
  pinnedMessageTextById,
  threadNotes,
  projectInstructions,
  serverProjectInstructions,
  setProjectInstructions,
  viewModeAction,
  summariesByProjectId,
  isCoordinatorConversation,
  hubMembers,
  handleCopyProjectInstructionsToNotes,
  onToggleDiff,
  onOpenAutomation,
  openBrowserUrl,
  openHubThread,
  handleJumpToPinnedMessage,
  handleTogglePinnedMessageDone,
  handleUnpinMessage,
  handleRenamePinnedMessage,
  handleNotesChange,
  onRunProjectScriptFromHeader,
  saveProjectScript,
  updateProjectScript,
  deleteProjectScript,
  onRegisterCommitAndPushTrigger,
}: UseChatAuxiliaryPanelsInput) {
  // The terminal's panel toggle mirrors the right dock's collapse control: it shows
  // or hides the side panel only when this thread already has a pane to show.
  const storedRightDockOpen = useRightDockStore(
    (store) => selectRightDockState(threadId)(store).open,
  );
  const rightDockOpen = rightDockOpenProp ?? storedRightDockOpen;
  const [mainContentElement, setMainContentElement] = useState<HTMLDivElement | null>(null);
  const [isNarrowChatColumn, setIsNarrowChatColumn] = useState(false);
  useLayoutEffect(() => {
    if (!mainContentElement) return;
    const update = () => {
      const width = mainContentElement.clientWidth;
      setIsNarrowChatColumn(width > 0 && width < ENVIRONMENT_DOCKED_MIN_COLUMN_WIDTH_PX);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(mainContentElement);
    return () => observer.disconnect();
  }, [mainContentElement]);
  const isConstrainedChatLayout =
    isTerminalEnvironmentContext || isMobileViewport || rightDockOpen || surfaceMode === "split";
  const environmentUsesFloatingOverlay = isConstrainedChatLayout || isNarrowChatColumn;
  const environmentDefaultOpen = resolveDefaultEnvironmentPanelOpen({
    environmentEnabled,
    isCenteredEmptyLanding,
    isTerminalPrimarySurface,
    isConstrainedChatLayout,
    settingsDefaultOpen: settings.environmentPanelDefaultOpen,
  });
  const [environmentPanelPreferenceOpen, setEnvironmentPanelPreferenceOpen] = useState<
    boolean | null
  >(null);
  const updateEnvironmentPanelPreference = useCallback(
    (open: boolean, persist: boolean) => {
      const update = resolveEnvironmentPanelPreferenceUpdate({ open, persist });
      setEnvironmentPanelPreferenceOpen(update.userPreferenceOpen);
      if (update.settingsDefaultOpen !== null) {
        updateSettings({ environmentPanelDefaultOpen: update.settingsDefaultOpen });
      }
    },
    // The setter is stable, but React Compiler infers it as a dependency and refuses to compile when the hand-written array omits it.
    [setEnvironmentPanelPreferenceOpen, updateSettings],
  );
  const setEnvironmentPanelOpenPreference = useCallback(
    (open: boolean) => updateEnvironmentPanelPreference(open, true),
    [updateEnvironmentPanelPreference],
  );
  const closeEnvironmentPanelAfterAction = useCallback(
    () => updateEnvironmentPanelPreference(false, false),
    [updateEnvironmentPanelPreference],
  );
  const environmentPanelOpen = resolveEnvironmentPanelOpen({
    defaultOpen: environmentDefaultOpen,
    userPreferenceOpen: environmentPanelPreferenceOpen,
  });
  const environmentPanelVisible = resolveEnvironmentPanelVisible({
    environmentEnabled,
    environmentPanelOpen,
  });
  const projectPanelEnabled = resolveProjectPanelEnabled({
    environmentEnabled,
    isGroupContainer: isGroupContainer && !isMateHub,
  });
  const { auxiliarySurface, chooseAuxiliarySurface, setGroupPanelClosed } = useAuxiliarySurface({
    projectId: activeProjectId,
    projectPanelEnabled,
    environmentPanelVisible,
  });
  const setEnvironmentFromAuxiliary = useCallback(
    (open: boolean) => {
      chooseAuxiliarySurface(open ? "environment" : null);
      setEnvironmentPanelOpenPreference(open);
    },
    [chooseAuxiliarySurface, setEnvironmentPanelOpenPreference],
  );
  const setProjectFromAuxiliary = useCallback(
    (open: boolean) => {
      chooseAuxiliarySurface(open ? "project" : null);
      setGroupPanelClosed(!open);
      if (open) {
        closeEnvironmentPanelAfterAction();
      }
    },
    [chooseAuxiliarySurface, setGroupPanelClosed, closeEnvironmentPanelAfterAction],
  );
  const libraryReturnHub = useRef<ProjectId | null>(null);
  const [activityVisit, setActivityVisit] = useState(0);
  const setLibraryFromAuxiliary = useCallback(
    (open: boolean) => {
      chooseAuxiliarySurface(open ? "library" : null);
      if (open) {
        closeEnvironmentPanelAfterAction();
      }
    },
    [chooseAuxiliarySurface, closeEnvironmentPanelAfterAction],
  );
  const githubRepositoryQuery = useQuery(
    gitGithubRepositoryQueryOptions(gitBranchSourceCwd, environmentPanelVisible),
  );
  const threadRecap = useThreadRecap({
    thread: activeThread,
    cwd: threadWorkspaceCwd,
    enabled: environmentPanelVisible,
    latestTurnSettled,
    codexHomePath: settings.codexHomePath || null,
    providerOptions: providerOptionsForDispatch ?? null,
    textGenerationModelSelection: resolveAuxiliaryTextGenerationSelection({
      provider: selectedProvider,
      modelSelection: selectedModelSelection,
    }),
  });

  const previewSession = useComputerPreviewStore(selectThreadComputerPreviewSession(threadId));
  const previewLayout = useComputerPreviewStore(selectThreadComputerPreviewLayout(threadId));
  const projectPanelVisible = projectPanelEnabled && auxiliarySurface === "project";
  const libraryPanelVisible = projectPanelEnabled && auxiliarySurface === "library";
  const [hasOpenedLibrary, setHasOpenedLibrary] = useState(false);
  if (libraryPanelVisible && !hasOpenedLibrary) setHasOpenedLibrary(true);
  const environmentPanelVisibleEffective =
    environmentPanelVisible && auxiliarySurface !== "project" && auxiliarySurface !== "library";
  const environmentAppliesContentInset =
    (environmentPanelVisibleEffective || projectPanelVisible || libraryPanelVisible) &&
    !environmentUsesFloatingOverlay;
  const environmentOverlayVariant: "docked" | "floating" = environmentUsesFloatingOverlay
    ? "floating"
    : "docked";
  const environmentInsetPx = environmentAppliesContentInset
    ? ENVIRONMENT_DOCKED_CONTENT_INSET_PX
    : 0;
  const previewBudgetPx = useComputerPreviewBudgetPx({
    column: mainContentElement,
    environmentInsetPx,
    size: settings.computerPreviewSize === "large" ? "large" : "compact",
  });

  // Only built when the Group panel applies; no manual useMemo, the compiler owns this scope (see chatHotPath.compiler.test.ts).
  const projectPanelGroup: GroupNeedsAttentionGroup | undefined =
    projectPanelEnabled && activeProject
      ? {
          projectId: activeProject.id,
          coordinatorThreadId:
            summariesByProjectId.get(activeProject.id)?.coordinatorThreadId ?? null,
          memberThreadIds: isCoordinatorConversation
            ? hubMembers
            : new Set(summariesByProjectId.get(activeProject.id)?.memberThreadIds ?? []),
          needsYouThreadIds: new Set(
            summariesByProjectId.get(activeProject.id)?.needsYouThreadIds ?? [],
          ),
        }
      : undefined;
  const attentionCount = useStore(createGroupAttentionCountSelector(projectPanelGroup));
  const activeProjectDefaultModelSelection = activeProject?.defaultModelSelection;
  const groupPanelDefaultModelSelection = useMemo<ModelSelection>(
    () =>
      resolveDraftFallbackModelSelection({
        projectDefault: activeProjectDefaultModelSelection,
        newChatDefault,
      }),
    [activeProjectDefaultModelSelection, newChatDefault],
  );

  const threadAutomationItems = activeThread
    ? automationsForThread(automationDefinitions, activeThread.id).map((definition) => ({
        definition,
      }))
    : [];

  // Read from the two inputs, not the thread object, so the list keeps its identity while the thread streams.
  const environmentSidechats = activeThreadIsSidechat
    ? null
    : sourceThreadSidechats.map((sidechat) => ({
        id: sidechat.id,
        title: sidechat.title,
        expiredAt: sidechat.sidechatExpiredAt ?? null,
      }));
  const environmentPanelBaseProps: Omit<
    EnvironmentPanelProps,
    "open" | "variant" | "branchToolbar"
  > = {
    gitCwd: threadWorkspaceCwd,
    openInTarget: threadWorkspaceCwd,
    githubRepository: githubRepositoryQuery.data?.repository ?? null,
    githubRepositories: githubRepositoryQuery.data?.repositories ?? [],
    isGitRepo,
    keybindings,
    availableEditors,
    activeThreadId: activeThread?.id ?? threadId,
    activeProvider:
      activeThread?.session?.provider ?? activeThread?.modelSelection.provider ?? selectedProvider,
    activeProviderInstanceId: quotaInstanceId,
    rateLimitStatus: enabledRateLimitStatus,
    checkpointBaselineUnavailable:
      environmentEnabled &&
      Boolean(activeLatestTurnId) &&
      ((activeThread?.turnDiffSummaries.some(
        (summary) => summary.turnId === activeLatestTurnId && summary.status === "missing",
      ) ??
        false) ||
        threadActivities.some((activity) => {
          if (!isMissingCheckpointBaselineActivity(activity)) return false;
          if (activity.turnId === activeLatestTurnId) return true;
          const payload = activity.payload;
          return (
            activity.turnId === null &&
            payload !== null &&
            typeof payload === "object" &&
            "messageId" in payload &&
            (activeThread?.messages.some(
              (message) =>
                message.id === payload.messageId && message.turnId === activeLatestTurnId,
            ) ??
              false)
          );
        })),
    isGroupChat: isGroupContainer,
    groupFolderPath: isGroupContainer ? resolvedThreadWorkingDirectory : null,
    showGitActions,
    diffOpen: resolvedDiffOpen,
    threadAutomations: threadAutomationItems,
    sidechats: environmentSidechats,
    subagentRoster: subagentRoster ?? null,
    diffDisabledReason,
    diffTotals: repoDiffTotals,
    recap: threadRecap,
    pinnedMessages,
    pinnedMessageTextById,
    notes: threadNotes,
    activeProjectId,
    projectInstructions,
    canCopyProjectInstructionsToNotes: !isLocalDraftThread,
    onProjectInstructionsChange: serverProjectInstructions.serverBacked
      ? serverProjectInstructions.onChange
      : setProjectInstructions,
    onCopyProjectInstructionsToNotes: handleCopyProjectInstructionsToNotes,
    onToggleDiff,
    onOpenAutomation: (definition: AutomationDefinition) => onOpenAutomation(definition.id),
    onOpenGithubRepository: openBrowserUrl,
    onOpenThread: openHubThread,
    onJumpToPinnedMessage: handleJumpToPinnedMessage,
    onTogglePinnedMessageDone: handleTogglePinnedMessageDone,
    onUnpinMessage: handleUnpinMessage,
    onRenamePinnedMessage: handleRenamePinnedMessage,
    onNotesChange: handleNotesChange,
    onOpenEditorView: viewModeAction?.onClick ?? null,
    ...(activeProjectScripts !== undefined
      ? {
          projectActions: {
            scripts: activeProjectScripts,
            onRunScript: onRunProjectScriptFromHeader,
            onAddScript: saveProjectScript,
            onUpdateScript: updateProjectScript,
            onDeleteScript: deleteProjectScript,
          },
        }
      : {}),
    onClose: closeEnvironmentPanelAfterAction,
    onRegisterCommitAndPushTrigger,
  };
  const previewReservesInset =
    environmentOverlayVariant === "docked" &&
    settings.autoOpenComputerPane &&
    previewSession?.phase === "live" &&
    (previewLayout?.hasFrame === true || previewLayout?.hasVisibleStatus === true) &&
    previewLayout?.floating !== true;
  const previewInsetPx = previewReservesInset
    ? Math.min(previewLayout?.width ?? previewBudgetPx, previewBudgetPx) + 24
    : 0;
  const contentInsetRightPx =
    environmentInsetPx + previewInsetPx > 0 ? environmentInsetPx + previewInsetPx : undefined;
  const environmentHeaderState = environmentEnabled
    ? {
        open: environmentPanelVisibleEffective,
        attention: enabledRateLimitStatus !== null,
        onOpenChange: setEnvironmentFromAuxiliary,
      }
    : null;
  const projectHeaderState = projectPanelEnabled
    ? {
        open: projectPanelVisible,
        onOpenChange: (open: boolean) => {
          libraryReturnHub.current = null;
          if (open) setActivityVisit((visit) => visit + 1);
          setProjectFromAuxiliary(open);
        },
        attention: attentionCount > 0,
        attentionCount,
      }
    : null;
  const libraryHeaderState = projectPanelEnabled
    ? {
        open: libraryPanelVisible,
        onOpenChange: (open: boolean) => {
          libraryReturnHub.current = null;
          setLibraryFromAuxiliary(open);
        },
      }
    : null;

  return {
    rightDockOpen,
    setMainContentElement,
    environmentPanelPreferenceOpen,
    setEnvironmentPanelPreferenceOpen,
    closeEnvironmentPanelAfterAction,
    environmentPanelVisible,
    environmentPanelVisibleEffective,
    environmentOverlayVariant,
    projectPanelEnabled,
    projectPanelVisible,
    libraryPanelVisible,
    hasOpenedLibrary,
    libraryReturnHub,
    activityVisit,
    setProjectFromAuxiliary,
    setLibraryFromAuxiliary,
    previewSession,
    previewBudgetPx,
    groupPanelDefaultModelSelection,
    environmentPanelBaseProps,
    contentInsetRightPx,
    environmentHeaderState,
    projectHeaderState,
    libraryHeaderState,
  };
}
