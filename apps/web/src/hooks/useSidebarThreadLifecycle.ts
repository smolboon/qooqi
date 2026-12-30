import {
  type OrchestrationShellSnapshot,
  type OrchestrationThreadPullRequest,
  PROVIDER_DISPLAY_NAMES,
  type ProjectId,
  ThreadId,
} from "@qooqi/contracts";
import { getDefaultModel } from "@qooqi/shared/model";
import { parseGitHubRepositoryNameWithOwnerFromPullRequestUrl } from "@qooqi/shared/githubRepository";
import { type useQueryClient } from "@tanstack/react-query";
import { type useNavigate } from "@tanstack/react-router";
import {
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useTranslation } from "~/i18n";
import type { AppSettings } from "../appSettings";
import type { LastThreadRoute } from "../chatRouteRestore";
import {
  resolveSidebarNewThreadEnvMode,
  type SettingsBackTarget,
  type SidebarView,
} from "../components/Sidebar.logic";
import { activateThreadWhenHydrated } from "../components/SidebarGroupsSurface.logic";
import { groupPickupMessageText } from "../components/SidebarThreadMeta";
import { toastManager } from "../components/ui/toast";
import { resolveComposerSlashRootBranch } from "../composerSlashCommands";
import { gitBranchesQueryOptions } from "../lib/gitReactQuery";
import { createGroupProject, postGroupPickup } from "../lib/groupProjects";
import { providerModelsQueryOptions } from "../lib/providerDiscoveryReactQuery";
import { type ForkThreadTarget } from "../lib/threadEnvironment";
import { dispatchThreadFork } from "../lib/threadFork";
import { type ThreadHandoffTarget } from "../lib/threadHandoff";
import { type ThreadImportTarget } from "../lib/threadImport";
import { dispatchThreadRename } from "../lib/threadRename";
import {
  isMacNavigatorPlatform,
  newCommandId,
  newProjectId,
  newThreadId,
  randomUUID,
} from "../lib/utils";
import { readNativeApi } from "../nativeApi";
import type { OpenPaneInput } from "../rightDockStore.logic";
import { useStore } from "../store";
import { hasThreadDetailResumeCursor } from "../threadDetailResumeCursors";
import { useThreadDetailPrewarm } from "../threadDetailPrewarm";
import type { Project, SidebarThreadSummary, Thread } from "../types";

export interface UseSidebarThreadLifecycleInput {
  readonly appSettings: AppSettings;
  readonly projects: readonly Project[];
  readonly projectCwdById: ReadonlyMap<ProjectId, string>;
  readonly currentProjectShortcutTargetId: ProjectId | null;
  readonly optimisticActiveThreadId: ThreadId | null;
  readonly activeSidebarThreadId: ThreadId | null;
  readonly routeThreadId: ThreadId | null;
  readonly pathname: string;
  readonly navigate: ReturnType<typeof useNavigate>;
  readonly queryClient: ReturnType<typeof useQueryClient>;
  readonly syncServerShellSnapshot: (snapshot: OrchestrationShellSnapshot) => void;
  readonly createThreadHandoff: (
    thread: Thread,
    provider: ThreadHandoffTarget["provider"],
    instanceId?: ThreadHandoffTarget["instanceId"],
  ) => Promise<unknown>;
  readonly continueThreadHandoff: (
    thread: Thread,
    provider: ThreadHandoffTarget["provider"],
    instanceId?: ThreadHandoffTarget["instanceId"],
  ) => Promise<unknown>;
  readonly resolveBackToGroupsTarget: () => SettingsBackTarget;
  readonly resolveBackToThreadsTarget: () => SettingsBackTarget;
  readonly activateThreadFromSidebarIntent: (threadId: ThreadId) => void;
  readonly openChatThreadPage: (threadId: ThreadId) => void;
  readonly openRightDockPane: (
    threadId: ThreadId,
    pane: Omit<OpenPaneInput, "paneId"> & { paneId?: string },
  ) => void;
  readonly rememberLastThreadRouteNow: (nextLastThreadRoute: LastThreadRoute) => void;
  readonly setOptimisticActiveThreadId: React.Dispatch<React.SetStateAction<ThreadId | null>>;
  readonly setSelectionAnchor: (threadId: ThreadId) => void;
  readonly setRenameDialogThreadId: React.Dispatch<React.SetStateAction<ThreadId | null>>;
  readonly setProjectAgentDialogState: React.Dispatch<
    React.SetStateAction<{
      projectId: ProjectId;
      mode: "onboarding" | "edit";
      firstMessage?: string;
      discardable?: boolean;
    } | null>
  >;
  readonly toggleThreadSelection: (threadId: ThreadId) => void;
  readonly rangeSelectTo: (threadId: ThreadId, orderedIds: readonly ThreadId[]) => void;
}

export function useSidebarThreadLifecycle(input: UseSidebarThreadLifecycleInput) {
  const { t } = useTranslation();
  const {
    appSettings,
    projects,
    projectCwdById,
    currentProjectShortcutTargetId,
    optimisticActiveThreadId,
    activeSidebarThreadId,
    routeThreadId,
    pathname,
    navigate,
    queryClient,
    syncServerShellSnapshot,
    createThreadHandoff,
    continueThreadHandoff,
    resolveBackToGroupsTarget,
    resolveBackToThreadsTarget,
    activateThreadFromSidebarIntent,
    openChatThreadPage,
    openRightDockPane,
    rememberLastThreadRouteNow,
    setOptimisticActiveThreadId,
    setSelectionAnchor,
    setRenameDialogThreadId,
    setProjectAgentDialogState,
    toggleThreadSelection,
    rangeSelectTo,
  } = input;

  const pendingThreadRowAnchorRef = useRef<{
    threadId: ThreadId;
    row: HTMLElement;
    viewport: HTMLElement;
    top: number;
    scrollTop: number;
  } | null>(null);
  useLayoutEffect(() => {
    const anchor = pendingThreadRowAnchorRef.current;
    pendingThreadRowAnchorRef.current = null;
    if (
      !anchor ||
      anchor.threadId !== routeThreadId ||
      !anchor.row.isConnected ||
      anchor.viewport.scrollTop !== anchor.scrollTop
    ) {
      return;
    }
    // Keep the activated row in place when navigation changes the rows above it.
    // Native anchoring can instead hold an earlier row; scroll bounds still apply.
    anchor.viewport.scrollTop += anchor.row.getBoundingClientRect().top - anchor.top;
  }, [routeThreadId]);

  useEffect(() => {
    if (!optimisticActiveThreadId) {
      return;
    }
    if (routeThreadId === optimisticActiveThreadId) {
      const settle = window.setTimeout(() => {
        setOptimisticActiveThreadId((current) =>
          current === optimisticActiveThreadId ? null : current,
        );
      }, 0);
      return () => window.clearTimeout(settle);
    }

    const timeout = window.setTimeout(() => {
      if (pendingThreadRowAnchorRef.current?.threadId === optimisticActiveThreadId) {
        pendingThreadRowAnchorRef.current = null;
      }
      setOptimisticActiveThreadId((current) =>
        current === optimisticActiveThreadId ? null : current,
      );
    }, 1_500);
    return () => window.clearTimeout(timeout);
  }, [optimisticActiveThreadId, routeThreadId, setOptimisticActiveThreadId]);

  // Onboarding's coordinator activation outlives the dialog; cancel on unmount and first navigation so it never yanks the user away.
  const pendingCoordinatorActivationRef = useRef<{
    readonly cancel: () => void;
    readonly pathname: string;
  } | null>(null);
  useEffect(() => {
    const pending = pendingCoordinatorActivationRef.current;
    if (pending && pending.pathname !== pathname) {
      pending.cancel();
      pendingCoordinatorActivationRef.current = null;
    }
  }, [pathname]);
  useEffect(
    () => () => {
      pendingCoordinatorActivationRef.current?.cancel();
      pendingCoordinatorActivationRef.current = null;
    },
    [],
  );

  const lastThreadRenameTapRef = useRef<{
    threadId: ThreadId;
    timestamp: number;
  } | null>(null);

  const openPrLink = useCallback(
    (event: MouseEvent<HTMLElement>, prUrl: string) => {
      event.preventDefault();
      event.stopPropagation();

      const api = readNativeApi();
      if (!api) {
        toastManager.add({
          type: "error",
          title: t("git:linkOpeningIsUnavailable"),
        });
        return;
      }

      void api.shell.openExternal(prUrl).catch((error) => {
        toastManager.add({
          type: "error",
          title: t("git:toast_unableToOpenPrLink"),
          description:
            error instanceof Error ? error.message : t("common:proposedPlan_unknownError"),
        });
      });
    },
    [t],
  );

  const handleImportThread = useCallback(
    async (target: ThreadImportTarget, externalId: string) => {
      const api = readNativeApi();
      if (!api) {
        throw new Error("The app server is unavailable.");
      }

      const { provider, instanceId } = target;
      if (provider === "codex" || provider === "claudeAgent") {
        throw new Error("Codex and Claude Code chats are imported through project import.");
      }

      if (!currentProjectShortcutTargetId) {
        throw new Error("Add a project before importing a thread.");
      }

      const activeProject = projects.find(
        (project) => project.id === currentProjectShortcutTargetId,
      );
      if (!activeProject) {
        throw new Error("The target project could not be resolved.");
      }

      const providerDefaultModel = getDefaultModel(provider);
      let modelSelection =
        activeProject.defaultModelSelection?.provider === provider &&
        activeProject.defaultModelSelection.instanceId === instanceId
          ? activeProject.defaultModelSelection
          : providerDefaultModel
            ? {
                provider,
                instanceId,
                model: providerDefaultModel,
              }
            : null;
      if (!modelSelection && provider === "omp") {
        // OMP has no static default model and the session's last-used one wins server-side, but the thread record needs a catalog-valid placeholder.
        const catalog = await queryClient
          .fetchQuery(
            providerModelsQueryOptions({
              provider: "omp",
              instanceId,
              cwd: activeProject.cwd,
            }),
          )
          .catch(() => null);
        const fallbackModel = catalog?.models[0]?.slug;
        modelSelection = fallbackModel
          ? {
              provider: "omp",
              instanceId,
              model: fallbackModel,
            }
          : null;
      }
      if (!modelSelection) {
        throw new Error(
          provider === "omp"
            ? "No Oh My Pi models are discovered yet; configure an OMP provider before importing."
            : `Select a ${PROVIDER_DISPLAY_NAMES[provider]} model before importing.`,
        );
      }
      const threadId = newThreadId();
      const createdAt = new Date().toISOString();
      const trimmedExternalId = externalId.trim();
      const suffix = trimmedExternalId.slice(-8);
      const title =
        provider === "cursor"
          ? t("workspace:importedCursorSession", { value0: suffix ? ` ${suffix}` : "" })
          : provider === "droid"
            ? t("workspace:importedDroidSession", { value0: suffix ? ` ${suffix}` : "" })
            : provider === "opencode"
              ? t("workspace:importedOpenCodeSession", { value0: suffix ? ` ${suffix}` : "" })
              : t("workspace:importedOhMyPiSession", { value0: suffix ? ` ${suffix}` : "" });
      let createdThread = false;

      try {
        await api.orchestration.dispatchCommand({
          type: "thread.create",
          commandId: newCommandId(),
          threadId,
          projectId: activeProject.id,
          title,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          envMode: resolveSidebarNewThreadEnvMode({
            defaultEnvMode: appSettings.defaultThreadEnvMode,
          }),
          branch: null,
          worktreePath: null,
          createdAt,
        });
        createdThread = true;

        await api.orchestration.importThread({
          threadId,
          externalId: trimmedExternalId,
        });

        await navigate({
          to: "/$threadId",
          params: { threadId },
        });
      } catch (error) {
        if (createdThread) {
          await api.orchestration
            .dispatchCommand({
              type: "thread.delete",
              commandId: newCommandId(),
              threadId,
            })
            .catch(() => undefined);
        }
        throw error;
      }
    },
    [
      appSettings.defaultThreadEnvMode,
      currentProjectShortcutTargetId,
      navigate,
      projects,
      queryClient,
      t,
    ],
  );

  const commitRename = useCallback(
    async (threadId: ThreadId, newTitle: string, originalTitle: string) => {
      const outcome = await dispatchThreadRename({
        threadId,
        newTitle,
        unchangedTitles: [originalTitle],
      }).catch((error) => {
        toastManager.add({
          type: "error",
          title: t("chat:toast_failedToRenameThread"),
          description:
            error instanceof Error ? error.message : t("common:proposedPlan_unknownError"),
        });
        return null;
      });

      if (outcome === "empty") {
        toastManager.add({
          type: "warning",
          title: t("chat:toast_threadTitleCannotBeEmpty"),
        });
      }
    },
    [t],
  );

  const openRenameThreadDialog = useCallback(
    (threadId: ThreadId) => {
      setRenameDialogThreadId(threadId);
    },
    [setRenameDialogThreadId],
  );

  const handleThreadRenamePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLElement>, threadId: ThreadId) => {
      if (event.pointerType !== "touch" && event.pointerType !== "pen") {
        return;
      }

      const previousTap = lastThreadRenameTapRef.current;
      const currentTapTimestamp = event.timeStamp;
      if (
        previousTap &&
        previousTap.threadId === threadId &&
        currentTapTimestamp - previousTap.timestamp <= 320
      ) {
        event.preventDefault();
        event.stopPropagation();
        lastThreadRenameTapRef.current = null;
        openRenameThreadDialog(threadId);
        return;
      }

      lastThreadRenameTapRef.current = {
        threadId,
        timestamp: currentTapTimestamp,
      };
    },
    [openRenameThreadDialog],
  );

  const { prewarmThreadDetail: prewarmThreadDetailForIntent, prewarmThreadDetailForActivation } =
    useThreadDetailPrewarm();
  const hoverPrewarmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelHoverPrewarm = useCallback(() => {
    if (hoverPrewarmTimerRef.current !== null) {
      clearTimeout(hoverPrewarmTimerRef.current);
      hoverPrewarmTimerRef.current = null;
    }
  }, []);
  useEffect(() => cancelHoverPrewarm, [cancelHoverPrewarm]);

  const scheduleThreadHoverPrewarm = useStableCallback((threadId: ThreadId) => {
    cancelHoverPrewarm();
    if (threadId === activeSidebarThreadId) {
      return;
    }
    if (hasThreadDetailResumeCursor(threadId)) {
      prewarmThreadDetailForIntent(threadId);
      return;
    }
    // Dwell guard so rapid mouse sweeps fire no requests while a brief pause before clicking warms the cold thread.
    hoverPrewarmTimerRef.current = setTimeout(() => {
      hoverPrewarmTimerRef.current = null;
      prewarmThreadDetailForActivation(threadId);
    }, 120);
  });

  const primeThreadActivation = useCallback(
    (event: ReactPointerEvent<HTMLElement>, threadId: ThreadId) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      cancelHoverPrewarm();
      prewarmThreadDetailForActivation(threadId);
      setOptimisticActiveThreadId(threadId);
    },
    [cancelHoverPrewarm, prewarmThreadDetailForActivation, setOptimisticActiveThreadId],
  );

  const prewarmSidebarViewTarget = useCallback(
    (view: SidebarView) => {
      if (view !== "groups" && view !== "threads") {
        return;
      }
      const target = view === "groups" ? resolveBackToGroupsTarget() : resolveBackToThreadsTarget();
      if (target.kind === "thread") {
        prewarmThreadDetailForActivation(ThreadId.makeUnsafe(target.threadId));
      }
    },
    [prewarmThreadDetailForActivation, resolveBackToGroupsTarget, resolveBackToThreadsTarget],
  );

  const handoffThread = useCallback(
    async (thread: Thread, target: ThreadHandoffTarget) => {
      try {
        await createThreadHandoff(thread, target.provider, target.instanceId);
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
    },
    [createThreadHandoff, t],
  );

  const continueHandoffInThread = useCallback(
    async (thread: Thread, target: ThreadHandoffTarget) => {
      try {
        await continueThreadHandoff(thread, target.provider, target.instanceId);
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
    },
    [continueThreadHandoff, t],
  );

  const forkThread = useCallback(
    async (thread: Thread, target: ForkThreadTarget) => {
      const api = readNativeApi();
      if (!api) return;
      const projectCwd = projectCwdById.get(thread.projectId) ?? null;
      const needsRootBranch = !thread.branch && projectCwd !== null;
      // Promise chains, not try/catch: React Compiler bails out on value blocks inside a try statement.
      await (
        needsRootBranch
          ? queryClient
              .fetchQuery(gitBranchesQueryOptions(projectCwd))
              .then((result) => result.branches)
              .catch(() => null)
          : Promise.resolve(null)
      )
        .then((branches) =>
          dispatchThreadFork({
            api,
            sourceThread: thread,
            target,
            rootBranch: resolveComposerSlashRootBranch({
              branches,
              activeProjectCwd: projectCwd,
              activeThreadBranch: thread.branch,
            }),
            modelSelection: thread.modelSelection,
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
          }),
        )
        .then(async (nextThreadId) => {
          syncServerShellSnapshot(await api.orchestration.getShellSnapshot());
          await navigate({ to: "/$threadId", params: { threadId: nextThreadId } });
        })
        .catch((error: unknown) => {
          toastManager.add({
            type: "error",
            title: t("workspace:couldNotForkThread"),
            description:
              error instanceof Error
                ? error.message
                : t("workspace:anErrorOccurredWhileCreatingTheForkedThread"),
          });
        });
    },
    [navigate, projectCwdById, queryClient, syncServerShellSnapshot, t],
  );

  const postGroupPickupMessage = useCallback(
    async (coordinatorThreadId: ThreadId, text: string): Promise<boolean> => {
      return postGroupPickup(
        coordinatorThreadId,
        text,
        t("workspace:hubVerifyPickup"),
        (error, retry) => {
          toastManager.add({
            type: "error",
            title: t("workspace:couldNotNotifyTheCoordinator"),
            description:
              error instanceof Error ? error.message : t("common:proposedPlan_unknownError"),
            actionProps: { children: t("workspace:hubCheckRetry"), onClick: () => void retry() },
          });
        },
      );
    },
    [t],
  );

  const continueThreadAsGroup = useCallback(
    async (thread: Thread) => {
      const api = readNativeApi();
      if (!api?.projectAgent) return;
      const repo = useStore.getState().projects.find((project) => project.id === thread.projectId);
      if (
        !repo ||
        !(await api.dialogs.confirm(
          t("workspace:confirmNewHubHandoff", {
            repo: repo.name,
            hub: thread.title ?? t("workspace:newHub"),
          }),
        )) ||
        api !== readNativeApi()
      )
        return;
      const requestedId = newProjectId();
      const groupId = await createGroupProject({
        projectId: requestedId,
        title: thread.title ?? t("workspace:newHub"),
      }).catch(() => null);
      if (groupId && groupId !== requestedId) {
        toastManager.add({ type: "error", title: t("workspace:hubDuplicate") });
        return;
      }
      if (!groupId) {
        toastManager.add({
          type: "error",
          title: t("workspace:unableToCreateHub"),
          description: t("workspace:theHubsWorkspaceIsNotReadyYetTryAgain"),
        });
        return;
      }
      if (api !== readNativeApi()) return;
      const overview = await api.projectAgent
        .linkProject({
          requestId: randomUUID(),
          projectId: groupId,
          linkedProjectId: thread.projectId,
        })
        .catch(() => null);
      if (!overview) {
        toastManager.add({
          type: "error",
          title: t("workspace:hubCreatedButTheProjectCouldNotBeLinked"),
          description: t("workspace:linkTheRepositoryFromTheHubSSettingsInstead"),
        });
      }
      setProjectAgentDialogState({
        projectId: groupId,
        mode: "onboarding",
        ...(overview ? { firstMessage: groupPickupMessageText(thread) } : {}),
        discardable: true,
      });
    },
    [t, setProjectAgentDialogState],
  );

  const moveThreadToGroup = useCallback(
    async (thread: Thread, targetGroupProjectId: ProjectId) => {
      const api = readNativeApi();
      if (!api?.projectAgent) return;
      const currentProjects = useStore.getState().projects;
      const hub = currentProjects.find((project) => project.id === targetGroupProjectId);
      const repo = currentProjects.find((project) => project.id === thread.projectId);
      if (
        !hub ||
        !repo ||
        !(await api.dialogs.confirm(
          t("workspace:confirmHubHandoff", { hub: hub.name, repo: repo.name }),
        )) ||
        api !== readNativeApi()
      )
        return;
      const current = await api.projectAgent
        .getOverview({ projectId: targetGroupProjectId })
        .catch(() => null);
      if (api !== readNativeApi()) return;
      const overview = current?.linkedProjectIds.includes(thread.projectId)
        ? current
        : await api.projectAgent
            .linkProject({
              requestId: randomUUID(),
              projectId: targetGroupProjectId,
              linkedProjectId: thread.projectId,
            })
            .catch(() => null);
      if (!overview) {
        toastManager.add({
          type: "error",
          title: t("workspace:couldNotMoveTheThreadToTheHub"),
          description: t("workspace:theProjectMayAlreadyBeLinkedToThatHub"),
        });
        return;
      }
      if (api !== readNativeApi()) return;
      const coordinatorThreadId = overview.config?.coordinatorThreadId;
      if (coordinatorThreadId) {
        await postGroupPickupMessage(coordinatorThreadId, groupPickupMessageText(thread));
      } else {
        toastManager.add({
          type: "info",
          title: t("workspace:projectLinked"),
          description: t("workspace:setUpTheHubSCoordinatorToHandThe"),
        });
      }
    },
    [postGroupPickupMessage, t],
  );

  const activateThreadRow = useCallback(
    (threadId: ThreadId, row: HTMLElement) => {
      const viewport = row.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
      pendingThreadRowAnchorRef.current =
        viewport && threadId !== routeThreadId
          ? {
              threadId,
              row,
              viewport,
              top: row.getBoundingClientRect().top,
              scrollTop: viewport.scrollTop,
            }
          : null;
      activateThreadFromSidebarIntent(threadId);
    },
    [activateThreadFromSidebarIntent, routeThreadId],
  );

  const openThreadPullRequest = useCallback(
    (
      event: MouseEvent<HTMLElement>,
      thread: SidebarThreadSummary,
      pr: OrchestrationThreadPullRequest,
    ) => {
      const repository = parseGitHubRepositoryNameWithOwnerFromPullRequestUrl(pr.url);
      if (event.metaKey || event.ctrlKey || event.button === 1 || !repository) {
        openPrLink(event, pr.url);
        return;
      }
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      activateThreadFromSidebarIntent(thread.id);
      openRightDockPane(thread.id, {
        kind: "pullRequest",
        pullRequestProjectId: thread.projectId,
        pullRequestRepository: repository,
        pullRequestNumber: pr.number,
        pullRequestInitialTab: "summary",
      });
    },
    [activateThreadFromSidebarIntent, openPrLink, openRightDockPane],
  );

  const handleThreadClick = useCallback(
    (
      event: MouseEvent<HTMLElement>,
      threadId: ThreadId,
      orderedProjectThreadIds: readonly ThreadId[],
    ) => {
      const isMac = isMacNavigatorPlatform();
      const isModClick = isMac ? event.metaKey : event.ctrlKey;
      const isShiftClick = event.shiftKey;

      if (isModClick) {
        event.preventDefault();
        toggleThreadSelection(threadId);
        return;
      }

      if (isShiftClick) {
        event.preventDefault();
        rangeSelectTo(threadId, orderedProjectThreadIds);
        return;
      }

      activateThreadRow(threadId, event.currentTarget);
    },
    [activateThreadRow, rangeSelectTo, toggleThreadSelection],
  );

  const openNewCoordinator = useStableCallback((coordinatorThreadId: ThreadId) => {
    pendingCoordinatorActivationRef.current?.cancel();
    pendingCoordinatorActivationRef.current = {
      pathname,
      cancel: activateThreadWhenHydrated({
        hasThread: () =>
          useStore.getState().sidebarThreadSummaryById[coordinatorThreadId] !== undefined,
        subscribe: (listener) => useStore.subscribe(listener),
        // The intent path resolves against the summary map captured at render; a thread this dialog creates hydrates later, so wait for its row.
        activate: () => {
          prewarmThreadDetailForIntent(coordinatorThreadId);
          setOptimisticActiveThreadId(coordinatorThreadId);
          setSelectionAnchor(coordinatorThreadId);
          openChatThreadPage(coordinatorThreadId);
          rememberLastThreadRouteNow({ threadId: coordinatorThreadId });
          void navigate({
            to: "/$threadId",
            params: { threadId: coordinatorThreadId },
            search: (previous) => ({ ...previous, splitViewId: undefined }),
          });
        },
      }),
    };
  });

  return {
    openPrLink,
    handleImportThread,
    commitRename,
    openRenameThreadDialog,
    handleThreadRenamePointerUp,
    cancelHoverPrewarm,
    scheduleThreadHoverPrewarm,
    primeThreadActivation,
    prewarmSidebarViewTarget,
    handoffThread,
    continueHandoffInThread,
    forkThread,
    postGroupPickupMessage,
    continueThreadAsGroup,
    moveThreadToGroup,
    activateThreadRow,
    openThreadPullRequest,
    handleThreadClick,
    openNewCoordinator,
  };
}
