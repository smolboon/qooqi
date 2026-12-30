import {
  CHECKPOINT_REVERT_FAILED_ACTIVITY_KIND,
  MessageId,
  type MessageId as MessageIdType,
  type ProjectId,
  type ProjectScript,
  type ThreadId,
  type TurnId,
} from "@qooqi/contracts";
import { isStandaloneSidechatThread } from "@qooqi/shared/sidechatThread";
import type { QueryClient } from "@tanstack/react-query";
import type { useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo, type Dispatch, type RefObject, type SetStateAction } from "react";
import { useTranslation } from "~/i18n";
import { gitGithubRepositoryQueryOptions } from "~/lib/gitReactQuery";
import { githubInboxListQueryOptions } from "~/lib/githubInboxQueryOptions";
import { openExternalLink } from "~/lib/linkChips";
import { parseGitHubItemUrl } from "~/lib/linkContextMenu";
import { newCommandId, newThreadId } from "~/lib/utils";
import { readNativeApi } from "~/nativeApi";
import type { AppSettings } from "../../appSettings";
import { resolveNewThreadRuntimeMode, type DraftThreadEnvMode } from "../../composerDraftStore";
import { useCreateProjectDialogStore } from "../../createProjectDialogStore";
import { stripDiffSearchParams } from "../../diffRouteSearch";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useThreadHandoff } from "../../hooks/useThreadHandoff";
import { useThreadUnblock } from "../../hooks/useThreadUnblock";
import { useThreadWorkspaceHandoff } from "../../hooks/useThreadWorkspaceHandoff";
import { useLatestProjectStore } from "../../latestProjectStore";
import { mergeProjectInstructionsIntoThreadNotes } from "../../projectInstructionsStore";
import { isOrdinarySpaceProject } from "../../lib/spaces";
import { resolveLatestProjectTargetIdWithFallback } from "../../lib/projectShortcutTargets";
import { waitForSidechatCreator } from "../../lib/sidechatCreatorRegistry";
import {
  ProviderHandoffBackgroundTasksError,
  type BlockedProviderHandoff,
  type ThreadHandoffTarget,
} from "../../lib/threadHandoff";
import { buildDraftThreadRenameCreateInput, dispatchThreadRename } from "../../lib/threadRename";
import { useRightDockStore } from "../../rightDockStore";
import { useSpacesUiStore } from "../../spacesUiStore";
import { useSplitViewStore } from "../../splitViewStore";
import { useStore } from "../../store";
import { createProjectLastActivityAtSelector } from "../../storeSelectors";
import { DEFAULT_INTERACTION_MODE, type Project, type Thread } from "../../types";
import { useWorkspacePathsStore } from "../../workspacePathsStore";
import type { PendingFileUndo, PullRequestDialogState } from "../ChatView.logic";
import { toastManager } from "../ui/toast";
import { MAX_DISMISSED_PROVIDER_HEALTH_BANNERS } from "./ChatView.shared";
import { usePinnedMessageActions } from "./environment/usePinnedMessageActions";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { projectIdForGitHubRepository } from "../githubInbox/githubInbox.logic";
import type { MessagesTimelineController } from "./MessagesTimeline";
import { useOpenSubagentThread } from "./useOpenSubagentThread";
import { useThreadErrorToast } from "./useThreadErrorToast";
import type { useChatComposerDraft } from "./useChatComposerDraft";
import type { useChatProjectScripts } from "./useChatProjectScripts";
import type { useChatTerminalController } from "./useChatTerminalController";
import type { useChatWorkLog } from "./useChatWorkLog";

function triggerThreadDetailSyncRetry(threadId: ThreadId) {
  void import("../../threadDetailSyncRetry")
    .then(({ retryThreadDetailSync }) => retryThreadDetailSync(threadId))
    .catch(() => undefined);
}

interface UseChatSecondaryActionsInput {
  threadId: ThreadId;
  activeThread: Thread | undefined;
  activeThreadId: ThreadId | null;
  activeProject: Project | undefined;
  activeProjectId: ProjectId | null;
  activeRootBranch: string | null;
  activeThreadAssociatedWorktree: ReturnType<
    typeof import("@qooqi/shared/threadWorkspace").deriveAssociatedWorktreeMetadata
  >;
  isServerThread: boolean;
  isLocalDraftThread: boolean;
  canCheckoutPullRequestIntoThread: boolean;
  hideHeader: boolean;
  isEditorRail: boolean;
  isMobileViewport: boolean;
  isMateChat: boolean;
  isCoordinatorConversation: boolean;
  diffOpen: boolean;
  browserOpen: boolean;
  diffEnvironmentPending: boolean;
  splitViewId: string | null;
  gitBranchSourceCwd: string | null;
  settings: AppSettings;
  navigate: ReturnType<typeof useNavigate>;
  queryClient: QueryClient;
  onToggleDiffPanel: (() => void) | undefined;
  onToggleBrowserPanel: (() => void) | undefined;
  onOpenBrowserUrl: ((url: string) => void) | undefined;
  onOpenTurnDiffPanel: ((turnId: TurnId, filePath?: string) => void) | undefined;
  onOpenLinkedThread: ((threadId: ThreadId) => void) | undefined;
  standaloneSidechatContext: Thread["sidechatContext"] | null;
  draftState: ReturnType<typeof useChatComposerDraft>;
  pinnedMessages: ReadonlyArray<NonNullable<Thread["pinnedMessages"]>[number]> | undefined;
  projectInstructions: string;
  threadNotes: string;
  isPendingSetupBubbleId: (messageId: MessageIdType) => boolean;
  timelineControllerRef: RefObject<MessagesTimelineController | null>;
  setPullRequestDialogState: Dispatch<
    SetStateAction<(PullRequestDialogState & { threadId: ThreadId }) | null>
  >;
  setComposerHighlightedItemId: Dispatch<SetStateAction<string | null>>;
  setExpandedImage: Dispatch<SetStateAction<ExpandedImagePreview | null>>;
  isRevertingCheckpoint: boolean;
  setIsRevertingCheckpoint: Dispatch<SetStateAction<boolean>>;
  setPendingFileUndo: Dispatch<SetStateAction<PendingFileUndo | null>>;
  hasLiveTurn: boolean;
  isSendBusy: boolean;
  isConnecting: boolean;
  setThreadError: (targetThreadId: ThreadId | null, error: string | null) => void;
  handoffDisabled: boolean;
  blockedProviderHandoff: BlockedProviderHandoff | null;
  scheduleComposerFocus: () => void;
  activeTurnLiveDiffState: { turnId: TurnId | null };
  revertTurnCountByUserMessageId: ReadonlyMap<MessageIdType, number>;
  hubApprovalThreadIds: ThreadId[];
  runningSubagentRunParentId: ThreadId | null;
  subagentRunLiveTurnId: TurnId | null;
  subagentRunThreads: ReturnType<typeof useChatWorkLog>["subagentRunThreads"];
  backgroundedSubagentToolUseIds: ReturnType<
    typeof useChatWorkLog
  >["backgroundedSubagentToolUseIds"];
  subagentTaskEnds: ReturnType<typeof useChatWorkLog>["subagentTaskEnds"];
  subagentRuntimeRetired: ReturnType<typeof useChatWorkLog>["subagentRuntimeRetired"];
  onStopSubagentStripItem: (
    item: Parameters<
      ReturnType<typeof import("./useSubagentRunControls").useSubagentRunControls>["stopSubagent"]
    >[0],
  ) => Promise<void>;
  onBackgroundSubagentStripItem: (
    item: Parameters<
      ReturnType<
        typeof import("./useSubagentRunControls").useSubagentRunControls
      >["backgroundSubagent"]
    >[0],
  ) => Promise<void>;
  handleNewThread: ReturnType<
    typeof import("../../hooks/useHandleNewThread").useHandleNewThread
  >["handleNewThread"];
  runProjectScript: ReturnType<typeof useChatProjectScripts>["runProjectScript"];
  terminalState: ReturnType<typeof useChatTerminalController>["terminalState"];
  setTerminalPresentationMode: ReturnType<
    typeof useChatTerminalController
  >["setTerminalPresentationMode"];
  setTerminalWorkspaceLayout: ReturnType<
    typeof useChatTerminalController
  >["setTerminalWorkspaceLayout"];
  setTerminalWorkspaceTab: ReturnType<typeof useChatTerminalController>["setTerminalWorkspaceTab"];
  requestTerminalFocus: () => void;
  closeTerminal: ReturnType<typeof useChatTerminalController>["closeTerminal"];
  storeOpenChatThreadPage: (threadId: ThreadId) => void;
  activeProviderHealthBannerDismissalKey: string | null;
  setDismissedProviderHealthBannerKeys: Dispatch<SetStateAction<ReadonlyArray<string>>>;
  activeRateLimitBannerDismissalKey: string | null;
  setDismissedRateLimitBannerKey: Dispatch<SetStateAction<string | null>>;
  t: ReturnType<typeof useTranslation>["t"];
}

export function useChatSecondaryActions({
  threadId,
  activeThread,
  activeThreadId,
  activeProject,
  activeProjectId,
  activeRootBranch,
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
  splitViewId,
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
  pinnedMessages,
  projectInstructions,
  threadNotes,
  isPendingSetupBubbleId,
  timelineControllerRef,
  setPullRequestDialogState,
  setComposerHighlightedItemId,
  setExpandedImage,
  isRevertingCheckpoint,
  setIsRevertingCheckpoint,
  setPendingFileUndo,
  hasLiveTurn,
  isSendBusy,
  isConnecting,
  setThreadError,
  handoffDisabled,
  blockedProviderHandoff,
  scheduleComposerFocus,
  activeTurnLiveDiffState,
  revertTurnCountByUserMessageId,
  hubApprovalThreadIds,
  runningSubagentRunParentId,
  subagentRunLiveTurnId,
  subagentRunThreads,
  backgroundedSubagentToolUseIds,
  subagentTaskEnds,
  subagentRuntimeRetired,
  onStopSubagentStripItem,
  onBackgroundSubagentStripItem,
  handleNewThread,
  runProjectScript,
  terminalState,
  setTerminalPresentationMode,
  setTerminalWorkspaceLayout,
  setTerminalWorkspaceTab,
  requestTerminalFocus,
  closeTerminal,
  storeOpenChatThreadPage,
  activeProviderHealthBannerDismissalKey,
  setDismissedProviderHealthBannerKeys,
  activeRateLimitBannerDismissalKey,
  setDismissedRateLimitBannerKey,
  t,
}: UseChatSecondaryActionsInput) {
  const {
    setDraftThreadContext,
    getDraftThreadByProjectId,
    getDraftThread,
    setProjectDraftThreadId,
    clearProjectDraftThreadId,
  } = draftState;
  const { continueThreadHandoff, createThreadHandoff } = useThreadHandoff();

  const openPullRequestDialog = useCallback(
    (reference?: string) => {
      if (!canCheckoutPullRequestIntoThread) {
        return;
      }
      setPullRequestDialogState({
        threadId,
        initialReference: reference ?? null,
        key: Date.now(),
      });
      setComposerHighlightedItemId(null);
    },
    [
      setComposerHighlightedItemId,
      setPullRequestDialogState,
      canCheckoutPullRequestIntoThread,
      threadId,
    ],
  );

  const closePullRequestDialog = useCallback(() => {
    setPullRequestDialogState(null);
  }, [setPullRequestDialogState]);

  const openOrReuseProjectDraftThread = useCallback(
    async (input: {
      branch: string;
      worktreePath: string | null;
      envMode: DraftThreadEnvMode;
      lastKnownPr?: Thread["lastKnownPr"];
    }) => {
      if (!activeProject) {
        throw new Error("No active project is available for this pull request.");
      }
      const draftThreadContext = {
        branch: input.branch,
        worktreePath: input.worktreePath,
        envMode: input.envMode,
        ...(input.lastKnownPr !== undefined ? { lastKnownPr: input.lastKnownPr } : {}),
      };
      const storedDraftThread = getDraftThreadByProjectId(activeProject.id);
      if (storedDraftThread) {
        setDraftThreadContext(storedDraftThread.threadId, draftThreadContext);
        setProjectDraftThreadId(activeProject.id, storedDraftThread.threadId, draftThreadContext);
        if (storedDraftThread.threadId !== threadId) {
          await navigate({
            to: "/$threadId",
            params: { threadId: storedDraftThread.threadId },
          });
        }
        return;
      }

      const activeDraftThread = getDraftThread(threadId);
      if (
        !isServerThread &&
        activeDraftThread?.projectId === activeProject.id &&
        activeDraftThread.entryPoint === "chat"
      ) {
        setDraftThreadContext(threadId, draftThreadContext);
        setProjectDraftThreadId(activeProject.id, threadId, draftThreadContext);
        return;
      }

      clearProjectDraftThreadId(activeProject.id);
      const nextThreadId = newThreadId();
      setProjectDraftThreadId(activeProject.id, nextThreadId, {
        ...draftThreadContext,
        createdAt: new Date().toISOString(),
        runtimeMode: resolveNewThreadRuntimeMode(),
        interactionMode: DEFAULT_INTERACTION_MODE,
      });
      await navigate({
        to: "/$threadId",
        params: { threadId: nextThreadId },
      });
    },
    [
      activeProject,
      clearProjectDraftThreadId,
      getDraftThread,
      getDraftThreadByProjectId,
      isServerThread,
      navigate,
      setDraftThreadContext,
      setProjectDraftThreadId,
      threadId,
    ],
  );

  const handlePreparedPullRequestThread = useCallback(
    async (input: {
      branch: string;
      worktreePath: string | null;
      pullRequest: NonNullable<Thread["lastKnownPr"]>;
    }) => {
      await openOrReuseProjectDraftThread({
        branch: input.branch,
        worktreePath: input.worktreePath,
        envMode: input.worktreePath ? "worktree" : "local",
        lastKnownPr: input.pullRequest,
      });
    },
    [openOrReuseProjectDraftThread],
  );

  const {
    handleTogglePinMessage,
    handleTogglePinnedMessageDone,
    handleUnpinMessage,
    handleRenamePinnedMessage,
    handleNotesChange,
  } = usePinnedMessageActions({ activeThreadId, pinnedMessages: pinnedMessages ?? [] });
  const handleTogglePinMessageGuarded = useCallback(
    (messageId: MessageId) => {
      if (isPendingSetupBubbleId(messageId)) {
        return;
      }
      handleTogglePinMessage(messageId);
    },
    [handleTogglePinMessage, isPendingSetupBubbleId],
  );
  // Stable identity: forwarded to memoized MessagesTimeline; an inline arrow would defeat memo() on every keystroke.
  const canPinMessage = useCallback(
    (messageId: MessageId) => !isPendingSetupBubbleId(messageId),
    [isPendingSetupBubbleId],
  );
  const handleCopyProjectInstructionsToNotes = useCallback(() => {
    if (!activeThreadId) {
      return;
    }
    const nextNotes = mergeProjectInstructionsIntoThreadNotes({
      threadNotes,
      projectInstructions,
    });
    if (nextNotes === threadNotes) {
      return;
    }
    void handleNotesChange(activeThreadId, nextNotes)
      .then(() => {
        toastManager.add({
          type: "success",
          title: t("chat:projectInstructionsAddedToNotepad"),
        });
      })
      .catch(() => {});
  }, [activeThreadId, handleNotesChange, projectInstructions, threadNotes, t]);
  const handleJumpToPinnedMessage = useCallback(
    (messageId: MessageId) => {
      timelineControllerRef.current?.scrollToMessage(messageId);
    },
    [timelineControllerRef],
  );

  const handleRetryThreadDetailSync = useCallback(() => {
    triggerThreadDetailSyncRetry(threadId);
  }, [threadId]);

  const onToggleDiff = useCallback(() => {
    if (diffEnvironmentPending && !diffOpen) {
      return;
    }
    if (onToggleDiffPanel) {
      onToggleDiffPanel();
      return;
    }
    void navigate({
      to: "/$threadId",
      params: { threadId },
      replace: true,
      search: (previous) => {
        const rest = stripDiffSearchParams(previous);
        return diffOpen
          ? { ...rest, panel: undefined, diff: undefined }
          : { ...rest, panel: "diff", diff: "1" };
      },
    });
  }, [diffEnvironmentPending, diffOpen, navigate, onToggleDiffPanel, threadId]);
  const onToggleBrowser = useCallback(() => {
    if (onToggleBrowserPanel) {
      onToggleBrowserPanel();
      return;
    }
    void navigate({
      to: "/$threadId",
      params: { threadId },
      replace: true,
      search: (previous) => {
        const rest = stripDiffSearchParams(previous);
        return browserOpen ? { ...rest, panel: undefined } : { ...rest, panel: "browser" };
      },
    });
  }, [browserOpen, navigate, onToggleBrowserPanel, threadId]);
  const openBrowserUrl = useCallback(
    (url: string) => {
      const api = readNativeApi();
      void api?.browser.open({ threadId, initialUrl: url }).catch((error) => {
        toastManager.add({
          type: "error",
          title: t("chat:couldNotOpenRepository"),
          description:
            error instanceof Error ? error.message : t("chat:theInAppBrowserCouldNotOpenGitHub"),
        });
      });
      if (onOpenBrowserUrl) {
        onOpenBrowserUrl(url);
        return;
      }
      void navigate({
        to: "/$threadId",
        params: { threadId },
        replace: true,
        search: (previous) => ({
          ...stripDiffSearchParams(previous),
          panel: "browser",
        }),
      });
    },
    [navigate, onOpenBrowserUrl, threadId, t],
  );
  const openRightDockPane = useRightDockStore((store) => store.openPane);
  const sidechatHostThreadId = hideHeader ? (activeThread?.sidechatSourceThreadId ?? null) : null;
  const opensPullRequestInCodeReview = hideHeader && standaloneSidechatContext !== null;
  const openLinkInBrowser = hideHeader ? openExternalLink : openBrowserUrl;
  const githubInboxSort = settings.githubInboxSort;
  const openGitHubItemLink = useCallback(
    (url: string) => {
      const item = parseGitHubItemUrl(url);
      if (!item) {
        openLinkInBrowser(url);
        return;
      }
      const { kind, repository, number } = item;
      // The chat's own folder first; then any project that holds the repository, the way the Pull
      // requests page maps them. A browser only when no project has it.
      const projectIdForItem = async (): Promise<ProjectId | null> => {
        if (activeProjectId) {
          const own = await queryClient
            .fetchQuery(gitGithubRepositoryQueryOptions(gitBranchSourceCwd))
            .catch(() => null);
          const ownHolds = own?.repositories.some(
            (candidate) => candidate.nameWithOwner.toLowerCase() === repository.toLowerCase(),
          );
          if (ownHolds) return activeProjectId;
        }
        const inbox = await queryClient
          .ensureQueryData(githubInboxListQueryOptions("open", githubInboxSort))
          .catch(() => null);
        return inbox ? projectIdForGitHubRepository(inbox, repository, activeProjectId) : null;
      };
      void projectIdForItem().then((projectId) => {
        if (!projectId) {
          openLinkInBrowser(url);
          return;
        }
        if (kind === "issue" || opensPullRequestInCodeReview) {
          void navigate({
            to: "/pull-requests",
            search: { kind, selectedProjectId: projectId, selectedRepo: repository, number },
          });
          return;
        }
        openRightDockPane(sidechatHostThreadId ?? threadId, {
          kind: "pullRequest",
          pullRequestProjectId: projectId,
          pullRequestRepository: repository,
          pullRequestNumber: number,
          pullRequestInitialTab: "summary",
        });
      });
    },
    [
      activeProjectId,
      gitBranchSourceCwd,
      githubInboxSort,
      navigate,
      openLinkInBrowser,
      openRightDockPane,
      opensPullRequestInCodeReview,
      queryClient,
      sidechatHostThreadId,
      threadId,
    ],
  );

  const stopActiveThreadSession = useCallback(async () => {
    const api = readNativeApi();
    if (
      !api ||
      !isServerThread ||
      !activeThread ||
      activeThread.session === null ||
      activeThread.session.status === "closed"
    ) {
      return;
    }

    await api.orchestration.dispatchCommand({
      type: "thread.session.stop",
      commandId: newCommandId(),
      threadId: activeThread.id,
      createdAt: new Date().toISOString(),
    });
  }, [activeThread, isServerThread]);
  const {
    handoffBusy,
    worktreeHandoffDialogOpen,
    setWorktreeHandoffDialogOpen,
    worktreeHandoffName,
    setWorktreeHandoffName,
    onHandoffToWorktree,
    onHandoffToLocal,
    confirmWorktreeHandoff,
  } = useThreadWorkspaceHandoff({
    activeProject,
    activeThread,
    activeRootBranch,
    activeThreadAssociatedWorktree,
    isServerThread,
    stopActiveThreadSession,
    runProjectScript,
  });

  const onRevertToTurnCount = useCallback(
    async (turnCount: number) => {
      const api = readNativeApi();
      if (!api || !activeThread || isRevertingCheckpoint) return;

      if (hasLiveTurn || isSendBusy || isConnecting) {
        setThreadError(activeThread.id, "Interrupt the current turn before reverting checkpoints.");
        return;
      }
      const confirmed = await api.dialogs.confirm(
        [
          `Revert this thread to checkpoint ${turnCount}?`,
          "This will discard newer messages and turn diffs in this thread.",
          "This action cannot be undone.",
        ].join("\n"),
      );
      if (!confirmed) {
        return;
      }

      setIsRevertingCheckpoint(true);
      setThreadError(activeThread.id, null);
      try {
        await api.orchestration.dispatchCommand({
          type: "thread.checkpoint.revert",
          commandId: newCommandId(),
          threadId: activeThread.id,
          turnCount,
          scope: "thread",
          createdAt: new Date().toISOString(),
        });
      } catch (err) {
        setThreadError(
          activeThread.id,
          err instanceof Error ? err.message : "Failed to revert thread state.",
        );
      }
      setIsRevertingCheckpoint(false);
    },
    [
      setIsRevertingCheckpoint,
      activeThread,
      hasLiveTurn,
      isConnecting,
      isRevertingCheckpoint,
      isSendBusy,
      setThreadError,
    ],
  );

  const onUndoTurnFiles = useCallback(
    async (turnCounts: readonly number[]) => {
      const api = readNativeApi();
      if (!api || !activeThread || isRevertingCheckpoint || turnCounts.length === 0) return;

      if (hasLiveTurn || isSendBusy || isConnecting) {
        setThreadError(activeThread.id, "Interrupt the current turn before undoing file changes.");
        return;
      }
      const confirmed = await api.dialogs.confirm(
        [
          "Undo the file changes shown in this card?",
          "Earlier file changes will remain available to undo.",
          "Messages and provider conversation history will be kept.",
          "This action cannot be undone.",
        ].join("\n"),
      );
      if (!confirmed) return;

      setIsRevertingCheckpoint(true);
      setThreadError(activeThread.id, null);
      // The server refuses to undo a turn while newer file changes are applied, so revert newest-first and stop at the first failure.
      const orderedTurnCounts = [...new Set(turnCounts)].toSorted((left, right) => right - left);
      const requestedAt = new Date().toISOString();
      setPendingFileUndo({
        threadId: activeThread.id,
        turnCounts: orderedTurnCounts,
        existingFailureActivityIds: activeThread.activities
          .filter((activity) => activity.kind === CHECKPOINT_REVERT_FAILED_ACTIVITY_KIND)
          .map((activity) => activity.id),
      });
      const dispatchReverts = async () => {
        for (const turnCount of orderedTurnCounts) {
          await api.orchestration.dispatchCommand({
            type: "thread.checkpoint.revert",
            commandId: newCommandId(),
            threadId: activeThread.id,
            turnCount,
            scope: "files",
            createdAt: requestedAt,
          });
        }
      };
      await dispatchReverts().catch((err: unknown) => {
        setPendingFileUndo(null);
        setIsRevertingCheckpoint(false);
        setThreadError(
          activeThread.id,
          err instanceof Error ? err.message : "Failed to undo file changes.",
        );
      });
    },
    [
      setIsRevertingCheckpoint,
      setPendingFileUndo,
      activeThread,
      hasLiveTurn,
      isConnecting,
      isRevertingCheckpoint,
      isSendBusy,
      setThreadError,
    ],
  );

  // Stable: it reads the whole thread, which changes with every streamed token.
  const onCreateHandoffThread = useStableCallback(async (target: ThreadHandoffTarget) => {
    if (!activeThread || handoffDisabled) {
      return;
    }

    try {
      await createThreadHandoff(activeThread, target.provider, target.instanceId);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: t("chat:toast_couldNotCreateHandoffThread"),
        description:
          error instanceof Error
            ? error.message
            : t("chat:toast_couldNotCreateHandoffThreadDescription"),
      });
    }
  });

  const onContinueHandoffInThread = useStableCallback(async (target: ThreadHandoffTarget) => {
    if (!activeThread || handoffDisabled) {
      return;
    }

    try {
      await continueThreadHandoff(activeThread, target.provider, target.instanceId);
    } catch (error) {
      if (error instanceof ProviderHandoffBackgroundTasksError) return;
      toastManager.add({
        type: "error",
        title: "Could not hand off this thread",
        description:
          error instanceof Error
            ? error.message
            : "An error occurred while handing off the thread.",
      });
    }
  });

  const onStopTasksAndSwitchProvider = useStableCallback(async () => {
    if (!activeThread || !blockedProviderHandoff) {
      return;
    }
    const target = blockedProviderHandoff.info.targetModelSelection;
    try {
      await continueThreadHandoff(activeThread, target.provider, target.instanceId, target, {
        stopBackgroundTasks: true,
      });
      scheduleComposerFocus();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: t("chat:couldNotHandOffThisThread"),
        description:
          error instanceof Error
            ? error.message
            : t("chat:anErrorOccurredWhileHandingOffTheThread"),
      });
    }
  });

  const onExpandTimelineImage = useCallback(
    (preview: ExpandedImagePreview) => {
      setExpandedImage(preview);
    },
    [setExpandedImage],
  );

  const onOpenTurnDiff = useCallback(
    (turnId: TurnId, filePath?: string) => {
      if (diffEnvironmentPending) {
        return;
      }
      if (onOpenTurnDiffPanel) {
        onOpenTurnDiffPanel(turnId, filePath);
        return;
      }
      void navigate({
        to: "/$threadId",
        params: { threadId },
        search: (previous) => {
          const rest = stripDiffSearchParams(previous);
          return filePath
            ? {
                ...rest,
                panel: "diff",
                diff: "1",
                diffTurnId: turnId,
                diffFilePath: filePath,
              }
            : { ...rest, panel: "diff", diff: "1", diffTurnId: turnId };
        },
      });
    },
    [diffEnvironmentPending, navigate, onOpenTurnDiffPanel, threadId],
  );
  const activeTurnLiveDiffTurnId = activeTurnLiveDiffState.turnId;
  const onReviewComposerLiveChanges = useCallback(() => {
    if (!activeTurnLiveDiffTurnId) {
      return;
    }
    onOpenTurnDiff(activeTurnLiveDiffTurnId);
  }, [activeTurnLiveDiffTurnId, onOpenTurnDiff]);
  const onNavigateToThread = useCallback(
    (nextThreadId: ThreadId) =>
      onOpenLinkedThread
        ? Promise.resolve(onOpenLinkedThread(nextThreadId))
        : navigate({
            to: "/$threadId",
            params: { threadId: nextThreadId },
            search: (previous) =>
              isEditorRail
                ? { ...stripDiffSearchParams(previous), view: "editor" }
                : stripDiffSearchParams(previous),
          }),
    [isEditorRail, navigate, onOpenLinkedThread],
  );
  const activeThreadIdForSubagentRuns = activeThread?.id ?? null;
  // A subagent opens in a split beside this chat instead of replacing it.
  const openSubagentThreadInSplit = useOpenSubagentThread({
    hostThreadId: activeThreadIdForSubagentRuns,
    splitViewId,
    onNavigate: onNavigateToThread,
  });
  const hubMembers = useMemo(() => new Set(hubApprovalThreadIds), [hubApprovalThreadIds]);
  const openFullHubThread = useCallback(
    (id: ThreadId) => {
      storeOpenChatThreadPage(id);
      return navigate({ to: "/$threadId", params: { threadId: id }, search: {} });
    },
    [navigate, storeOpenChatThreadPage],
  );
  const openHubDetail = useOpenSubagentThread({
    hostThreadId: activeThreadIdForSubagentRuns,
    splitViewId,
    hubMemberIds: hubMembers,
    onNavigate: onNavigateToThread,
  });
  const openHubThread = useCallback(
    (id: ThreadId) => {
      if (!isCoordinatorConversation || isMobileViewport || isMateChat || !hubMembers.has(id))
        return onNavigateToThread(id);
      openHubDetail(id);
      return Promise.resolve();
    },
    [
      isCoordinatorConversation,
      isMobileViewport,
      isMateChat,
      hubMembers,
      onNavigateToThread,
      openHubDetail,
    ],
  );
  // A host surface opens a subagent where it keeps chats, not in a split.
  const onOpenSubagentThread = useCallback(
    (nextThreadId: ThreadId): ReturnType<typeof openSubagentThreadInSplit> => {
      if (!onOpenLinkedThread) return openSubagentThreadInSplit(nextThreadId);
      onOpenLinkedThread(nextThreadId);
      return "navigate";
    },
    [onOpenLinkedThread, openSubagentThreadInSplit],
  );
  const subagentRunContext = useMemo(
    () =>
      activeThreadIdForSubagentRuns
        ? {
            parentThreadId: runningSubagentRunParentId,
            liveTurnId: subagentRunLiveTurnId,
            threads: subagentRunThreads,
            backgroundedProviderThreadIds: backgroundedSubagentToolUseIds,
            taskEndByToolUseId: subagentTaskEnds,
            runtimeRetired: subagentRuntimeRetired,
            onOpenThread: onOpenSubagentThread,
            onStop: onStopSubagentStripItem,
            onBackground: onBackgroundSubagentStripItem,
          }
        : null,
    [
      activeThreadIdForSubagentRuns,
      runningSubagentRunParentId,
      subagentRunLiveTurnId,
      subagentTaskEnds,
      subagentRuntimeRetired,
      backgroundedSubagentToolUseIds,
      onBackgroundSubagentStripItem,
      onOpenSubagentThread,
      onStopSubagentStripItem,
      subagentRunThreads,
    ],
  );
  const onOpenAutomation = useCallback(
    (automationId: string) => {
      void navigate({
        to: "/automations/$automationId",
        params: { automationId },
      });
    },
    [navigate],
  );
  const onOpenThreadSplit = useCallback(
    (nextThreadId: ThreadId) => {
      if (onOpenLinkedThread) {
        onOpenLinkedThread(nextThreadId);
        return;
      }
      const ownerProjectId =
        useStore.getState().sidebarThreadSummaryById[nextThreadId]?.projectId ?? activeProjectId;
      if (!ownerProjectId) return;
      const nextSplitViewId = useSplitViewStore.getState().createFromThread({
        sourceThreadId: nextThreadId,
        ownerProjectId,
      });
      void navigate({
        to: "/$threadId",
        params: { threadId: nextThreadId },
        replace: true,
        search: () => ({ splitViewId: nextSplitViewId }),
      });
    },
    [activeProjectId, onOpenLinkedThread, navigate],
  );
  const activeProjectIdForNewChat = activeProject?.id ?? null;
  const onNewEditorChat = useCallback(() => {
    if (!activeProjectIdForNewChat) {
      return;
    }
    void handleNewThread(activeProjectIdForNewChat, undefined, {
      search: (previous) => ({ ...stripDiffSearchParams(previous), view: "editor" }),
    });
  }, [activeProjectIdForNewChat, handleNewThread]);
  const onOpenEditorChat = useCallback(
    (nextThreadId: ThreadId) => {
      storeOpenChatThreadPage(nextThreadId);
      return onNavigateToThread(nextThreadId);
    },
    [onNavigateToThread, storeOpenChatThreadPage],
  );
  const onOpenEditorTerminal = useCallback(() => {
    if (!activeThreadId) return;
    setTerminalPresentationMode("workspace");
    setTerminalWorkspaceLayout("terminal-only");
    setTerminalWorkspaceTab("terminal");
    requestTerminalFocus();
  }, [
    activeThreadId,
    requestTerminalFocus,
    setTerminalPresentationMode,
    setTerminalWorkspaceLayout,
    setTerminalWorkspaceTab,
  ]);
  const activeTerminalId = terminalState.activeTerminalId;
  const onCloseEditorTerminal = useCallback(() => {
    void closeTerminal(activeTerminalId);
  }, [closeTerminal, activeTerminalId]);
  const onRevertUserMessage = useCallback(
    (messageId: MessageId) => {
      const targetTurnCount = revertTurnCountByUserMessageId.get(messageId);
      if (typeof targetTurnCount !== "number") {
        return;
      }
      void onRevertToTurnCount(targetTurnCount);
    },
    [onRevertToTurnCount, revertTurnCountByUserMessageId],
  );
  const onRunProjectScriptFromHeader = useStableCallback((script: ProjectScript) => {
    void runProjectScript(script);
  });
  const onNewThreadFromHeader = useStableCallback(() => {
    const state = useStore.getState();
    if (!state.threadsHydrated) return;
    const spaceId = useSpacesUiStore.getState().activeSpaceId;
    const projects = state.projects.filter(
      (project) =>
        (project.spaceId ?? null) === spaceId &&
        isOrdinarySpaceProject(project, useWorkspacePathsStore.getState()),
    );
    const currentProjectId = projects.find((project) => project.id === activeProject?.id)?.id;
    const targetProjectId =
      currentProjectId ??
      resolveLatestProjectTargetIdWithFallback(
        projects,
        useLatestProjectStore.getState().latestProjectId,
        createProjectLastActivityAtSelector()(state),
      );
    if (!targetProjectId) {
      useCreateProjectDialogStore.getState().setOpen(true);
      return;
    }
    void handleNewThread(targetProjectId);
  });
  const dismissActiveThreadError = useCallback(() => {
    if (!activeThread) return;
    setThreadError(activeThread.id, null);
  }, [activeThread, setThreadError]);
  const dismissThreadError = useCallback(
    (errorThreadId: ThreadId) => {
      setThreadError(errorThreadId, null);
    },
    [setThreadError],
  );
  const clearThreadErrorAfterUnblock = useCallback(
    (unblockedThreadId: ThreadId) => {
      setThreadError(unblockedThreadId, null);
    },
    [setThreadError],
  );
  const { unblockThread, unblockingThreadId } = useThreadUnblock({
    threadId: activeThread?.id ?? null,
    onUnblocked: clearThreadErrorAfterUnblock,
  });
  const unblockingActiveThread =
    activeThread !== undefined && unblockingThreadId === activeThread.id;
  useThreadErrorToast({
    threadId: activeThread?.id ?? null,
    onDismiss: dismissThreadError,
    onUnblock: unblockThread,
    unblockingThreadId,
  });
  const dismissActiveProviderHealthBanner = useCallback(() => {
    if (!activeProviderHealthBannerDismissalKey) return;
    setDismissedProviderHealthBannerKeys((current) => {
      if (current.includes(activeProviderHealthBannerDismissalKey)) {
        return current;
      }
      return [activeProviderHealthBannerDismissalKey, ...current].slice(
        0,
        MAX_DISMISSED_PROVIDER_HEALTH_BANNERS,
      );
    });
  }, [activeProviderHealthBannerDismissalKey, setDismissedProviderHealthBannerKeys]);
  const dismissActiveRateLimitBanner = useCallback(() => {
    if (!activeRateLimitBannerDismissalKey) return;
    setDismissedRateLimitBannerKey(activeRateLimitBannerDismissalKey);
  }, [setDismissedRateLimitBannerKey, activeRateLimitBannerDismissalKey]);

  const handleRenameActiveThread = async (newTitle: string) => {
    if (!activeThread) return;
    const outcome = await dispatchThreadRename({
      threadId: activeThread.id,
      newTitle,
      unchangedTitles: [activeThread.title],
      createIfMissing: isLocalDraftThread
        ? buildDraftThreadRenameCreateInput(activeThread)
        : undefined,
    }).catch((error) => {
      toastManager.add({
        type: "error",
        title: t("chat:toast_failedToRenameThread"),
        description: error instanceof Error ? error.message : t("common:proposedPlan_unknownError"),
      });
      throw error;
    });

    if (outcome === "empty") {
      toastManager.add({
        type: "warning",
        title: t("chat:toast_threadTitleCannotBeEmpty"),
      });
      return;
    }
    if (outcome === "unchanged" || outcome === "unavailable") {
      return;
    }
  };

  const startReplacementSidechat = () => {
    if (!activeThread) return;
    const standalone = isStandaloneSidechatThread(activeThread);
    const creatorHostId = standalone ? activeThread.id : activeThread.sidechatSourceThreadId;
    if (!creatorHostId) return;
    void waitForSidechatCreator(creatorHostId)
      .then((createSidechat) => {
        if (!createSidechat) {
          toastManager.add({
            type: "warning",
            title: t("chat:sideChatIsUnavailable"),
            description: standalone
              ? t("chat:openTheItemInCodeReviewBeforeStartingA")
              : t("chat:openTheParentChatBeforeStartingAReplacementSide"),
          });
          return;
        }
        return createSidechat();
      })
      .catch((error) => {
        toastManager.add({
          type: "error",
          title: t("chat:couldNotStartSideChat2"),
          description:
            error instanceof Error
              ? error.message
              : t("chat:anErrorOccurredWhileCreatingTheSideChat"),
        });
      });
  };

  return {
    openPullRequestDialog,
    closePullRequestDialog,
    handlePreparedPullRequestThread,
    handleTogglePinMessageGuarded,
    canPinMessage,
    handleCopyProjectInstructionsToNotes,
    handleJumpToPinnedMessage,
    handleTogglePinnedMessageDone,
    handleUnpinMessage,
    handleRenamePinnedMessage,
    handleNotesChange,
    handleRetryThreadDetailSync,
    onToggleDiff,
    onToggleBrowser,
    openBrowserUrl,
    openRightDockPane,
    openLinkInBrowser,
    openGitHubItemLink,
    handoffBusy,
    worktreeHandoffDialogOpen,
    setWorktreeHandoffDialogOpen,
    worktreeHandoffName,
    setWorktreeHandoffName,
    onHandoffToWorktree,
    onHandoffToLocal,
    confirmWorktreeHandoff,
    onRevertToTurnCount,
    onUndoTurnFiles,
    onCreateHandoffThread,
    onContinueHandoffInThread,
    onStopTasksAndSwitchProvider,
    onExpandTimelineImage,
    onOpenTurnDiff,
    onReviewComposerLiveChanges,
    onNavigateToThread,
    hubMembers,
    openFullHubThread,
    openHubThread,
    subagentRunContext,
    onOpenAutomation,
    onOpenThreadSplit,
    onNewEditorChat,
    onOpenEditorChat,
    onOpenEditorTerminal,
    onCloseEditorTerminal,
    onRevertUserMessage,
    onRunProjectScriptFromHeader,
    onNewThreadFromHeader,
    dismissActiveThreadError,
    unblockThread,
    unblockingActiveThread,
    dismissActiveProviderHealthBanner,
    dismissActiveRateLimitBanner,
    handleRenameActiveThread,
    startReplacementSidechat,
  };
}
