import {
  type CollisionDetection,
  type DragCancelEvent,
  type DragEndEvent,
  type DragStartEvent,
  PointerSensor,
  closestCorners,
  pointerWithin,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  MAX_PINNED_PROJECTS,
  type OrchestrationShellSnapshot,
  ProjectId,
  type ServerProviderStatus,
  type ServerSettingsView,
  type SpaceId,
  type ThreadId,
} from "@qooqi/contracts";
import { isSidechatThread } from "@qooqi/shared/sidechatThread";
import { type useQueryClient } from "@tanstack/react-query";
import { type useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useTranslation } from "~/i18n";
import { CATALOG_OPEN_EVENT } from "~/lib/projectCatalog/navigation";
import { type CheckoutRef } from "~/lib/projectCatalog/model";
import { type AppSettings, type NewChatDefault } from "../appSettings";
import {
  type CreateProjectSubmitOptions,
  type CreateProjectSubmitValue,
} from "../components/CreateProjectDialog";
import { type EditProjectValue } from "../components/EditProjectDialog";
import {
  findWorkspaceRootMatch,
  isLatestPinnedProjectMutation,
  recoverExistingAddProjectTarget,
  runExclusiveProjectAddition,
  sortThreadsForSidebar,
} from "../components/Sidebar.logic";
import { resolveGroupChatTargetProjectId } from "../components/SidebarGroupsSurface.logic";
import {
  ADD_PROJECT_SNAPSHOT_CATCH_UP_DELAY_MS,
  ADD_PROJECT_SNAPSHOT_CATCH_UP_MAX_ATTEMPTS,
} from "../components/SidebarThreadMeta";
import { toastManager } from "../components/ui/toast";
import { useComposerDraftStore } from "../composerDraftStore";
import { readExecutionContext } from "../lib/hosts/executionContext";
import {
  dispatchSelectedWorkspaceChatCreation,
  openWorkspacePath,
} from "../lib/hosts/workspaceCommands";
import {
  readAvailableWorkspaceNavigation,
  type WorkspaceSession,
} from "../lib/hosts/workspaceSessions";
import { type WorkspaceProjectEntry } from "../lib/hosts/workspaceSidebar";
import {
  buildGitHubProjectProvisionRequest,
  recoverGitHubProjectRegistration,
  runProjectProvisionWithCancellationRecovery,
} from "../lib/githubProjectProvisioning";
import {
  createOrRecoverProjectFromPath,
  PROJECT_CREATE_EXISTING_SYNC_ERROR,
} from "../lib/projectCreation";
import { waitForRecoverableProjectInReadModel } from "../lib/projectCreateRecovery";
import { prefetchModelsForNewThread } from "../lib/providerModelPrefetch";
import {
  resolveCurrentProjectTargetId,
  resolveLatestProjectTargetIdWithFallback,
  resolveNewThreadTarget,
} from "../lib/projectShortcutTargets";
import { hasReconciledServerProviderStatuses } from "../lib/serverReactQuery";
import { type StartContainerChatResult } from "../lib/startContainerChat";
import { newCommandId } from "../lib/utils";
import { readNativeApi } from "../nativeApi";
import { reconcileOptimisticPinState } from "../pinning.logic";
import { usePinnedProjectsStore } from "../pinnedProjectsStore";
import { useProjectEnvironmentStore } from "../projectEnvironmentStore";
import { useStore } from "../store";
import { deepEqualJson } from "../storeNormalization";
import { isSidebarThreadVisible } from "../storeSelectors";
import type { Project, SidebarThreadSummary } from "../types";

export interface UseSidebarProjectActionsInput {
  readonly projects: readonly Project[];
  readonly projectById: ReadonlyMap<ProjectId, Project>;
  readonly activeRouteProject: Project | null;
  readonly activeSpaceId: SpaceId | null;
  readonly ordinarySpaceProjects: readonly Project[];
  readonly groupProjects: readonly Project[];
  readonly remoteProjects: readonly WorkspaceProjectEntry[];
  readonly workspaceProjects: readonly WorkspaceProjectEntry[];
  readonly allProjectsExpanded: boolean;
  readonly focusedProjectId: ProjectId | null;
  readonly latestProjectId: ProjectId | null;
  readonly projectLastActivityAt: ReadonlyMap<ProjectId, string>;
  readonly displaySidebarThreads: readonly SidebarThreadSummary[];
  readonly sidebarThreads: readonly SidebarThreadSummary[];
  readonly appSettings: AppSettings;
  readonly serverSettings: ServerSettingsView | undefined;
  readonly newChatDefault: NewChatDefault;
  readonly providerStatuses: readonly ServerProviderStatus[];
  readonly serverCwd: string | null;
  readonly pathname: string;
  readonly activeWorkspaceSearch: string;
  readonly workspaceSessions: readonly WorkspaceSession[];
  readonly isOnGroups: boolean;
  readonly threadsHydrated: boolean;
  readonly selectedThreadCount: number;
  readonly clearSelection: () => void;
  readonly toggleProject: (projectId: ProjectId) => void;
  readonly setProjectExpanded: (projectId: ProjectId, expanded: boolean) => void;
  readonly setAllProjectsExpanded: (expanded: boolean) => void;
  readonly collapseProjectsExcept: (projectId: ProjectId | null) => void;
  readonly reorderProjects: (activeId: ProjectId, overId: ProjectId) => void;
  readonly renameProjectLocally: (projectId: ProjectId, name: string | null) => void;
  readonly setProjectAppearanceLocally: (
    projectId: ProjectId,
    appearance: NonNullable<Project["appearance"]> | null,
  ) => void;
  readonly syncServerShellSnapshot: (snapshot: OrchestrationShellSnapshot) => void;
  readonly handleSelectSpaceForIncomingProject: (spaceId: SpaceId | null) => void;
  readonly handleNewThread: (
    projectId: ProjectId,
    options?: { entryPoint?: "chat" | "terminal" },
  ) => Promise<ThreadId | null>;
  readonly handleNewChat: (options?: { fresh?: boolean }) => Promise<StartContainerChatResult>;
  readonly handleNewGroupChat: (
    projectId: ProjectId,
    options?: { fresh?: boolean },
  ) => Promise<StartContainerChatResult>;
  readonly setCreateProjectDialogOpen: (open: boolean) => void;
  readonly setWorkspaceProjectOrder: React.Dispatch<React.SetStateAction<readonly string[]>>;
  readonly setCollapsedWorkspaceProjects: React.Dispatch<React.SetStateAction<readonly string[]>>;
  readonly optimisticPinnedStateByProjectId: ReadonlyMap<ProjectId, boolean>;
  readonly setOptimisticPinnedStateByProjectId: React.Dispatch<
    React.SetStateAction<ReadonlyMap<ProjectId, boolean>>
  >;
  readonly navigate: ReturnType<typeof useNavigate>;
  readonly queryClient: ReturnType<typeof useQueryClient>;
}

export function useSidebarProjectActions(input: UseSidebarProjectActionsInput) {
  const { t } = useTranslation();
  const {
    projects,
    projectById,
    activeRouteProject,
    activeSpaceId,
    ordinarySpaceProjects,
    groupProjects,
    remoteProjects,
    workspaceProjects,
    allProjectsExpanded,
    focusedProjectId,
    latestProjectId,
    projectLastActivityAt,
    displaySidebarThreads,
    sidebarThreads,
    appSettings,
    serverSettings,
    newChatDefault,
    providerStatuses,
    serverCwd,
    pathname,
    activeWorkspaceSearch,
    workspaceSessions,
    isOnGroups,
    threadsHydrated,
    selectedThreadCount,
    clearSelection,
    toggleProject,
    setProjectExpanded,
    setAllProjectsExpanded,
    collapseProjectsExcept,
    reorderProjects,
    renameProjectLocally,
    setProjectAppearanceLocally,
    syncServerShellSnapshot,
    handleSelectSpaceForIncomingProject,
    handleNewThread,
    handleNewChat,
    handleNewGroupChat,
    setCreateProjectDialogOpen,
    setWorkspaceProjectOrder,
    setCollapsedWorkspaceProjects,
    optimisticPinnedStateByProjectId,
    setOptimisticPinnedStateByProjectId,
    navigate,
    queryClient,
  } = input;

  const hideAutomationRunThreads = !appSettings.showAutomationRunThreads;
  const pinProjectLocally = usePinnedProjectsStore((store) => store.pinProject);
  const unpinProject = usePinnedProjectsStore((store) => store.unpinProject);

  const projectAdditionLockRef = useRef(false);
  const dragInProgressRef = useRef(false);
  const suppressProjectClickAfterDragRef = useRef(false);
  const optimisticPinnedStateByProjectIdRef = useRef(new Map<ProjectId, boolean>());
  const latestPinnedMutationVersionByProjectIdRef = useRef(new Map<ProjectId, number>());
  const projectByIdRef = useRef(projectById);
  useEffect(() => {
    projectByIdRef.current = projectById;
  }, [projectById]);

  const setOptimisticProjectPinned = useCallback(
    (projectId: ProjectId, isPinned: boolean) => {
      optimisticPinnedStateByProjectIdRef.current.set(projectId, isPinned);
      setOptimisticPinnedStateByProjectId((current) => {
        if (current.get(projectId) === isPinned) {
          return current;
        }
        const next = new Map(current);
        next.set(projectId, isPinned);
        return next;
      });
    },
    [setOptimisticPinnedStateByProjectId],
  );
  const clearOptimisticProjectPinned = useCallback(
    (projectId: ProjectId) => {
      optimisticPinnedStateByProjectIdRef.current.delete(projectId);
      setOptimisticPinnedStateByProjectId((current) => {
        if (!current.has(projectId)) {
          return current;
        }
        const next = new Map(current);
        next.delete(projectId);
        return next;
      });
    },
    [setOptimisticPinnedStateByProjectId],
  );
  const dispatchProjectPinnedState = useCallback(
    async (projectId: ProjectId, isPinned: boolean) => {
      const api = readNativeApi();
      if (!api) return;
      await api.orchestration.dispatchCommand({
        type: "project.meta.update",
        commandId: newCommandId(),
        projectId,
        isPinned,
      });
    },
    [],
  );
  const setProjectPinned = useCallback(
    async (projectId: ProjectId, isPinned: boolean) => {
      const api = readNativeApi();
      if (!api) return;
      const project = projectByIdRef.current.get(projectId);
      if (!project || project.kind !== "project") {
        return;
      }
      const requestVersion =
        (latestPinnedMutationVersionByProjectIdRef.current.get(projectId) ?? 0) + 1;
      latestPinnedMutationVersionByProjectIdRef.current.set(projectId, requestVersion);

      setOptimisticProjectPinned(projectId, isPinned);
      if (isPinned) {
        const accepted = pinProjectLocally(projectId);
        if (!accepted) {
          clearOptimisticProjectPinned(projectId);
          toastManager.add({
            type: "warning",
            title: t("workspace:toast_projectPinLimitReached"),
            description: t("workspace:youCanPinUpToProjects", {
              value0: MAX_PINNED_PROJECTS,
            }),
          });
          return;
        }
      } else {
        unpinProject(projectId);
      }

      try {
        await dispatchProjectPinnedState(projectId, isPinned);
      } catch (error) {
        if (
          !isLatestPinnedProjectMutation({
            projectId,
            requestVersion,
            latestMutationVersionByProjectId: latestPinnedMutationVersionByProjectIdRef.current,
          })
        ) {
          return;
        }

        const confirmedPinned = projectByIdRef.current.get(projectId)?.isPinned === true;
        if (confirmedPinned) {
          pinProjectLocally(projectId);
        } else {
          unpinProject(projectId);
        }
        clearOptimisticProjectPinned(projectId);
        throw error;
      }
    },
    [
      clearOptimisticProjectPinned,
      dispatchProjectPinnedState,
      pinProjectLocally,
      setOptimisticProjectPinned,
      unpinProject,
      t,
    ],
  );
  const toggleProjectPinned = useCallback(
    (projectId: ProjectId) => {
      const optimisticPinned = optimisticPinnedStateByProjectIdRef.current.get(projectId);
      const locallyPinned = usePinnedProjectsStore.getState().pinnedProjectIds.includes(projectId);
      const serverPinned = projectByIdRef.current.get(projectId)?.isPinned === true;
      const isPinned = optimisticPinned ?? (locallyPinned || serverPinned);
      void setProjectPinned(projectId, !isPinned).catch((error) => {
        console.error("Failed to update pinned project state", {
          projectId,
          error,
        });
        toastManager.add({
          type: "error",
          title: isPinned
            ? t("workspace:toast_unableToUnpinProject")
            : t("workspace:toast_unableToPinProject"),
          description: error instanceof Error ? error.message : undefined,
        });
      });
    },
    [setProjectPinned, t],
  );
  useEffect(() => {
    if (optimisticPinnedStateByProjectId.size === 0) {
      return;
    }

    const serverPinnedStateByProjectId = new Map(
      projects.map((project) => [project.id, project.isPinned === true] as const),
    );
    const settle = window.setTimeout(() => {
      const settledMirrorIds = reconcileOptimisticPinState({
        optimisticPinnedStateById: optimisticPinnedStateByProjectIdRef.current,
        serverPinnedStateById: serverPinnedStateByProjectId,
      }).settledIds;
      for (const projectId of settledMirrorIds) {
        optimisticPinnedStateByProjectIdRef.current.delete(projectId);
      }
      setOptimisticPinnedStateByProjectId(
        (current) =>
          reconcileOptimisticPinState({
            optimisticPinnedStateById: current,
            serverPinnedStateById: serverPinnedStateByProjectId,
          }).optimisticPinnedStateById,
      );
    }, 0);
    return () => window.clearTimeout(settle);
  }, [optimisticPinnedStateByProjectId, projects, setOptimisticPinnedStateByProjectId]);

  const focusMostRecentThreadForProject = useStableCallback((projectId: ProjectId) => {
    const latestThread = sortThreadsForSidebar(
      displaySidebarThreads.filter(
        (thread) =>
          thread.projectId === projectId &&
          isSidebarThreadVisible(thread, { hideAutomationRunThreads }),
      ),
      appSettings.sidebarThreadSortOrder,
      { attentionFirst: appSettings.sidebarThreadAttentionFirst },
    )[0];
    if (!latestThread) return;

    void navigate({
      to: "/$threadId",
      params: { threadId: latestThread.id },
    });
  });

  const openOrCreateProjectThreadFromSnapshot = useCallback(
    async (projectId: ProjectId, snapshot: OrchestrationShellSnapshot): Promise<boolean> => {
      // The store may hold events newer than this response, so rank candidates from the normalized summary, including visits.
      const summaries = useStore.getState().sidebarThreadSummaryById;
      const latestThread = sortThreadsForSidebar(
        snapshot.threads
          .flatMap((thread) => {
            const summary = summaries[thread.id];
            return summary ? [summary] : [];
          })
          .filter(
            (thread) =>
              thread.projectId === projectId &&
              !thread.parentThreadId &&
              (thread.archivedAt ?? null) === null &&
              thread.snoozedUntil == null &&
              !isSidechatThread(thread),
          ),
        appSettings.sidebarThreadSortOrder,
        { attentionFirst: appSettings.sidebarThreadAttentionFirst },
      )[0];
      if (latestThread) {
        await navigate({
          to: "/$threadId",
          params: { threadId: latestThread.id },
        });
        return true;
      }

      return (await handleNewThread(projectId).catch(() => null)) !== null;
    },
    [
      appSettings.sidebarThreadAttentionFirst,
      appSettings.sidebarThreadSortOrder,
      handleNewThread,
      navigate,
    ],
  );

  const openExistingProjectFromSnapshot = useCallback(
    async (projectId: ProjectId, snapshot: OrchestrationShellSnapshot): Promise<boolean> => {
      const existingProject =
        snapshot.projects.find((candidate) => candidate.id === projectId) ?? null;
      if (!existingProject) {
        return false;
      }

      // The store may hold events newer than this response, so rank candidates from the normalized summary, including visits.
      const summaries = useStore.getState().sidebarThreadSummaryById;
      const latestThread = sortThreadsForSidebar(
        snapshot.threads
          .flatMap((thread) => {
            const summary = summaries[thread.id];
            return summary ? [summary] : [];
          })
          .filter(
            (thread) =>
              thread.projectId === projectId &&
              !thread.parentThreadId &&
              (thread.archivedAt ?? null) === null &&
              thread.snoozedUntil == null,
          ),
        appSettings.sidebarThreadSortOrder,
        { attentionFirst: appSettings.sidebarThreadAttentionFirst },
      )[0];
      if (latestThread) {
        await navigate({
          to: "/$threadId",
          params: { threadId: latestThread.id },
        });
        return true;
      }

      setProjectExpanded(projectId, true);
      return (await handleNewThread(projectId).catch(() => null)) !== null;
    },
    [
      appSettings.sidebarThreadAttentionFirst,
      appSettings.sidebarThreadSortOrder,
      handleNewThread,
      navigate,
      setProjectExpanded,
    ],
  );

  const waitForProjectInSnapshot = useCallback(
    async (
      api: NonNullable<ReturnType<typeof readNativeApi>>,
      projectId: ProjectId,
      workspaceRoot?: string,
    ): Promise<{
      project: OrchestrationShellSnapshot["projects"][number] | null;
      snapshot: OrchestrationShellSnapshot | null;
    }> =>
      waitForRecoverableProjectInReadModel({
        projectId,
        ...(workspaceRoot ? { workspaceRoot } : {}),
        loadSnapshot: () => api.orchestration.getShellSnapshot().catch(() => null),
        maxAttempts: ADD_PROJECT_SNAPSHOT_CATCH_UP_MAX_ATTEMPTS,
        delayMs: ADD_PROJECT_SNAPSHOT_CATCH_UP_DELAY_MS,
      }),
    [],
  );

  const waitForProjectWorkspaceRootInSnapshot = useCallback(
    async (
      api: NonNullable<ReturnType<typeof readNativeApi>>,
      workspaceRoot: string,
    ): Promise<{
      project: OrchestrationShellSnapshot["projects"][number] | null;
      snapshot: OrchestrationShellSnapshot | null;
    }> =>
      waitForRecoverableProjectInReadModel({
        workspaceRoot,
        loadSnapshot: () => api.orchestration.getShellSnapshot().catch(() => null),
        maxAttempts: ADD_PROJECT_SNAPSHOT_CATCH_UP_MAX_ATTEMPTS,
        delayMs: ADD_PROJECT_SNAPSHOT_CATCH_UP_DELAY_MS,
      }),
    [],
  );

  const recoverExistingProjectFromServer = useCallback(
    async (
      api: NonNullable<ReturnType<typeof readNativeApi>>,
      projectId: ProjectId,
    ): Promise<boolean> => {
      const { project, snapshot } = await waitForProjectInSnapshot(api, projectId);
      if (snapshot) {
        syncServerShellSnapshot(snapshot);
      }
      if (!project || !snapshot) {
        return false;
      }

      return openExistingProjectFromSnapshot(project.id, snapshot);
    },
    [openExistingProjectFromSnapshot, syncServerShellSnapshot, waitForProjectInSnapshot],
  );

  const recoverExistingProjectByWorkspaceRootFromServer = useCallback(
    async (
      api: NonNullable<ReturnType<typeof readNativeApi>>,
      workspaceRoot: string,
    ): Promise<boolean> => {
      const { project, snapshot } = await waitForProjectWorkspaceRootInSnapshot(api, workspaceRoot);
      if (snapshot) {
        syncServerShellSnapshot(snapshot);
      }
      if (!project || !snapshot) {
        return false;
      }

      return openExistingProjectFromSnapshot(project.id, snapshot);
    },
    [
      openExistingProjectFromSnapshot,
      syncServerShellSnapshot,
      waitForProjectWorkspaceRootInSnapshot,
    ],
  );

  const handleOpenProjectFromSearch = useStableCallback((projectId: string) => {
    const typedProjectId = ProjectId.makeUnsafe(projectId);
    const hasProjectThread = sidebarThreads.some(
      (thread) =>
        thread.projectId === typedProjectId &&
        isSidebarThreadVisible(thread, { hideAutomationRunThreads }),
    );
    if (hasProjectThread) {
      focusMostRecentThreadForProject(typedProjectId);
      return;
    }

    void handleNewThread(typedProjectId);
  });

  useEffect(() => {
    if (!threadsHydrated) return;
    const open = (ref: CheckoutRef | null) => {
      if (!ref || ref.environmentId !== readExecutionContext()?.execution.environmentId) return;
      if (!projects.some((project) => project.id === ref.projectId)) {
        toastManager.add({
          type: "error",
          title: "This checkout is no longer available on this computer",
        });
        return;
      }
      handleOpenProjectFromSearch(ref.projectId);
    };
    const listener = (event: Event) => open((event as CustomEvent<CheckoutRef>).detail);
    window.addEventListener(CATALOG_OPEN_EVENT, listener);
    return () => {
      window.removeEventListener(CATALOG_OPEN_EVENT, listener);
    };
  }, [threadsHydrated, projects, handleOpenProjectFromSearch]);

  const handleCreateHomeChat = useCallback(async () => {
    await handleNewChat();
  }, [handleNewChat]);

  const addProjectFromPath = useCallback(
    async (
      rawCwd: string,
      options: {
        name?: string;
        createIfMissing?: boolean;
        spaceId?: SpaceId | null;
        additionalFolders?: ReadonlyArray<string>;
      } = {},
    ) => {
      const cwd = rawCwd.trim();
      if (!cwd) {
        throw new Error("Project folder path is empty.");
      }
      const api = readNativeApi();
      if (!api) {
        throw new Error("The app server is unavailable.");
      }

      // Nested function because React Compiler cannot lower a throw or value block inside try, and one makes the whole Sidebar bail out.
      const additionalFolders = options.additionalFolders ?? [];
      const runAddProject = async () => {
        const existing = findWorkspaceRootMatch(projects, cwd, (project) => project.cwd);
        // A multi-folder project never reopens an existing one: that would drop its extra
        // folders. The create below reports the conflict instead.
        const existingRecovery = await recoverExistingAddProjectTarget({
          existingProjectId: additionalFolders.length > 0 ? undefined : existing?.id,
          workspaceRoot: cwd,
          recoverByProjectId: (projectId) => recoverExistingProjectFromServer(api, projectId),
          recoverByWorkspaceRoot: (workspaceRoot) =>
            recoverExistingProjectByWorkspaceRootFromServer(api, workspaceRoot),
        });
        if (existingRecovery === "recovered") {
          return;
        }
        if (existing) {
          // Local project state can briefly outlive project.deleted; continue to project.create so re-adding the folder revives it.
        }

        const creationResult = await createOrRecoverProjectFromPath({
          api,
          workspaceRoot: cwd,
          ...(options.name ? { name: options.name } : {}),
          ...(additionalFolders.length > 0 ? { additionalFolders } : {}),
          ...(options.createIfMissing === undefined
            ? {}
            : { createIfMissing: options.createIfMissing }),
          ...(options.spaceId === undefined ? {} : { spaceId: options.spaceId }),
          newChatDefault,
          loadSnapshot: () => api.orchestration.getShellSnapshot().catch(() => null),
          maxAttempts: ADD_PROJECT_SNAPSHOT_CATCH_UP_MAX_ATTEMPTS,
          delayMs: ADD_PROJECT_SNAPSHOT_CATCH_UP_DELAY_MS,
        });
        if (creationResult.snapshot) {
          syncServerShellSnapshot(creationResult.snapshot);
        }
        if (creationResult.project && creationResult.snapshot) {
          const recovered = creationResult.created
            ? await openOrCreateProjectThreadFromSnapshot(
                creationResult.project.id,
                creationResult.snapshot,
              )
            : await openExistingProjectFromSnapshot(
                creationResult.project.id,
                creationResult.snapshot,
              );
          if (recovered) {
            return;
          }
          if (creationResult.created) {
            throw new Error("Project creation was superseded before its chat opened.");
          }
        }

        if (!creationResult.created) {
          const recovered = await recoverExistingProjectFromServer(api, creationResult.projectId);
          if (recovered) {
            return;
          }
          throw new Error(PROJECT_CREATE_EXISTING_SYNC_ERROR);
        }

        // The command already committed; if the projection snapshot is slow, continue locally instead of showing a false sync error.
        setProjectExpanded(creationResult.projectId, true);
        const threadId = await handleNewThread(creationResult.projectId).catch(() => null);
        if (!threadId) {
          throw new Error("Project creation was superseded before its chat opened.");
        }
      };

      await runExclusiveProjectAddition(projectAdditionLockRef, runAddProject);
    },
    [
      handleNewThread,
      newChatDefault,
      projects,
      recoverExistingProjectFromServer,
      recoverExistingProjectByWorkspaceRootFromServer,
      openOrCreateProjectThreadFromSnapshot,
      openExistingProjectFromSnapshot,
      setProjectExpanded,
      syncServerShellSnapshot,
    ],
  );

  const handleStartAddProject = useCallback(() => {
    setCreateProjectDialogOpen(true);
  }, [setCreateProjectDialogOpen]);

  const activeSpaceProjects = useMemo(
    () => ordinarySpaceProjects.filter((project) => (project.spaceId ?? null) === activeSpaceId),
    [activeSpaceId, ordinarySpaceProjects],
  );
  const currentProjectShortcutTargetId = useMemo(
    () => resolveCurrentProjectTargetId(activeSpaceProjects, focusedProjectId),
    [activeSpaceProjects, focusedProjectId],
  );
  const latestUsableProjectId = useMemo(
    () =>
      resolveLatestProjectTargetIdWithFallback(
        activeSpaceProjects,
        latestProjectId,
        projectLastActivityAt,
      ),
    [activeSpaceProjects, latestProjectId, projectLastActivityAt],
  );
  const primaryNewThreadTarget = useMemo(
    () =>
      resolveNewThreadTarget({
        currentProjectId: currentProjectShortcutTargetId,
        latestUsableProjectId,
      }),
    [currentProjectShortcutTargetId, latestUsableProjectId],
  );

  const prefetchModelsForProjectNewThread = useCallback(
    (projectId: ProjectId, options?: { includeDroid?: boolean; passive?: boolean }) => {
      const project = projects.find((candidate) => candidate.id === projectId);
      if (!project) {
        return;
      }

      const draftStore = useComposerDraftStore.getState();
      const draftThread = draftStore.getDraftThreadByProjectId(projectId, "chat");
      const draftComposer = draftThread
        ? (draftStore.draftsByThreadId[draftThread.threadId] ?? null)
        : null;
      prefetchModelsForNewThread(queryClient, {
        settings: appSettings,
        newChatDefault,
        serverSettings: serverSettings ?? null,
        hiddenProviders: appSettings.hiddenProviders,
        draftActiveProvider: draftComposer?.activeProvider ?? null,
        stickyActiveProvider: draftStore.stickyActiveProvider,
        projectDefaultProvider: project.defaultModelSelection?.provider ?? null,
        projectCwd: project.cwd,
        draftWorktreePath: draftThread?.worktreePath ?? null,
        serverCwd,
        envMode:
          draftThread?.envMode ??
          useProjectEnvironmentStore.getState().envModeByProjectId[projectId] ??
          appSettings.defaultThreadEnvMode,
        providerStatuses,
        statusesReconciled: hasReconciledServerProviderStatuses(queryClient),
        providerOrder: appSettings.providerOrder,
        includeDroid: options?.includeDroid === true,
        passive: options?.passive === true,
      });
    },
    [
      appSettings,
      newChatDefault,
      projects,
      providerStatuses,
      queryClient,
      serverCwd,
      serverSettings,
    ],
  );

  const prefetchModelsForPrimaryNewThread = useStableCallback(() => {
    if (!primaryNewThreadTarget) {
      return;
    }
    // Idle hover or focus must not trigger Droid's expensive per-model ACP discovery; only the click path warms Droid.
    prefetchModelsForProjectNewThread(primaryNewThreadTarget.projectId, {
      passive: true,
    });
  });

  useEffect(() => {
    if (!primaryNewThreadTarget) {
      return;
    }
    prefetchModelsForProjectNewThread(primaryNewThreadTarget.projectId, {
      passive: true,
    });
  }, [prefetchModelsForProjectNewThread, primaryNewThreadTarget]);

  const handlePrimaryNewThread = useStableCallback(() => {
    if (pathname === "/remote") {
      const environmentId = new URLSearchParams(activeWorkspaceSearch).get("environment");
      const session = workspaceSessions.find(
        (entry) => entry.host.executionScope.environmentId === environmentId,
      );
      const navigation = session && readAvailableWorkspaceNavigation(session);
      if (!session || !navigation) {
        toastManager.add({
          type: "error",
          title: "Could not create chat",
          description: "Reconnect this computer before creating a chat.",
        });
        return;
      }
      void navigation
        .newChat(session.summary?.activeProjectId)
        .then((path) => openWorkspacePath(session, path))
        .catch((error: unknown) =>
          toastManager.add({
            type: "error",
            title: "Could not create chat",
            description: error instanceof Error ? error.message : "Try again.",
          }),
        );
      return;
    }
    const liveState = useStore.getState();
    // Hydration can change between rendering this button and its click; wait before warming models or treating an empty snapshot as no projects.
    if (!liveState.threadsHydrated) {
      return;
    }
    const liveTarget =
      primaryNewThreadTarget &&
      liveState.projects.some((project) => project.id === primaryNewThreadTarget.projectId)
        ? primaryNewThreadTarget
        : null;
    if (liveTarget) {
      prefetchModelsForProjectNewThread(liveTarget.projectId, { includeDroid: true });
      void handleNewThread(liveTarget.projectId);
      return;
    }

    handleStartAddProject();
  });

  const handleCreateProjectSubmit = useCallback(
    async (value: CreateProjectSubmitValue, options: CreateProjectSubmitOptions) => {
      const previousSpaceId = activeSpaceId;
      const existingProject =
        value.source === "local"
          ? findWorkspaceRootMatch(projects, value.workspaceRoot, (project) => project.cwd)
          : null;
      const destinationSpaceId = existingProject
        ? (existingProject.spaceId ?? null)
        : value.spaceId;
      const runCreateProject = async () => {
        if (value.source === "github") {
          const api = readNativeApi();
          if (!api) throw new Error("The app server is unavailable.");
          await runExclusiveProjectAddition(projectAdditionLockRef, async () => {
            const openProvisionedProject = async (
              projectId: ProjectId,
              workspaceRoot: string | undefined,
              waitForProject: typeof waitForProjectInSnapshot,
            ) => {
              const { project, snapshot } = await waitForProject(api, projectId, workspaceRoot);
              if (snapshot) {
                syncServerShellSnapshot(snapshot);
              }
              if (!project || !snapshot) return false;

              if (options.signal.aborted) return true;
              handleSelectSpaceForIncomingProject(project.spaceId ?? null);
              return openExistingProjectFromSnapshot(project.id, snapshot);
            };
            const request = buildGitHubProjectProvisionRequest(
              {
                operationId: value.operationId,
                repository: value.repository,
                destinationParent: value.destinationParent,
                directoryName: value.directoryName,
              },
              value.spaceId,
            );
            const provision = await runProjectProvisionWithCancellationRecovery({
              signal: options.signal,
              provision: () =>
                api.projects.provisionFromGitHub(request, { signal: options.signal }),
              // Cancellation can race the server's project.create commit; if that commit won, recover the project and report success.
              recoverCommittedProject: async () => {
                const { project, snapshot } = await recoverGitHubProjectRegistration(
                  request.projectId,
                  () => api.orchestration.getShellSnapshot().catch(() => null),
                );
                if (snapshot) syncServerShellSnapshot(snapshot);
                return Boolean(project);
              },
            });
            if (provision.status === "recovered") return;
            if (
              !(await openProvisionedProject(
                provision.result.projectId,
                undefined,
                waitForProjectInSnapshot,
              ))
            ) {
              throw new Error(
                "The GitHub project was added, but it has not synced into the sidebar yet. Try again in a moment.",
              );
            }
          });
        } else {
          handleSelectSpaceForIncomingProject(destinationSpaceId);
          await addProjectFromPath(value.workspaceRoot, {
            name: value.name,
            createIfMissing: value.createIfMissing,
            spaceId: value.spaceId,
            additionalFolders: value.additionalFolders,
          });
        }
      };

      // Keep the compiler-sensitive try block free of value and throw statements.
      try {
        await runCreateProject();
      } catch (error) {
        handleSelectSpaceForIncomingProject(previousSpaceId);
        throw error;
      }
    },
    [
      activeSpaceId,
      addProjectFromPath,
      handleSelectSpaceForIncomingProject,
      openExistingProjectFromSnapshot,
      projects,
      syncServerShellSnapshot,
      waitForProjectInSnapshot,
    ],
  );

  const projectDnDSensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 6 },
    }),
  );
  const projectCollisionDetection = useCallback<CollisionDetection>((args) => {
    const pointerCollisions = pointerWithin(args);
    if (pointerCollisions.length > 0) {
      return pointerCollisions;
    }

    return closestCorners(args);
  }, []);

  const [draggingProjectKey, setDraggingProjectKey] = useState<string | null>(null);
  const handleProjectDragStart = useCallback(
    (event: DragStartEvent) => {
      if (appSettings.sidebarProjectSortOrder !== "manual") {
        return;
      }
      setDraggingProjectKey(String(event.active.id));
      dragInProgressRef.current = true;
      suppressProjectClickAfterDragRef.current = true;
    },
    [appSettings.sidebarProjectSortOrder],
  );

  const handleProjectDragCancel = useCallback((_event: DragCancelEvent) => {
    setDraggingProjectKey(null);
    dragInProgressRef.current = false;
  }, []);

  const handleProjectDragEnd = useCallback(
    (event: DragEndEvent) => {
      setDraggingProjectKey(null);
      dragInProgressRef.current = false;
      if (
        appSettings.sidebarProjectSortOrder !== "manual" ||
        !event.over ||
        event.active.id === event.over.id
      )
        return;
      const keys = workspaceProjects.map((entry) => entry.key);
      const from = keys.indexOf(String(event.active.id));
      const to = keys.indexOf(String(event.over.id));
      if (from < 0 || to < 0) return;
      const [key] = keys.splice(from, 1);
      keys.splice(to, 0, key!);
      setWorkspaceProjectOrder(keys);
      const source = workspaceProjects[from]!;
      const target = workspaceProjects[to]!;
      if (!source.session && !target.session) reorderProjects(source.project.id, target.project.id);
    },
    [
      appSettings.sidebarProjectSortOrder,
      workspaceProjects,
      setWorkspaceProjectOrder,
      reorderProjects,
    ],
  );

  const handleProjectTitlePointerDownCapture = useCallback(() => {
    suppressProjectClickAfterDragRef.current = false;
  }, []);

  const handleProjectTitleClick = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>, projectId: ProjectId) => {
      if (dragInProgressRef.current) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (suppressProjectClickAfterDragRef.current) {
        // Consume the synthetic click emitted after a drag release.
        suppressProjectClickAfterDragRef.current = false;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (selectedThreadCount > 0) {
        clearSelection();
      }
      toggleProject(projectId);
    },
    [clearSelection, selectedThreadCount, toggleProject],
  );

  const handleProjectTitleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>, projectId: ProjectId) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      if (dragInProgressRef.current) {
        return;
      }
      toggleProject(projectId);
    },
    [toggleProject],
  );

  const handleEditProjectSave = useCallback(
    async (
      projectId: ProjectId,
      next: EditProjectValue,
      previous: {
        readonly localName: string | null;
        readonly additionalFolders: ReadonlyArray<string>;
      },
    ) => {
      const nextFolders = next.additionalFolders;
      if (nextFolders !== undefined && !deepEqualJson(nextFolders, previous.additionalFolders)) {
        const api = readNativeApi();
        if (!api) throw new Error(t("workspace:theAppServerIsUnavailable"));
        await api.orchestration.dispatchCommand({
          type: "project.meta.update",
          commandId: newCommandId(),
          projectId,
          additionalFolders: [...nextFolders],
        });
      }
      const previousLocalName = previous.localName;
      setProjectAppearanceLocally(projectId, next.appearance);
      const trimmed = next.name.trim();
      const normalizedPrevious = previousLocalName?.trim() ?? "";
      if (trimmed === normalizedPrevious) {
        return;
      }
      renameProjectLocally(projectId, trimmed.length > 0 ? trimmed : null);
    },
    [renameProjectLocally, setProjectAppearanceLocally, t],
  );

  const handleCreateGroupChat = useStableCallback(async (groupProjectId?: ProjectId) => {
    const targetProjectId =
      groupProjectId ??
      resolveGroupChatTargetProjectId({
        activeProject: activeRouteProject,
        groupProjects,
      });
    if (!targetProjectId) {
      void navigate({ to: "/hubs" });
      return;
    }
    await handleNewGroupChat(targetProjectId, { fresh: true });
  });

  const handleCreatePaletteChat = useStableCallback(async () => {
    try {
      if (
        await dispatchSelectedWorkspaceChatCreation(
          "chat.newChat",
          `${pathname}${activeWorkspaceSearch}`,
        )
      )
        return;
      if (isOnGroups) await handleCreateGroupChat();
      else await handleCreateHomeChat();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: "Could not create chat",
        description: error instanceof Error ? error.message : "Try again.",
      });
    }
  });

  const handleToggleProjects = useCallback(() => {
    if (allProjectsExpanded) {
      collapseProjectsExcept(focusedProjectId);
      setCollapsedWorkspaceProjects(remoteProjects.map((entry) => entry.key));
      return;
    }
    setAllProjectsExpanded(true);
    setCollapsedWorkspaceProjects([]);
  }, [
    allProjectsExpanded,
    collapseProjectsExcept,
    focusedProjectId,
    setAllProjectsExpanded,
    remoteProjects,
    setCollapsedWorkspaceProjects,
  ]);

  return {
    currentProjectShortcutTargetId,
    dragInProgressRef,
    suppressProjectClickAfterDragRef,
    draggingProjectKey,
    projectDnDSensors,
    projectCollisionDetection,
    toggleProjectPinned,
    handleOpenProjectFromSearch,
    handleCreateHomeChat,
    addProjectFromPath,
    handleStartAddProject,
    prefetchModelsForProjectNewThread,
    prefetchModelsForPrimaryNewThread,
    handlePrimaryNewThread,
    handleCreateProjectSubmit,
    handleProjectDragStart,
    handleProjectDragCancel,
    handleProjectDragEnd,
    handleProjectTitlePointerDownCapture,
    handleProjectTitleClick,
    handleProjectTitleKeyDown,
    handleEditProjectSave,
    handleCreatePaletteChat,
    handleToggleProjects,
  };
}
