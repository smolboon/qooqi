import type {
  Mate,
  MessageId,
  OrchestrationThreadActivity,
  ProviderKind,
  ThreadId,
} from "@qooqi/contracts";
import { storedModelDisplaySlug } from "@qooqi/shared/model";
import { isSidechatThread } from "@qooqi/shared/sidechatThread";
import { useMemo, useState } from "react";
import { useTranslation } from "~/i18n";
import { resolveGroupCoordinatorDisplayName } from "../../lib/groupCoordinatorName";
import {
  formatSubagentModelLabel,
  resolveSubagentPresentationForThread,
  resolveSubagentThreadStatusKind,
} from "../../lib/subagentPresentation";
import {
  canCreateThreadHandoff,
  canSwitchThreadProviderNow,
  deriveBlockedProviderHandoff,
  resolveThreadHandoffAvailability,
} from "../../lib/threadHandoff";
import {
  deriveActiveBackgroundTasksState,
  deriveActiveTaskListState,
  deriveRunningSubagentTasks,
  deriveTimelineEntries,
  findLatestProposedPlan,
  findSidebarProposedPlan,
  isSessionAliveForSubagents,
  type ActiveTaskListState,
  type PendingApproval,
  type PendingUserInput,
} from "../../session-logic";
import { collectLeaves } from "../../splitView.logic";
import type { SplitView } from "../../splitViewStore";
import { useStore } from "../../store";
import {
  createSidechatSummariesForSourceSelector,
  createThreadSelector,
} from "../../storeSelectors";
import type { ChatMessage, Project, Thread, ThreadShell } from "../../types";
import {
  buildThreadBreadcrumbs,
  derivePromptHistoryFromMessages,
  deriveRevertTurnCountIndex,
  resolveActiveThreadTitle,
  resolveActiveTurnLiveDiffState,
} from "../ChatView.logic";
import {
  createRunningChildThreadIdsSelector,
  createThreadLineageSelector,
} from "../ChatView.selectors";
import { useTurnDiffSummaries } from "../../hooks/useTurnDiffSummaries";
import { deriveAgentActivityTimelineState } from "./agentActivity.logic";
import {
  EMPTY_GOAL_ACHIEVEMENTS,
  EMPTY_MESSAGES,
  EMPTY_PINNED_MESSAGES,
  EMPTY_PINNED_TEXT,
  countTaskIdsOutside,
  selectNoThreadSources,
} from "./ChatView.shared";
import type { GroupSettingsSection } from "./group/groupSettingsDialog.logic";
import { deriveTurnDiffSummaryIndex, deriveTurnTimingByTurnId } from "./MessagesTimeline.logic";
import {
  shouldShowCoordinatorSuggestions,
  visibleCoordinatorSuggestionChips,
} from "./project/coordinatorSuggestions.logic";
import { hubWorkItemsBySourceMessage } from "./project/hubWorkItems";
import { useHubWorkItems } from "./project/useHubWorkItems";
import type { useProjectAgentSummaries } from "./project/useProjectAgentSummaries";
import { subagentRunPhaseStatusKind, summarizeRunningAgents } from "./SubagentRunCard.logic";
import type { SubagentThreadPresentation } from "./SubagentThreadIntro";
import type { useChatTimelineMessages } from "./useChatTimelineMessages";
import { useChatWorkLog } from "./useChatWorkLog";

interface UseChatThreadDerivationsInput {
  threadId: ThreadId;
  activeThread: Thread | undefined;
  activeThreadId: ThreadId | null;
  serverThread: Thread | undefined;
  isServerThread: boolean;
  activeProject: Project | undefined;
  activeProjectDisplayName: string | undefined;
  isContainerLandingProject: boolean;
  activeLatestTurn: Thread["latestTurn"];
  threadActivities: OrchestrationThreadActivity[];
  timelineMessages: ChatMessage[];
  optimisticUserMessages: ReturnType<typeof useChatTimelineMessages>["optimisticUserMessages"];
  latestTurnSettled: boolean;
  latestTurnLive: boolean;
  environmentEnabled: boolean;
  isWorking: boolean;
  pendingApprovals: PendingApproval[];
  pendingUserInputs: PendingUserInput[];
  isGroupContainer: boolean;
  isMateHub: boolean;
  isCoordinatorConversation: boolean;
  coordinatorThreadIds: ReadonlySet<string>;
  summaryFor: ReturnType<typeof useProjectAgentSummaries>["summaryFor"];
  threadProjects: Project[];
  activeSplitView: SplitView | null;
  mateEngine: Pick<Mate, "id" | "modelSelection"> | null;
  mateEngineSwitchable: boolean;
  showDebugTaskBanner: boolean;
  planSidebarOpen: boolean;
  threadProvider: ProviderKind;
  crossTaskSourceThreadId: ThreadId | null;
  crossTaskSourceThread: ThreadShell | null;
  crossTaskOrigin: { sourceThreadId: ThreadId; sourceProvider: ProviderKind | null } | null;
  t: ReturnType<typeof useTranslation>["t"];
}

export function useChatThreadDerivations({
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
  pendingApprovals,
  pendingUserInputs,
  isGroupContainer,
  isMateHub,
  isCoordinatorConversation,
  coordinatorThreadIds,
  summaryFor,
  threadProjects,
  activeSplitView,
  mateEngine,
  mateEngineSwitchable,
  showDebugTaskBanner,
  planSidebarOpen,
  threadProvider,
  crossTaskSourceThreadId,
  crossTaskSourceThread,
  crossTaskOrigin,
  t,
}: UseChatThreadDerivationsInput) {
  const {
    workLogEntries,
    subagentRunThreads,
    backgroundedSubagentToolUseIds,
    subagentTaskEnds,
    subagentRuntimeRetired,
    subagentRunParentId: runningSubagentRunParentId,
    subagentRunLiveTurnId,
    subagentCardScan,
    subagentRootSessionStatus,
    subagentThreadRunRow,
    composerSubagentStripItems,
    subagentRoster,
    stripSourceThreadId,
    workflowRunState,
  } = useChatWorkLog({
    activeThread,
    latestTurnSettled,
    latestTurnLive,
    keepMissingCheckpointNotices: !environmentEnabled,
  });
  const runningSubagentRun = subagentCardScan.latestRunningCard;
  const isSubagentThreadView = Boolean(activeThread?.parentThreadId);
  const runningSubagentTasks = useMemo(
    () =>
      deriveRunningSubagentTasks({
        activities: threadActivities,
        liveTurnId: subagentRunLiveTurnId,
        sessionStatus: subagentRootSessionStatus,
      }),
    [subagentRootSessionStatus, subagentRunLiveTurnId, threadActivities],
  );
  const runningChildParentId = isSessionAliveForSubagents(subagentRootSessionStatus)
    ? runningSubagentRunParentId
    : null;
  const runningChildSourceId = isSubagentThreadView ? activeThreadId : null;
  const runningChildThreadIds = useStore(
    useMemo(
      () => createRunningChildThreadIdsSelector(runningChildParentId, runningChildSourceId),
      [runningChildParentId, runningChildSourceId],
    ),
  );
  const runningAgents = useMemo(
    () =>
      summarizeRunningAgents({
        scan: subagentCardScan,
        tasks: runningSubagentTasks,
        runningChildThreadIds,
        rootThreadId: runningSubagentRunParentId,
        entries: workLogEntries,
        liveTurnId: subagentRunLiveTurnId,
      }),
    [
      runningChildThreadIds,
      runningSubagentRunParentId,
      runningSubagentTasks,
      subagentCardScan,
      subagentRunLiveTurnId,
      workLogEntries,
    ],
  );
  const [openAgentActivityId, setOpenAgentActivityId] = useState<string | null>(null);
  const agentActivityTimelineState = useMemo(
    () => deriveAgentActivityTimelineState(workLogEntries, threadProvider),
    [workLogEntries, threadProvider],
  );
  const openAgentActivityDetail = openAgentActivityId
    ? (agentActivityTimelineState.detailById.get(openAgentActivityId) ?? null)
    : null;

  const activeLatestTurnId = activeLatestTurn?.turnId ?? null;
  const activeThreadProposedPlans = activeThread?.proposedPlans;
  const activeProposedPlan = useMemo(() => {
    if (!latestTurnSettled) {
      return null;
    }
    return findLatestProposedPlan(activeThreadProposedPlans ?? [], activeLatestTurnId);
  }, [activeLatestTurnId, activeThreadProposedPlans, latestTurnSettled]);
  const sidebarPlanSourceThreadId = !latestTurnSettled
    ? (activeLatestTurn?.sourceProposedPlan?.threadId ?? null)
    : null;
  const sidebarPlanSourceThread = useStore(
    useMemo(() => createThreadSelector(sidebarPlanSourceThreadId), [sidebarPlanSourceThreadId]),
  );
  const activeThreadPlanThreadId = activeThread?.id ?? null;
  const activeThreadPlanProposedPlans = activeThread?.proposedPlans;
  const sidebarPlanSourceThreadPlanId = sidebarPlanSourceThread?.id ?? null;
  const sidebarPlanSourceThreadProposedPlans = sidebarPlanSourceThread?.proposedPlans;
  const sidebarProposedPlan = useMemo(
    () =>
      findSidebarProposedPlan({
        threads: [
          ...(activeThreadPlanThreadId
            ? [
                {
                  id: activeThreadPlanThreadId,
                  proposedPlans: activeThreadPlanProposedPlans ?? [],
                },
              ]
            : []),
          ...(sidebarPlanSourceThreadPlanId &&
          sidebarPlanSourceThreadPlanId !== activeThreadPlanThreadId
            ? [
                {
                  id: sidebarPlanSourceThreadPlanId,
                  proposedPlans: sidebarPlanSourceThreadProposedPlans ?? [],
                },
              ]
            : []),
        ],
        latestTurn: activeLatestTurn,
        latestTurnSettled,
        threadId: activeThreadPlanThreadId,
      }),
    [
      activeLatestTurn,
      activeThreadPlanProposedPlans,
      activeThreadPlanThreadId,
      latestTurnSettled,
      sidebarPlanSourceThreadPlanId,
      sidebarPlanSourceThreadProposedPlans,
    ],
  );
  const planSidebarLabel = sidebarProposedPlan ? t("chat:planDetails") : t("chat:tasks");
  const planSidebarToggleLabel = planSidebarOpen
    ? t("chat:hide2", { value0: planSidebarLabel })
    : planSidebarLabel;
  const planSidebarToggleTitle = t("chat:sidebar", {
    value0: planSidebarOpen ? t("chat:hide") : t("chat:show"),
    value1: planSidebarLabel.toLowerCase(),
  });
  const activeTaskList = useMemo((): ActiveTaskListState | null => {
    if (showDebugTaskBanner) {
      return {
        createdAt: new Date().toISOString(),
        turnId: activeLatestTurnId,
        tasks: [
          {
            task: "Inspect banner layout without overlapping transcript text",
            status: "inProgress",
          },
          {
            task: "Confirm compact task banner width",
            status: "pending",
          },
          {
            task: "Verify sidebar task controls",
            status: "completed",
          },
        ],
      };
    }

    // deriveActiveTaskListState falls back to unfinished prior-turn lists, and providers often end a turn without completing every task.
    return latestTurnSettled
      ? null
      : deriveActiveTaskListState(threadActivities, activeLatestTurnId ?? undefined);
  }, [activeLatestTurnId, latestTurnSettled, showDebugTaskBanner, threadActivities]);
  const activeBackgroundTasks = useMemo(
    () =>
      latestTurnSettled
        ? null
        : deriveActiveBackgroundTasksState(threadActivities, activeLatestTurnId ?? undefined),
    [activeLatestTurnId, latestTurnSettled, threadActivities],
  );

  const activeThreadMessages = activeThread?.messages;
  const promptHistory = useMemo(() => {
    const activeMessages = activeThreadMessages ?? EMPTY_MESSAGES;
    if (optimisticUserMessages.length === 0) {
      return derivePromptHistoryFromMessages(activeMessages);
    }
    const activeMessageIds = new Set(activeMessages.map((message) => message.id));
    const pendingOptimisticMessages = optimisticUserMessages.filter(
      (message) => !activeMessageIds.has(message.id),
    );
    return derivePromptHistoryFromMessages([...activeMessages, ...pendingOptimisticMessages]);
  }, [activeThreadMessages, optimisticUserMessages]);
  const activeGroupSummary = isCoordinatorConversation ? summaryFor(activeThread?.projectId) : null;
  const hubWorkItems = useHubWorkItems(
    isCoordinatorConversation ? (activeThread?.projectId ?? null) : null,
  );
  const hubWorkItemsByMessageId = useMemo(
    () => hubWorkItemsBySourceMessage(hubWorkItems, activeThreadId ?? undefined),
    [hubWorkItems, activeThreadId],
  );
  const activeGroupMemberThreadIds = activeGroupSummary?.memberThreadIds;
  const hubApprovalThreadIds = [
    ...new Set([
      ...(activeGroupMemberThreadIds ?? []),
      ...hubWorkItems.flatMap((item) => (item.workerThreadId ? [item.workerThreadId] : [])),
    ]),
  ].filter((id) => id !== activeThreadId);
  const crossTaskOriginGroupName =
    crossTaskSourceThreadId && coordinatorThreadIds.has(crossTaskSourceThreadId)
      ? (threadProjects.find((project) => project.id === crossTaskSourceThread?.projectId)?.name ??
        null)
      : null;
  const subagentParentThreadId = serverThread?.parentThreadId
    ? (crossTaskSourceThreadId ?? serverThread.parentThreadId)
    : null;
  const subagentParentTitle = crossTaskSourceThread
    ? crossTaskSourceThread.parentThreadId
      ? resolveSubagentPresentationForThread({ thread: crossTaskSourceThread }).primaryLabel
      : crossTaskSourceThread.title
    : null;
  const subagentStartedAt = !subagentParentThreadId
    ? null
    : subagentThreadRunRow?.startedAtMs != null
      ? new Date(subagentThreadRunRow.startedAtMs).toISOString()
      : (serverThread?.messages.find((message) => message.dispatchOrigin === "agent")?.createdAt ??
        serverThread?.createdAt ??
        null);
  const subagentStatusKind = serverThread?.parentThreadId
    ? subagentThreadRunRow
      ? subagentRunPhaseStatusKind(subagentThreadRunRow.phase)
      : latestTurnLive
        ? "running"
        : resolveSubagentThreadStatusKind({
            error: serverThread.error,
            session: serverThread.session,
            latestTurn: serverThread.latestTurn,
          })
    : null;
  const subagentRole = serverThread?.subagentRole ?? null;
  const subagentModelLabel =
    (serverThread
      ? formatSubagentModelLabel(
          storedModelDisplaySlug(
            serverThread.modelSelection.model,
            serverThread.modelSelection.provider,
          ),
        )
      : undefined) ?? null;
  const subagentProvider = serverThread?.modelSelection.provider ?? null;
  const subagentEndedAt =
    subagentThreadRunRow?.endedAtMs != null
      ? new Date(subagentThreadRunRow.endedAtMs).toISOString()
      : (serverThread?.latestTurn?.completedAt ?? null);
  const subagentThread = useMemo<SubagentThreadPresentation | null>(
    () =>
      subagentParentThreadId && subagentProvider
        ? {
            parentThreadId: subagentParentThreadId,
            parentTitle: subagentParentTitle ?? "the parent thread",
            role: subagentRole,
            modelLabel: subagentModelLabel,
            provider: subagentProvider,
            statusKind: subagentStatusKind,
            startedAt: subagentStartedAt,
            endedAt: subagentEndedAt,
          }
        : null,
    [
      subagentEndedAt,
      subagentModelLabel,
      subagentParentThreadId,
      subagentParentTitle,
      subagentProvider,
      subagentRole,
      subagentStartedAt,
      subagentStatusKind,
    ],
  );
  const resolvedCrossTaskOrigin = useMemo(
    () =>
      subagentThread
        ? null
        : crossTaskOrigin && crossTaskOriginGroupName
          ? { ...crossTaskOrigin, coordinatorGroupName: crossTaskOriginGroupName }
          : crossTaskOrigin,
    [crossTaskOrigin, crossTaskOriginGroupName, subagentThread],
  );
  const [coordinatorSettingsOpen, setCoordinatorSettingsOpen] = useState(false);
  const [coordinatorSettingsSection, setCoordinatorSettingsSection] = useState<
    GroupSettingsSection | undefined
  >(undefined);
  const coordinatorSuggestionChips = visibleCoordinatorSuggestionChips({
    hasGoal: activeGroupSummary?.hasGoal,
    instructionsConfigured: activeGroupSummary?.instructionsConfigured,
    linkedProjectCount: activeGroupSummary?.linkedProjectIds?.length ?? 0,
  });
  const showCoordinatorSuggestions =
    isGroupContainer &&
    !isMateHub &&
    coordinatorSuggestionChips.length > 0 &&
    shouldShowCoordinatorSuggestions({
      isCoordinatorThread: isCoordinatorConversation,
      messages: activeThread?.messages ?? EMPTY_MESSAGES,
    });
  const handoffAvailability = resolveThreadHandoffAvailability({
    isGroupContainer,
    isCoordinatorThread: isCoordinatorConversation,
  });
  const handoffDisabled = !(
    activeThread &&
    activeProject &&
    isServerThread &&
    handoffAvailability.providerHandoff &&
    canCreateThreadHandoff({
      thread: activeThread,
      isBusy: isWorking,
      hasPendingApprovals: pendingApprovals.length > 0,
      hasPendingUserInput: pendingUserInputs.length > 0,
    })
  );
  const providerSwitchBlocked = mateEngine
    ? !(
        activeThread &&
        mateEngineSwitchable &&
        isServerThread &&
        canSwitchThreadProviderNow({
          thread: activeThread,
          isBusy: isWorking,
          hasPendingApprovals: pendingApprovals.length > 0,
          hasPendingUserInput: pendingUserInputs.length > 0,
        })
      )
    : handoffDisabled;
  const activeThreadActivities = activeThread?.activities;
  const activeThreadLatestTurn = activeThread?.latestTurn;
  const activeThreadModelSelection = activeThread?.modelSelection;
  const blockedProviderHandoff = useMemo(
    () =>
      activeThreadActivities && activeThreadLatestTurn !== undefined && activeThreadModelSelection
        ? deriveBlockedProviderHandoff({
            activities: activeThreadActivities,
            latestTurn: activeThreadLatestTurn,
            modelSelection: activeThreadModelSelection,
          })
        : null,
    [activeThreadActivities, activeThreadLatestTurn, activeThreadModelSelection],
  );
  const [dismissedBlockedHandoffId, setDismissedBlockedHandoffId] = useState<string | null>(null);
  const visibleBlockedProviderHandoff =
    blockedProviderHandoff && blockedProviderHandoff.activityId !== dismissedBlockedHandoffId
      ? blockedProviderHandoff
      : null;
  const timelineEntries = useMemo(
    () =>
      deriveTimelineEntries(
        timelineMessages,
        activeThreadProposedPlans ?? [],
        agentActivityTimelineState.timelineWorkEntries,
        { suppressCoordinatorCheckins: isCoordinatorConversation },
      ),
    [
      activeThreadProposedPlans,
      agentActivityTimelineState.timelineWorkEntries,
      isCoordinatorConversation,
      timelineMessages,
    ],
  );
  const enteringUserMessageIds = useMemo<ReadonlySet<MessageId>>(
    () => new Set(optimisticUserMessages.map((message) => message.id)),
    [optimisticUserMessages],
  );

  const pinnedMessages = activeThread?.pinnedMessages ?? EMPTY_PINNED_MESSAGES;
  const goalAchievements = activeThread?.goalAchievements ?? EMPTY_GOAL_ACHIEVEMENTS;
  const threadNotes = activeThread?.notes ?? "";
  const pinnedMessageIds = useMemo(
    () => new Set(pinnedMessages.map((pin) => pin.messageId)),
    [pinnedMessages],
  );
  const pinnedMessageTextById = useMemo(() => {
    if (!environmentEnabled || pinnedMessageIds.size === 0) return EMPTY_PINNED_TEXT;
    const textById = new Map<MessageId, string>();
    for (const message of timelineMessages) {
      if (pinnedMessageIds.has(message.id)) textById.set(message.id, message.text);
    }
    return textById;
  }, [environmentEnabled, pinnedMessageIds, timelineMessages]);

  const activeThreadIsSidechat = Boolean(activeThread && isSidechatThread(activeThread));
  const showSourceSidechats = environmentEnabled && !activeThreadIsSidechat;
  const sourceThreadSidechats = useStore(
    useMemo(
      () =>
        showSourceSidechats
          ? createSidechatSummariesForSourceSelector(threadId)
          : selectNoThreadSources,
      [showSourceSidechats, threadId],
    ),
  );
  const { turnDiffSummaries, inferredCheckpointTurnCountByTurnId } =
    useTurnDiffSummaries(activeThread);
  // Keyed on their own inputs, not the entries array rebuilt per streaming flush, so row memos keep their map identity.
  const turnDiffSummaryByAssistantMessageId = useMemo(
    () =>
      deriveTurnDiffSummaryIndex({
        threadId,
        turnDiffSummaries,
        messages: timelineMessages,
        inferredCheckpointTurnCountByTurnId,
      }).byAssistantMessageId,
    [inferredCheckpointTurnCountByTurnId, threadId, timelineMessages, turnDiffSummaries],
  );
  const activeLatestTurnForTiming = activeThread?.latestTurn ?? null;
  const turnTimingByTurnId = useMemo(
    () =>
      deriveTurnTimingByTurnId({
        turnDiffSummaries,
        latestTurn: activeLatestTurnForTiming,
        activities: threadActivities,
      }),
    [activeLatestTurnForTiming, threadActivities, turnDiffSummaries],
  );
  const revertTurnCountByUserMessageId = useMemo(
    () =>
      deriveRevertTurnCountIndex({
        threadId,
        entries: timelineEntries,
        turnDiffSummaryByAssistantMessageId,
        inferredCheckpointTurnCountByTurnId,
      }).byUserMessageId,
    [
      inferredCheckpointTurnCountByTurnId,
      threadId,
      timelineEntries,
      turnDiffSummaryByAssistantMessageId,
    ],
  );

  // repoDiffTotals can include local edits that predate the active agent turn.
  const activeTurnLiveDiffState = useMemo(
    () =>
      resolveActiveTurnLiveDiffState({
        latestTurnId: activeLatestTurnId,
        turnDiffSummaries,
        workLogEntries,
      }),
    [activeLatestTurnId, turnDiffSummaries, workLogEntries],
  );

  const visibleHubThreads = useMemo(
    () =>
      activeSplitView
        ? new Set(
            collectLeaves(activeSplitView.root)
              .map((leaf) => leaf.threadId)
              .filter((id): id is ThreadId => id !== null),
          )
        : undefined,
    [activeSplitView],
  );
  const composerBackgroundTaskCount = workflowRunState
    ? countTaskIdsOutside(activeBackgroundTasks?.taskIds, workflowRunState.taskIds)
    : (activeBackgroundTasks?.activeCount ?? 0);

  const activeThreadParentId = activeThread?.parentThreadId ?? null;
  const lineageThreadId = activeThreadParentId ? activeThreadId : null;
  const threadLineageThreads = useStore(
    useMemo(() => createThreadLineageSelector(lineageThreadId), [lineageThreadId]),
  );
  const threadBreadcrumbs = useMemo(
    () =>
      buildThreadBreadcrumbs(
        threadLineageThreads,
        activeThreadId ? { id: activeThreadId, parentThreadId: activeThreadParentId } : null,
      ),
    [activeThreadId, activeThreadParentId, threadLineageThreads],
  );
  const activeThreadDisplayTitle = activeThread
    ? resolveActiveThreadTitle({
        title: isCoordinatorConversation
          ? resolveGroupCoordinatorDisplayName({
              coordinatorName: activeGroupSummary?.coordinatorName ?? null,
              threadTitle: activeThread.title,
              groupName: activeProjectDisplayName ?? activeProject?.name ?? activeThread.title,
              remoteName: activeProject?.remoteName ?? null,
            })
          : activeThread.title,
        subagentTitle: activeThread.parentThreadId
          ? resolveSubagentPresentationForThread({
              thread: activeThread,
              threads: threadLineageThreads,
            }).fullLabel
          : null,
        isHomeChat: isContainerLandingProject,
        isEmpty: timelineEntries.length === 0,
      })
    : "";

  return {
    threadBreadcrumbs,
    activeThreadDisplayTitle,
    workLogEntries,
    subagentRunThreads,
    backgroundedSubagentToolUseIds,
    subagentTaskEnds,
    subagentRuntimeRetired,
    runningSubagentRunParentId,
    subagentRunLiveTurnId,
    subagentCardScan,
    subagentRootSessionStatus,
    composerSubagentStripItems,
    subagentRoster,
    stripSourceThreadId,
    workflowRunState,
    runningSubagentRun,
    isSubagentThreadView,
    runningAgents,
    openAgentActivityId,
    setOpenAgentActivityId,
    agentActivityTimelineState,
    openAgentActivityDetail,
    activeProposedPlan,
    sidebarProposedPlan,
    planSidebarToggleLabel,
    planSidebarToggleTitle,
    activeTaskList,
    activeBackgroundTasks,
    promptHistory,
    activeGroupSummary,
    hubWorkItemsByMessageId,
    hubApprovalThreadIds,
    subagentThread,
    resolvedCrossTaskOrigin,
    coordinatorSettingsOpen,
    setCoordinatorSettingsOpen,
    coordinatorSettingsSection,
    setCoordinatorSettingsSection,
    coordinatorSuggestionChips,
    showCoordinatorSuggestions,
    handoffAvailability,
    handoffDisabled,
    providerSwitchBlocked,
    blockedProviderHandoff,
    setDismissedBlockedHandoffId,
    visibleBlockedProviderHandoff,
    timelineEntries,
    enteringUserMessageIds,
    pinnedMessages,
    goalAchievements,
    threadNotes,
    pinnedMessageIds,
    pinnedMessageTextById,
    activeThreadIsSidechat,
    sourceThreadSidechats,
    turnDiffSummaryByAssistantMessageId,
    turnTimingByTurnId,
    revertTurnCountByUserMessageId,
    activeTurnLiveDiffState,
    visibleHubThreads,
    composerBackgroundTaskCount,
  };
}
