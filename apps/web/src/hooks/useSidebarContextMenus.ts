import {
  type ProjectAgentSummary,
  type ProjectId,
  type ServerLocalServerProcess,
  type ServerProviderStatus,
  type ThreadId,
} from "@qooqi/contracts";
import { isSidechatThread } from "@qooqi/shared/sidechatThread";
import { resolveThreadWorkspaceCwd } from "@qooqi/shared/threadEnvironment";
import { type useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo } from "react";
import { useCopyPathToClipboard, useCopyThreadIdToClipboard } from "~/hooks/useCopyToClipboard";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useTranslation } from "~/i18n";
import { createClientPointMenuAnchor } from "~/lib/clientPointMenuAnchor";
import { THREAD_CONTEXT_MENU_ICONS } from "~/lib/contextMenuIcons";
import { pinActionLabel } from "~/lib/pin";
import { pluralize } from "~/i18n/pluralize";
import { type AppSettings, getProviderInstanceOptions } from "../appSettings";
import { INFINITY_ON, GROUPS_ON } from "../betaFeatures";
import {
  excludeHiddenProjectAgentCoordinatorThreads,
  mayBelongToGroup,
  orderAgentCreatedChildrenFirst,
  collectNestedChildThreads,
  type ThreadStatusPill,
} from "../components/Sidebar.logic";
import {
  type ProjectContextMenuId,
  type ProjectContextMenuState,
} from "../components/SidebarThreadMeta";
import { useRemoteThreadHandoffMenu } from "../components/hosts/RemoteThreadHandoffDialog";
import { toastManager } from "../components/ui/toast";
import { firstLocalServerUrl } from "./useSidebarProjectRunController";
import { openThreadInInfinity, useInfinityStore } from "../infinityStore";
import { contextMenuGroup } from "../lib/contextMenuGroup";
import { reconcileDeletedThreadsFromClient } from "../lib/deletedThreadClientReconciliation";
import { deleteProjectFromClient } from "../lib/projectDelete";
import { quotePosixShellArgument } from "../lib/shellQuote";
import { type ForkThreadTarget } from "../lib/threadEnvironment";
import { canForkThread, FORK_THREAD_TARGET_LABELS } from "../lib/threadFork";
import { registerThreadContextMenu, type ThreadContextMenuOptions } from "../lib/threadContextMenu";
import {
  canCreateThreadHandoff,
  resolveAvailableHandoffTargets,
  resolveThreadHandoffAvailability,
  type ThreadHandoffTarget,
} from "../lib/threadHandoff";
import { SNOOZE_PRESETS, type SnoozeDuration } from "../lib/threadSnooze";
import { withoutMateHubs, type MateProjectIds } from "../mates/mateHubs";
import { popOutThreadInMiniChat } from "../miniChat/miniChatRequests";
import { isMiniChatAvailable } from "../miniChat/miniChatWindow";
import { readNativeApi } from "../nativeApi";
import { type ProjectRunState } from "../projectRunStore";
import { derivePendingApprovals, derivePendingUserInputs } from "../session-logic";
import { useStore } from "../store";
import { selectThreadTerminalState, useTerminalStateStore } from "../terminalStateStore";
import { getThreadFromState } from "../threadDerivation";
import type { Project, SidebarThreadSummary, Thread } from "../types";

export interface UseSidebarContextMenusInput {
  readonly appSettings: AppSettings;
  readonly projects: readonly Project[];
  readonly projectById: ReadonlyMap<ProjectId, Project>;
  readonly projectCwdById: ReadonlyMap<ProjectId, string>;
  readonly providerStatuses: readonly ServerProviderStatus[];
  readonly sidebarThreads: readonly SidebarThreadSummary[];
  readonly displaySidebarThreads: readonly SidebarThreadSummary[];
  readonly sidebarThreadSummaryById: Record<string, SidebarThreadSummary>;
  readonly pinnedThreadIdSet: ReadonlySet<ThreadId>;
  readonly pinnedProjectIdSet: ReadonlySet<ProjectId>;
  readonly selectedThreadIds: ReadonlySet<ThreadId>;
  readonly clearSelection: () => void;
  readonly removeFromSelection: (threadIds: readonly ThreadId[]) => void;
  readonly groupProjectIdSet: ReadonlySet<ProjectId>;
  readonly mateProjectIds: MateProjectIds;
  readonly summariesByProjectId: ReadonlyMap<ProjectId, ProjectAgentSummary>;
  readonly summaryFor: (projectId: ProjectId) => ProjectAgentSummary | null;
  readonly coordinatorThreadIds: ReadonlySet<string>;
  readonly membersLoaded: boolean;
  readonly projectRunsByProjectId: Record<string, ProjectRunState>;
  readonly projectRunServerByProjectId: ReadonlyMap<ProjectId, ServerLocalServerProcess>;
  readonly projectContextMenuState: ProjectContextMenuState | null;
  readonly setProjectContextMenuState: React.Dispatch<
    React.SetStateAction<ProjectContextMenuState | null>
  >;
  readonly navCustomizeMenuPosition: { x: number; y: number } | null;
  readonly setNavCustomizeMenuPosition: React.Dispatch<
    React.SetStateAction<{ x: number; y: number } | null>
  >;
  readonly navigate: ReturnType<typeof useNavigate>;
  readonly markThreadVisited: (threadId: ThreadId, visitedAt?: string) => void;
  readonly dismissThreadStatus: (threadId: ThreadId, statusKey: string | null | undefined) => void;
  readonly handleMarkThreadUnread: (threadId: ThreadId) => void;
  readonly canSnoozeThread: (
    thread: Pick<
      SidebarThreadSummary,
      | "id"
      | "projectId"
      | "creationSource"
      | "sourceThreadId"
      | "parentThreadId"
      | "sidechatSourceThreadId"
      | "sidechatContext"
    >,
  ) => boolean;
  readonly resolveThreadStatusForSidebar: (thread: SidebarThreadSummary) => ThreadStatusPill | null;
  readonly toggleThreadPinned: (threadId: ThreadId) => void;
  readonly setThreadSnoozedUntil: (threadId: ThreadId, snoozedUntil: string | null) => void;
  readonly snoozeThread: (threadId: ThreadId, duration: SnoozeDuration) => void;
  readonly confirmAndArchiveThread: (threadId: ThreadId) => Promise<void>;
  readonly confirmAndDeleteThread: (
    threadId: ThreadId,
    options?: { readonly childThreadIds?: readonly ThreadId[] },
  ) => Promise<void>;
  readonly archiveThread: (
    threadId: ThreadId,
    options?: {
      readonly waitForUndo?: boolean;
      readonly excludedThreadIds?: ReadonlySet<ThreadId>;
    },
  ) => Promise<boolean>;
  readonly deleteThread: (
    threadId: ThreadId,
    options?: {
      readonly deletedThreadIds?: ReadonlySet<ThreadId>;
      readonly reconcileDeletedThread?: boolean;
    },
  ) => Promise<void>;
  readonly archiveAllThreadsInProject: (projectId: ProjectId) => Promise<void>;
  readonly deleteProjectThreads: (
    projectId: ProjectId,
    options?: {
      readonly confirmMessage?: string | null;
      readonly showEmptyToast?: boolean;
      readonly showResultToast?: boolean;
      readonly worktreeCleanupMode?: "prompt" | "skip";
    },
  ) => Promise<{ deletedCount: number; failureCount: number } | null>;
  readonly openProjectRunDialog: (projectId: ProjectId) => void;
  readonly handleStopProjectRun: (projectId: ProjectId) => Promise<void>;
  readonly handleOpenProjectRunServer: (projectId: ProjectId) => Promise<void>;
  readonly toggleProjectPinned: (projectId: ProjectId) => void;
  readonly toggleProjectAgentPinned: (projectId: ProjectId) => void;
  readonly removeDeletedProjectFromClientState: (projectId: ProjectId) => void;
  readonly clearProjectDraftThreads: (projectId: ProjectId) => void;
  readonly openRenameThreadDialog: (threadId: ThreadId) => void;
  readonly handoffThread: (thread: Thread, target: ThreadHandoffTarget) => Promise<void>;
  readonly continueHandoffInThread: (thread: Thread, target: ThreadHandoffTarget) => Promise<void>;
  readonly forkThread: (thread: Thread, target: ForkThreadTarget) => Promise<void>;
  readonly continueThreadAsGroup: (thread: Thread) => Promise<void>;
  readonly moveThreadToGroup: (thread: Thread, targetGroupProjectId: ProjectId) => Promise<void>;
  readonly setSnoozeDialogThreadId: React.Dispatch<React.SetStateAction<ThreadId | null>>;
  readonly setRelocateProjectDialogId: React.Dispatch<React.SetStateAction<ProjectId | null>>;
  readonly setEditProjectDialog: React.Dispatch<
    React.SetStateAction<{ projectId: ProjectId; open: boolean } | null>
  >;
  readonly setProjectAgentDialogState: React.Dispatch<
    React.SetStateAction<{
      projectId: ProjectId;
      mode: "onboarding" | "edit";
      firstMessage?: string;
      discardable?: boolean;
    } | null>
  >;
}

export function useSidebarContextMenus(input: UseSidebarContextMenusInput) {
  const { t } = useTranslation();
  const {
    appSettings,
    projects,
    projectById,
    projectCwdById,
    providerStatuses,
    sidebarThreads,
    displaySidebarThreads,
    sidebarThreadSummaryById,
    pinnedThreadIdSet,
    pinnedProjectIdSet,
    selectedThreadIds,
    clearSelection,
    removeFromSelection,
    groupProjectIdSet,
    mateProjectIds,
    summariesByProjectId,
    summaryFor,
    coordinatorThreadIds,
    membersLoaded,
    projectRunsByProjectId,
    projectRunServerByProjectId,
    projectContextMenuState,
    setProjectContextMenuState,
    navCustomizeMenuPosition,
    setNavCustomizeMenuPosition,
    navigate,
    markThreadVisited,
    dismissThreadStatus,
    handleMarkThreadUnread,
    canSnoozeThread,
    resolveThreadStatusForSidebar,
    toggleThreadPinned,
    setThreadSnoozedUntil,
    snoozeThread,
    confirmAndArchiveThread,
    confirmAndDeleteThread,
    archiveThread,
    deleteThread,
    archiveAllThreadsInProject,
    deleteProjectThreads,
    openProjectRunDialog,
    handleStopProjectRun,
    handleOpenProjectRunServer,
    toggleProjectPinned,
    toggleProjectAgentPinned,
    removeDeletedProjectFromClientState,
    clearProjectDraftThreads,
    openRenameThreadDialog,
    handoffThread,
    continueHandoffInThread,
    forkThread,
    continueThreadAsGroup,
    moveThreadToGroup,
    setSnoozeDialogThreadId,
    setRelocateProjectDialogId,
    setEditProjectDialog,
    setProjectAgentDialogState,
  } = input;

  const nestChildThreads = appSettings.nestAgentCreatedThreads;
  const copyThreadIdToClipboard = useCopyThreadIdToClipboard();
  const copyPathToClipboard = useCopyPathToClipboard();
  const readRemoteHandoffChoices = useRemoteThreadHandoffMenu();

  const clearThreadNotification = useStableCallback(
    (thread: SidebarThreadSummary, threadStatus: ThreadStatusPill | null) => {
      if (!threadStatus?.dismissible) {
        return;
      }
      if (threadStatus.label === "Completed") {
        markThreadVisited(thread.id, thread.latestTurn?.completedAt ?? undefined);
        return;
      }
      if (threadStatus.label === "Reminder") {
        markThreadVisited(thread.id, thread.snoozeReminderAt ?? undefined);
        return;
      }
      dismissThreadStatus(thread.id, threadStatus.dismissalKey);
    },
  );

  const handleThreadContextMenu = useCallback(
    async (
      threadId: ThreadId,
      position: { x: number; y: number },
      options?: ThreadContextMenuOptions,
    ) => {
      const api = readNativeApi();
      if (!api) return;
      const thread = getThreadFromState(useStore.getState(), threadId);
      if (!thread) return;
      const extraItems = options?.extraItems ?? [];
      const extraItemIds = new Set(
        extraItems.flatMap((item) => item.children?.map((child) => child.id) ?? [item.id]),
      );
      const threadSummary = sidebarThreadSummaryById[threadId];
      const isPinned = pinnedThreadIdSet.has(threadId);
      const nestedChildThreadIds = nestChildThreads
        ? collectNestedChildThreads(threadId, sidebarThreads, pinnedThreadIdSet).map(
            (child) => child.id,
          )
        : [];
      const hasPendingApprovals =
        threadSummary?.hasPendingApprovals ??
        derivePendingApprovals(thread.activities, thread.pendingInteractions, {
          authoritativeHasPending: thread.hasPendingApprovals,
          latestTurnId: thread.latestTurn?.turnId,
        }).length > 0;
      const hasPendingUserInput =
        threadSummary?.hasPendingUserInput ??
        derivePendingUserInputs(thread.activities, thread.pendingInteractions, {
          authoritativeHasPending: thread.hasPendingUserInput,
          latestTurnId: thread.latestTurn?.turnId,
        }).length > 0;
      const remoteHandoffChoices = readRemoteHandoffChoices({
        ...thread,
        hasPendingApprovals,
        hasPendingUserInput,
      });
      const remoteHandoffLabel = t("chat:remoteHandoff_title");
      const remoteHandoffItems = contextMenuGroup(
        {
          id: "remote-handoff",
          label: remoteHandoffLabel,
          icon: THREAD_CONTEXT_MENU_ICONS.handoff,
        },
        remoteHandoffChoices.map((choice, index) => ({
          id: `remote-handoff:${index}`,
          label: choice.label,
          standaloneLabel: remoteHandoffLabel,
          icon: THREAD_CONTEXT_MENU_ICONS.handoff,
        })),
      );
      const handoffAvailability = resolveThreadHandoffAvailability({
        isGroupContainer: groupProjectIdSet.has(thread.projectId),
        isCoordinatorThread: coordinatorThreadIds.has(threadId),
      });
      const canHandoff =
        handoffAvailability.providerHandoff &&
        canCreateThreadHandoff({
          thread,
          hasPendingApprovals,
          hasPendingUserInput,
        });
      const threadStatus = threadSummary ? resolveThreadStatusForSidebar(threadSummary) : null;
      const canSnooze = canSnoozeThread(thread);
      const handoffTargets = canHandoff
        ? resolveAvailableHandoffTargets({
            sourceProvider: thread.modelSelection.provider,
            sourceProviderInstanceId:
              thread.session?.providerInstanceId ?? thread.modelSelection.instanceId,
            providerInstances: getProviderInstanceOptions(appSettings),
            providerStatuses,
          })
        : [];
      const handoffTargetById = new Map(
        handoffTargets.map((target) => [`handoff:${target.instanceId}`, target]),
      );
      const continueHandoffTargetById = new Map(
        handoffTargets.map((target) => [`handoff-here:${target.instanceId}`, target]),
      );
      const handoffItems = contextMenuGroup(
        { id: "handoff", label: t("workspace:handoff"), icon: THREAD_CONTEXT_MENU_ICONS.handoff },
        [
          ...handoffTargets.map((target) => ({
            id: `handoff-here:${target.instanceId}`,
            label: t("workspace:inThisThread", { value0: target.label }),
            standaloneLabel: t("workspace:handoffToInThisThread", { value0: target.label }),
            icon: THREAD_CONTEXT_MENU_ICONS.handoff,
          })),
          ...handoffTargets.map((target, index) => ({
            id: `handoff:${target.instanceId}`,
            label: t("workspace:inANewThread", { value0: target.label }),
            standaloneLabel: t("workspace:handoffTo", { value0: target.label }),
            icon: THREAD_CONTEXT_MENU_ICONS.handoff,
            separatorBefore: index === 0,
          })),
        ],
      );
      const canFork = canForkThread({ thread, handoffAvailability });
      const forkItems = canFork
        ? contextMenuGroup(
            { id: "fork", label: t("workspace:fork"), icon: THREAD_CONTEXT_MENU_ICONS.fork },
            [
              {
                id: "fork:local",
                label: FORK_THREAD_TARGET_LABELS.local,
                icon: THREAD_CONTEXT_MENU_ICONS.forkLocal,
              },
              {
                id: "fork:worktree",
                label: FORK_THREAD_TARGET_LABELS.worktree,
                icon: THREAD_CONTEXT_MENU_ICONS.forkWorktree,
              },
            ],
          )
        : [];
      if (forkItems[0] && handoffItems.length === 0) {
        forkItems[0] = { ...forkItems[0], separatorBefore: true };
      }
      if (handoffItems[0]) {
        handoffItems[0] = { ...handoffItems[0], separatorBefore: true };
      }
      const threadWorkspacePath = resolveThreadWorkspaceCwd({
        projectCwd: projectCwdById.get(thread.projectId) ?? null,
        envMode: thread.envMode,
        worktreePath: thread.worktreePath,
      });
      const canUseHubActions =
        GROUPS_ON &&
        !mayBelongToGroup({
          threadId,
          projectId: thread.projectId,
          creationSource: thread.creationSource,
          sourceThreadId: thread.sourceThreadId,
          groupProjectIds: groupProjectIdSet,
          summariesByProjectId,
          coordinatorThreadIds,
          membersLoaded,
        }) &&
        !thread.parentThreadId;
      const eligibleGroups = canUseHubActions
        ? withoutMateHubs(projects, mateProjectIds).filter((project) => {
            const summary = summaryFor(project.id);
            return (
              groupProjectIdSet.has(project.id) &&
              summary?.archivedAt == null &&
              summary?.pausedAt == null
            );
          })
        : [];
      const hubItems = canUseHubActions
        ? contextMenuGroup(
            {
              id: "hub",
              label: t("workspace:hub"),
              icon: THREAD_CONTEXT_MENU_ICONS.group,
              separatorBefore: true,
            },
            [
              {
                id: "continue-as-group",
                label: t("workspace:continueAsANewHub"),
                standaloneLabel: t("workspace:continueAsAHub"),
                icon: THREAD_CONTEXT_MENU_ICONS.group,
              },
              ...eligibleGroups.map((project, index) => ({
                id: `move-to-group:${project.id}`,
                label: t("workspace:continueInHubNamed", { name: project.name }),
                icon: THREAD_CONTEXT_MENU_ICONS.group,
                separatorBefore: index === 0,
              })),
            ],
          )
        : [];
      // One desktop is a plain row; several share a row whose submenu lists them.
      // A side chat stays in its source chat's side panel: it never gets a pane of its own.
      const infinityItems =
        INFINITY_ON && !(threadSummary && isSidechatThread(threadSummary))
          ? contextMenuGroup(
              {
                id: "infinity",
                label: t("workspace:infinityOpenIn"),
                icon: THREAD_CONTEXT_MENU_ICONS.infinity,
              },
              useInfinityStore.getState().desktops.map((desktop) => ({
                id: `infinity:${desktop.id}`,
                label: desktop.name,
                standaloneLabel: t("workspace:infinityOpenIn"),
                icon: THREAD_CONTEXT_MENU_ICONS.infinity,
              })),
            )
          : [];
      const clicked = await api.contextMenu.show(
        [
          {
            id: "rename",
            label: t("workspace:contextMenu_renameThread"),
            icon: THREAD_CONTEXT_MENU_ICONS.rename,
          },
          {
            id: "toggle-pin",
            label: pinActionLabel("thread", isPinned),
            icon: THREAD_CONTEXT_MENU_ICONS.pin,
          },
          ...(threadStatus?.dismissible
            ? [
                {
                  id: "clear-notification",
                  label: t("workspace:contextMenu_clearNotification"),
                  icon: THREAD_CONTEXT_MENU_ICONS.clearNotification,
                },
              ]
            : []),
          {
            id: "mark-unread",
            label: t("workspace:markUnread"),
            icon: THREAD_CONTEXT_MENU_ICONS.markUnread,
          },
          ...(canSnooze
            ? [
                ...(threadSummary?.snoozedUntil != null
                  ? [
                      {
                        id: "snooze-cancel",
                        label: t("workspace:returnNow"),
                        icon: THREAD_CONTEXT_MENU_ICONS.snooze,
                        separatorBefore: true,
                      },
                    ]
                  : []),
                ...contextMenuGroup(
                  {
                    id: "snooze",
                    label:
                      threadSummary?.snoozedUntil != null
                        ? t("workspace:reschedule")
                        : t("workspace:snooze"),
                    icon: THREAD_CONTEXT_MENU_ICONS.snooze,
                    separatorBefore: threadSummary?.snoozedUntil == null,
                  },
                  [
                    ...SNOOZE_PRESETS.map((preset) => ({
                      id: preset.id,
                      label: t(preset.labelKey),
                      icon: THREAD_CONTEXT_MENU_ICONS.snooze,
                    })),
                    {
                      id: "snooze-custom",
                      label: t("workspace:pickDateTime"),
                      icon: THREAD_CONTEXT_MENU_ICONS.snooze,
                    },
                  ],
                ),
              ]
            : []),
          ...handoffItems,
          ...remoteHandoffItems,
          ...forkItems,
          ...contextMenuGroup(
            {
              id: "copy",
              label: t("workspace:share_copy"),
              icon: THREAD_CONTEXT_MENU_ICONS.copy,
              separatorBefore: true,
            },
            [
              {
                id: "copy-path",
                label: t("workspace:path"),
                standaloneLabel: t("workspace:copyPath"),
                icon: THREAD_CONTEXT_MENU_ICONS.copy,
              },
              {
                id: "copy-thread-id",
                label: t("workspace:searchPalette_threadId"),
                standaloneLabel: t("workspace:copyThreadID"),
                icon: THREAD_CONTEXT_MENU_ICONS.copy,
              },
            ],
          ),
          ...(threadWorkspacePath
            ? [
                {
                  id: "open-path-in-terminal",
                  label: t("workspace:openPathInTerminal"),
                  icon: THREAD_CONTEXT_MENU_ICONS.openInTerminal,
                },
              ]
            : []),
          // The mini chat window (macOS desktop): this chat on its own, over other apps.
          ...(isMiniChatAvailable()
            ? [
                {
                  id: "pop-out-mini-chat",
                  label: t("workspace:popOutInNewWindow"),
                  icon: THREAD_CONTEXT_MENU_ICONS.popOut,
                },
              ]
            : []),
          ...infinityItems,
          ...extraItems,
          ...hubItems,
          // Subagent threads archive and restore through their parent (thread.archive cascades); archiving one alone strands it with no restore row.
          ...(thread.parentThreadId
            ? []
            : [
                {
                  id: "archive",
                  label: t("workspace:detail_archive"),
                  icon: THREAD_CONTEXT_MENU_ICONS.archive,
                  separatorBefore: true,
                },
              ]),
          ...contextMenuGroup(
            {
              id: "delete-menu",
              label: t("computer:detail_delete"),
              icon: THREAD_CONTEXT_MENU_ICONS.delete,
              destructive: true,
              ...(thread.parentThreadId ? { separatorBefore: true } : {}),
            },
            [
              {
                id: "delete",
                label: t("workspace:deleteOnlyThisThread"),
                standaloneLabel: t("computer:detail_delete"),
                icon: THREAD_CONTEXT_MENU_ICONS.delete,
                destructive: true,
              },
              ...(nestedChildThreadIds.length > 0
                ? [
                    {
                      id: "delete-with-children",
                      label: t("workspace:deleteWithChildThreads", {
                        count: nestedChildThreadIds.length,
                      }),
                      icon: THREAD_CONTEXT_MENU_ICONS.delete,
                      destructive: true,
                    },
                  ]
                : []),
            ],
          ),
        ],
        position,
      );

      if (clicked !== null && extraItemIds.has(clicked)) {
        await options?.onExtraAction?.(clicked);
        return;
      }
      if (clicked === "rename") {
        openRenameThreadDialog(threadId);
        return;
      }
      if (INFINITY_ON && typeof clicked === "string" && clicked.startsWith("infinity:")) {
        openThreadInInfinity(threadId, clicked.slice("infinity:".length));
        await navigate({ to: "/infinity" });
        return;
      }
      if (clicked === "toggle-pin") {
        toggleThreadPinned(threadId);
        return;
      }

      if (clicked === "mark-unread") {
        handleMarkThreadUnread(threadId);
        return;
      }
      if (clicked === "clear-notification") {
        if (threadSummary) clearThreadNotification(threadSummary, threadStatus);
        return;
      }
      if (clicked === "snooze-cancel") {
        setThreadSnoozedUntil(threadId, null);
        return;
      }
      if (clicked === "snooze-custom") {
        setSnoozeDialogThreadId(threadId);
        return;
      }
      const snoozePreset = SNOOZE_PRESETS.find((preset) => preset.id === clicked);
      if (snoozePreset) {
        snoozeThread(threadId, snoozePreset.duration);
        return;
      }
      if (typeof clicked === "string" && clicked.startsWith("handoff-here:")) {
        const target = continueHandoffTargetById.get(clicked);
        if (target) {
          await continueHandoffInThread(thread, target);
        }
        return;
      }
      if (typeof clicked === "string" && clicked.startsWith("handoff:")) {
        const target = handoffTargetById.get(clicked);
        if (target) {
          await handoffThread(thread, target);
        }
        return;
      }
      if (typeof clicked === "string" && clicked.startsWith("remote-handoff:")) {
        remoteHandoffChoices[Number(clicked.slice("remote-handoff:".length))]?.select();
        return;
      }
      if (clicked === "copy-path") {
        if (!threadWorkspacePath) {
          toastManager.add({
            type: "error",
            title: t("workspace:toast_pathUnavailable"),
            description: t("workspace:thisThreadDoesNotHaveAWorkspacePathTo"),
          });
          return;
        }
        copyPathToClipboard(threadWorkspacePath);
        return;
      }
      if (clicked === "pop-out-mini-chat") {
        popOutThreadInMiniChat(threadId);
        return;
      }
      if (clicked === "open-path-in-terminal") {
        if (!threadWorkspacePath) {
          toastManager.add({
            type: "error",
            title: t("workspace:toast_pathUnavailable"),
            description: t("workspace:thisThreadDoesNotHaveAWorkspacePathTo2"),
          });
          return;
        }
        await navigate({ to: "/$threadId", params: { threadId } });
        const terminalStore = useTerminalStateStore.getState();
        const currentTerminalState = selectThreadTerminalState(
          terminalStore.terminalStateByThreadId,
          threadId,
        );

        const targetTerminalId = currentTerminalState.activeTerminalId;
        if (currentTerminalState.runningTerminalIds.includes(targetTerminalId)) {
          toastManager.add({
            type: "error",
            title: t("workspace:terminalIsBusy"),
            description: t("workspace:stopItsCommandBeforeOpeningAnotherPath"),
          });
          return;
        }
        const shouldCreateNewTerminal = !currentTerminalState.terminalOpen;

        const previousTerminalOpen = currentTerminalState.terminalOpen;
        const previousPresentationMode = currentTerminalState.presentationMode;
        const previousActiveTerminalId = currentTerminalState.activeTerminalId;

        terminalStore.setTerminalPresentationMode(threadId, "workspace");
        terminalStore.setTerminalOpen(threadId, true);
        terminalStore.setActiveTerminal(threadId, targetTerminalId);

        const cdCommand = `cd ${quotePosixShellArgument(threadWorkspacePath)}\r`;
        try {
          if (shouldCreateNewTerminal) {
            // A new PTY needs an explicit cwd so the first prompt shows the path; the follow-up cd write makes the navigation visible in scrollback.
            await api.terminal.open({
              threadId,
              terminalId: targetTerminalId,
              cwd: threadWorkspacePath,
            });
          }
          // Existing PTYs keep their launch cwd and env on reattach, so writing cd navigates in place without replacing shell state.
          await api.terminal.write({
            threadId,
            terminalId: targetTerminalId,
            data: cdCommand,
            onlyIfIdle: true,
          });
        } catch (error) {
          terminalStore.setTerminalPresentationMode(threadId, previousPresentationMode);
          terminalStore.setTerminalOpen(threadId, previousTerminalOpen);
          if (previousActiveTerminalId) {
            terminalStore.setActiveTerminal(threadId, previousActiveTerminalId);
          }
          toastManager.add({
            type: "error",
            title: t("workspace:toast_unableToOpenTerminal"),
            description:
              error instanceof Error ? error.message : t("workspace:theTerminalCouldNotBeOpened"),
          });
        }
        return;
      }
      if (clicked === "copy-thread-id") {
        copyThreadIdToClipboard(threadId);
        return;
      }
      if (clicked === "continue-as-group") {
        await continueThreadAsGroup(thread);
        return;
      }
      if (typeof clicked === "string" && clicked.startsWith("move-to-group:")) {
        const targetProjectId = clicked.slice("move-to-group:".length);
        const target = eligibleGroups.find((project) => project.id === targetProjectId);
        if (target) {
          await moveThreadToGroup(thread, target.id);
        }
        return;
      }
      if (clicked === "fork:local" || clicked === "fork:worktree") {
        await forkThread(thread, clicked === "fork:worktree" ? "worktree" : "local");
        return;
      }
      if (clicked === "archive") {
        await confirmAndArchiveThread(threadId);
        return;
      }
      if (clicked === "delete-with-children") {
        await confirmAndDeleteThread(threadId, { childThreadIds: nestedChildThreadIds });
        return;
      }
      if (clicked !== "delete") return;
      await confirmAndDeleteThread(threadId);
    },
    [
      appSettings,
      canSnoozeThread,
      confirmAndArchiveThread,
      confirmAndDeleteThread,
      coordinatorThreadIds,
      copyPathToClipboard,
      copyThreadIdToClipboard,
      clearThreadNotification,
      continueHandoffInThread,
      mateProjectIds,
      continueThreadAsGroup,
      forkThread,
      groupProjectIdSet,
      handoffThread,
      membersLoaded,
      moveThreadToGroup,
      handleMarkThreadUnread,
      navigate,
      nestChildThreads,
      openRenameThreadDialog,
      pinnedThreadIdSet,
      projectCwdById,
      projects,
      providerStatuses,
      readRemoteHandoffChoices,
      resolveThreadStatusForSidebar,
      sidebarThreads,
      sidebarThreadSummaryById,
      setThreadSnoozedUntil,
      snoozeThread,
      summariesByProjectId,
      summaryFor,
      toggleThreadPinned,
      t,
      setSnoozeDialogThreadId,
    ],
  );
  useEffect(() => registerThreadContextMenu(handleThreadContextMenu), [handleThreadContextMenu]);

  const handleMultiSelectContextMenu = useCallback(
    async (position: { x: number; y: number }) => {
      const api = readNativeApi();
      if (!api) return;
      const ids = [...selectedThreadIds];
      if (ids.length === 0) return;
      const count = ids.length;

      const clicked = await api.contextMenu.show(
        [
          {
            id: "mark-unread",
            label: t("workspace:markUnread2", { value0: count }),
            icon: THREAD_CONTEXT_MENU_ICONS.markUnread,
          },
          {
            id: "archive",
            label: t("workspace:archive", { value0: count }),
            icon: THREAD_CONTEXT_MENU_ICONS.archive,
          },
          {
            id: "delete",
            label: t("workspace:delete", { value0: count }),
            icon: THREAD_CONTEXT_MENU_ICONS.delete,
            destructive: true,
          },
        ],
        position,
      );

      if (clicked === "mark-unread") {
        for (const id of ids) {
          handleMarkThreadUnread(id);
        }
        clearSelection();
        return;
      }

      if (clicked === "archive") {
        // Subagent threads follow their parent's archive cascade; archiving one directly would strand it or fail the not-archived invariant.
        const archiveIds = ids.filter(
          (id) => (getThreadFromState(useStore.getState(), id)?.parentThreadId ?? null) === null,
        );
        if (archiveIds.length === 0) {
          removeFromSelection(ids);
          return;
        }
        if (appSettings.confirmThreadArchive) {
          const confirmed = await api.dialogs.confirm(
            [
              `Archive ${archiveIds.length} ${pluralize(archiveIds.length, "thread")}?`,
              "Archived threads are hidden from the sidebar but can be restored later.",
            ].join("\n"),
          );
          if (!confirmed) return;
        }

        const excludedThreadIds = new Set<ThreadId>(ids);
        for (const id of orderAgentCreatedChildrenFirst(archiveIds, sidebarThreads)) {
          await archiveThread(id, { excludedThreadIds });
        }
        removeFromSelection(ids);
        return;
      }

      if (clicked !== "delete") return;

      if (appSettings.confirmThreadDelete) {
        const confirmed = await api.dialogs.confirm(
          [
            `Delete ${count} ${pluralize(count, "thread")}?`,
            "This permanently clears conversation history for these threads.",
          ].join("\n"),
        );
        if (!confirmed) return;
      }

      const deletedIds = new Set<ThreadId>(ids);
      const successfullyDeletedIds: ThreadId[] = [];
      const runDeletes = async (): Promise<void> => {
        for (const id of ids) {
          await deleteThread(id, { deletedThreadIds: deletedIds, reconcileDeletedThread: false });
          successfullyDeletedIds.push(id);
        }
      };
      await runDeletes().finally(() => {
        if (successfullyDeletedIds.length > 0) {
          void reconcileDeletedThreadsFromClient({
            threadIds: successfullyDeletedIds,
            removeDeletedThreadFromClientState:
              useStore.getState().removeDeletedThreadFromClientState,
          });
        }
      });
      removeFromSelection(ids);
    },
    [
      appSettings.confirmThreadArchive,
      appSettings.confirmThreadDelete,
      archiveThread,
      clearSelection,
      deleteThread,
      handleMarkThreadUnread,
      removeFromSelection,
      selectedThreadIds,
      sidebarThreads,
      t,
    ],
  );

  const handleCloseProjectContextMenu = useCallback(
    () => setProjectContextMenuState(null),
    [setProjectContextMenuState],
  );

  const handleProjectContextMenuAction = useCallback(
    async (projectId: ProjectId, clicked: ProjectContextMenuId) => {
      setProjectContextMenuState(null);
      const api = readNativeApi();
      if (!api) return;
      const project = projectById.get(projectId);
      if (!project) return;

      if (clicked === "open-in-finder") {
        try {
          await api.shell.showInFolder(project.cwd);
        } catch (error) {
          toastManager.add({
            type: "error",
            title: t("workspace:toast_unableToOpenInFinder"),
            description:
              error instanceof Error
                ? error.message
                : t("workspace:anUnknownErrorOccurredOpeningTheFolder"),
          });
        }
        return;
      }
      if (clicked === "open-in-kanban") {
        void navigate({ to: "/kanban/$projectId", params: { projectId } });
        return;
      }
      if (clicked === "copy-path") {
        copyPathToClipboard(project.cwd);
        return;
      }
      if (clicked === "start-dev") {
        openProjectRunDialog(projectId);
        return;
      }
      if (clicked === "stop-dev") {
        await handleStopProjectRun(projectId);
        return;
      }
      if (clicked === "open-dev-server") {
        await handleOpenProjectRunServer(projectId);
        return;
      }
      if (clicked === "relocate") {
        setRelocateProjectDialogId(projectId);
        return;
      }
      if (clicked === "rename") {
        setEditProjectDialog({ projectId, open: true });
        return;
      }
      if (clicked === "edit-project-agent") {
        setProjectAgentDialogState({
          projectId,
          mode: summaryFor(projectId)?.configured ? "edit" : "onboarding",
        });
        return;
      }
      if (clicked === "toggle-pin") {
        toggleProjectPinned(projectId);
        return;
      }
      if (clicked === "toggle-pin-project-agent") {
        toggleProjectAgentPinned(projectId);
        return;
      }
      if (clicked === "archive-threads") {
        await archiveAllThreadsInProject(projectId);
        return;
      }
      if (clicked === "delete-threads") {
        await deleteProjectThreads(projectId);
        return;
      }
      if (clicked !== "delete") return;

      const projectThreads = excludeHiddenProjectAgentCoordinatorThreads(
        sidebarThreads.filter((thread) => thread.projectId === projectId),
        coordinatorThreadIds,
      );
      const confirmed = await api.dialogs.confirm(
        projectThreads.length > 0
          ? [
              `Remove project "${project.name}"?`,
              `This will delete ${projectThreads.length} ${pluralize(projectThreads.length, "thread")} in this folder and remove the project.`,
            ].join("\n")
          : t("workspace:removeProject", { value0: project.name }),
      );
      if (!confirmed) return;

      // Nested because React Compiler cannot lower a value block (optional chaining, nullish, ternary) inside a try.
      const runRemoveProject = async () => {
        // `project.delete` refuses non-empty folders, so `Remove` clears threads first.
        const deletionResult = await deleteProjectThreads(projectId, {
          confirmMessage: null,
          showEmptyToast: false,
          showResultToast: false,
          worktreeCleanupMode: "skip",
        });
        if (deletionResult === null) {
          return;
        }
        if (deletionResult.failureCount > 0) {
          toastManager.add({
            type: "error",
            title: t("workspace:failedToRemove", { value0: project.name }),
            description: t("workspace:couldNotDeleteIn", {
              value0: deletionResult.failureCount,
              value1: pluralize(deletionResult.failureCount, "thread"),
              value2: project.name,
            }),
          });
          return;
        }

        await deleteProjectFromClient({
          api: api.orchestration,
          projectId,
          removeDeletedProjectFromClientState,
        });
        clearProjectDraftThreads(projectId);
        toastManager.add({
          type: "success",
          title: t("workspace:removed", { value0: project.name }),
          description:
            deletionResult.deletedCount > 0
              ? t("workspace:deletedAndRemovedTheProject", {
                  value0: deletionResult.deletedCount,
                  value1: pluralize(deletionResult.deletedCount, "thread"),
                })
              : t("workspace:projectRemoved"),
        });
      };

      try {
        await runRemoveProject();
      } catch (error) {
        const message =
          error instanceof Error ? error.message : t("workspace:unknownErrorRemovingProject");
        console.error("Failed to remove project", { projectId, error });
        toastManager.add({
          type: "error",
          title: t("workspace:failedToRemove", { value0: project.name }),
          description: message,
        });
      }
    },
    [
      archiveAllThreadsInProject,
      clearProjectDraftThreads,
      coordinatorThreadIds,
      copyPathToClipboard,
      deleteProjectThreads,
      handleOpenProjectRunServer,
      handleStopProjectRun,
      navigate,
      openProjectRunDialog,
      projectById,
      removeDeletedProjectFromClientState,
      sidebarThreads,
      summaryFor,
      toggleProjectAgentPinned,
      toggleProjectPinned,
      t,
      setRelocateProjectDialogId,
      setEditProjectDialog,
      setProjectAgentDialogState,
      setProjectContextMenuState,
    ],
  );

  const handleProjectContextMenu = useCallback(
    (projectId: ProjectId, position: { x: number; y: number }) => {
      if (!readNativeApi()) return;
      if (!projectById.has(projectId)) return;
      setProjectContextMenuState({ projectId, position });
    },
    [projectById, setProjectContextMenuState],
  );

  const handleNavContextMenu = useCallback(
    (event: React.MouseEvent) => {
      if (!readNativeApi()) return;
      event.preventDefault();
      setNavCustomizeMenuPosition({ x: event.clientX, y: event.clientY });
    },
    [setNavCustomizeMenuPosition],
  );

  const navCustomizeMenuAnchor = useMemo(
    () => (navCustomizeMenuPosition ? createClientPointMenuAnchor(navCustomizeMenuPosition) : null),
    [navCustomizeMenuPosition],
  );

  const projectContextMenuProject = projectContextMenuState
    ? (projectById.get(projectContextMenuState.projectId) ?? null)
    : null;
  const projectContextMenuThreads = useMemo(
    () =>
      projectContextMenuState
        ? displaySidebarThreads.filter(
            (thread) => thread.projectId === projectContextMenuState.projectId,
          )
        : [],
    [displaySidebarThreads, projectContextMenuState],
  );
  const projectContextMenuAnchor = useMemo(
    () =>
      projectContextMenuState
        ? createClientPointMenuAnchor(projectContextMenuState.position)
        : null,
    [projectContextMenuState],
  );
  const projectContextMenuHasAnyThreads = projectContextMenuThreads.length > 0;
  const projectContextMenuHasArchivableThreads = projectContextMenuThreads.some(
    (thread) => thread.archivedAt == null,
  );
  const projectContextMenuIsPinned = projectContextMenuProject
    ? pinnedProjectIdSet.has(projectContextMenuProject.id)
    : false;
  const projectContextMenuIsRunning = projectContextMenuProject
    ? Boolean(projectRunsByProjectId[projectContextMenuProject.id])
    : false;
  const projectContextMenuServer = projectContextMenuProject
    ? (projectRunServerByProjectId.get(projectContextMenuProject.id) ?? null)
    : null;
  const projectContextMenuHasOpenServer =
    projectContextMenuServer !== null && firstLocalServerUrl(projectContextMenuServer) !== null;

  return {
    handleThreadContextMenu,
    handleMultiSelectContextMenu,
    handleCloseProjectContextMenu,
    handleProjectContextMenuAction,
    handleProjectContextMenu,
    handleNavContextMenu,
    navCustomizeMenuAnchor,
    projectContextMenuProject,
    projectContextMenuAnchor,
    projectContextMenuHasAnyThreads,
    projectContextMenuHasArchivableThreads,
    projectContextMenuIsPinned,
    projectContextMenuIsRunning,
    projectContextMenuHasOpenServer,
  };
}
