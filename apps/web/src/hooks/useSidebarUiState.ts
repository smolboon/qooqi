import { type ThreadId } from "@qooqi/contracts";
import { startTransition, useCallback, useEffect, useState } from "react";
import type { LastThreadRoute } from "../chatRouteRestore";
import {
  normalizeSidebarProjectThreadListCwd,
  persistSidebarUiState,
  readSidebarUiState,
  subscribeSidebarUiState,
} from "../components/Sidebar.uiState";
import {
  type ActivityGroupMode,
  type ActivityScopeSelection,
  resolveActivityPriorityTier,
} from "../components/SidebarActivityView.logic";
import type { SidebarThreadSummary } from "../types";
import { useThreadStatusResolver } from "./useThreadStatusResolver";

export interface UseSidebarUiStateInput {
  readonly isOnSettings: boolean;
  readonly routeSplitViewId: string | undefined;
  readonly routeThreadId: ThreadId | null;
  readonly sidebarThreadSummaryById: Record<string, SidebarThreadSummary>;
  readonly markThreadUnread: (threadId: ThreadId) => void;
}

export function useSidebarUiState(input: UseSidebarUiStateInput) {
  const {
    isOnSettings,
    routeSplitViewId,
    routeThreadId,
    sidebarThreadSummaryById,
    markThreadUnread,
  } = input;

  const [threadListExtraPagesByProjectCwd, setThreadListExtraPagesByProjectCwd] = useState<
    ReadonlyMap<string, number>
  >(() => new Map(Object.entries(readSidebarUiState().projectThreadListExtraPagesByCwd)));
  const [chatSectionExpanded, setChatSectionExpanded] = useState(
    () => readSidebarUiState().chatSectionExpanded,
  );
  const [chatThreadListExtraPages, setChatThreadListExtraPages] = useState(
    () => readSidebarUiState().chatThreadListExtraPages,
  );
  const [dismissedThreadStatusKeyByThreadId, setDismissedThreadStatusKeyByThreadId] = useState<
    Record<string, string>
  >(() => readSidebarUiState().dismissedThreadStatusKeyByThreadId);
  const [lastThreadRoute, setLastThreadRoute] = useState(
    () => readSidebarUiState().lastThreadRoute,
  );
  const [activityViewEnabled, setActivityViewEnabled] = useState(
    () => readSidebarUiState().activityViewEnabled,
  );
  // Lives here, not in SidebarActivityView, so it survives that view unmounting when Settings swaps the surface, and reloads.
  const [activityScope, setActivityScope] = useState<ActivityScopeSelection>(
    () => readSidebarUiState().activityScope,
  );
  const [activityGroupMode, setActivityGroupMode] = useState<ActivityGroupMode>(
    () => readSidebarUiState().activityGroupMode,
  );
  const [activityOffscreenIds, setActivityOffscreenIds] = useState<ReadonlySet<ThreadId>>(
    new Set(),
  );
  const [activityVisibleThreadIds, setActivityVisibleThreadIds] = useState<readonly ThreadId[]>([]);
  const [classicSnoozedVisibleThreadIds, setClassicSnoozedVisibleThreadIds] = useState<
    readonly ThreadId[]
  >([]);

  const handleActivityVisibleThreadIdsChange = useCallback((threadIds: readonly ThreadId[]) => {
    setActivityVisibleThreadIds((current) => {
      if (
        current.length === threadIds.length &&
        current.every((threadId, index) => threadId === threadIds[index])
      ) {
        return current;
      }
      return [...threadIds];
    });
  }, []);

  // Sidebar UI state is one blob; adopt the whole external write so this tab never persists stale fields over a newer tab.
  useEffect(
    () =>
      subscribeSidebarUiState((state) => {
        setChatSectionExpanded(state.chatSectionExpanded);
        setChatThreadListExtraPages(state.chatThreadListExtraPages);
        setThreadListExtraPagesByProjectCwd(
          new Map(Object.entries(state.projectThreadListExtraPagesByCwd)),
        );
        setDismissedThreadStatusKeyByThreadId(state.dismissedThreadStatusKeyByThreadId);
        setLastThreadRoute(state.lastThreadRoute);
        setActivityViewEnabled(state.activityViewEnabled);
        setActivityScope(state.activityScope);
        setActivityGroupMode(state.activityGroupMode);
      }),
    [],
  );

  const setActivityViewEnabledSmoothly = useCallback((enabled: boolean) => {
    startTransition(() => {
      setActivityViewEnabled(enabled);
    });
  }, []);

  const dismissThreadStatus = useCallback(
    (threadId: ThreadId, statusKey: string | null | undefined) => {
      if (!statusKey) {
        return;
      }
      setDismissedThreadStatusKeyByThreadId((current) => {
        if (current[threadId] === statusKey) {
          return current;
        }
        return {
          ...current,
          [threadId]: statusKey,
        };
      });
    },
    [],
  );

  const clearDismissedThreadStatus = useCallback((threadId: ThreadId) => {
    setDismissedThreadStatusKeyByThreadId((current) => {
      if (!(threadId in current)) {
        return current;
      }
      const next = { ...current };
      delete next[threadId];
      return next;
    });
  }, []);

  const handleMarkThreadUnread = useCallback(
    (threadId: ThreadId) => {
      clearDismissedThreadStatus(threadId);
      markThreadUnread(threadId);
    },
    [clearDismissedThreadStatus, markThreadUnread],
  );

  const resolveThreadStatusForSidebar = useThreadStatusResolver(dismissedThreadStatusKeyByThreadId);
  const resolveActivityPriorityTierForSidebar = useCallback(
    (thread: SidebarThreadSummary) =>
      resolveActivityPriorityTier(resolveThreadStatusForSidebar(thread)),
    [resolveThreadStatusForSidebar],
  );

  const rememberLastThreadRouteNow = useCallback(
    (nextLastThreadRoute: LastThreadRoute) => {
      setLastThreadRoute(nextLastThreadRoute);
      persistSidebarUiState({
        chatSectionExpanded,
        chatThreadListExtraPages,
        projectThreadListExtraPagesByCwd: Object.fromEntries(threadListExtraPagesByProjectCwd),
        dismissedThreadStatusKeyByThreadId,
        lastThreadRoute: nextLastThreadRoute,
        activityViewEnabled,
        activityScope,
        activityGroupMode,
      });
    },
    [
      activityScope,
      activityGroupMode,
      activityViewEnabled,
      chatSectionExpanded,
      chatThreadListExtraPages,
      dismissedThreadStatusKeyByThreadId,
      threadListExtraPagesByProjectCwd,
    ],
  );

  useEffect(() => {
    const settle = window.setTimeout(() => {
      setDismissedThreadStatusKeyByThreadId((current) => {
        const nextEntries = Object.entries(current).filter(([threadId]) =>
          Object.hasOwn(sidebarThreadSummaryById, threadId),
        );
        if (nextEntries.length === Object.keys(current).length) {
          return current;
        }
        return Object.fromEntries(nextEntries);
      });
    }, 0);
    return () => window.clearTimeout(settle);
  }, [sidebarThreadSummaryById]);

  useEffect(() => {
    persistSidebarUiState({
      chatSectionExpanded,
      chatThreadListExtraPages,
      projectThreadListExtraPagesByCwd: Object.fromEntries(threadListExtraPagesByProjectCwd),
      dismissedThreadStatusKeyByThreadId,
      lastThreadRoute,
      activityViewEnabled,
      activityScope,
      activityGroupMode,
    });
  }, [
    activityScope,
    activityGroupMode,
    activityViewEnabled,
    chatSectionExpanded,
    chatThreadListExtraPages,
    dismissedThreadStatusKeyByThreadId,
    threadListExtraPagesByProjectCwd,
    lastThreadRoute,
  ]);

  useEffect(() => {
    if (isOnSettings || routeThreadId === null) {
      return;
    }

    const nextLastThreadRoute = {
      threadId: routeThreadId,
      ...(routeSplitViewId ? { splitViewId: routeSplitViewId } : {}),
    };
    const settle = window.setTimeout(() => {
      setLastThreadRoute((current) => {
        if (
          current?.threadId === nextLastThreadRoute.threadId &&
          current?.splitViewId === nextLastThreadRoute.splitViewId
        ) {
          return current;
        }
        return nextLastThreadRoute;
      });
    }, 0);
    return () => window.clearTimeout(settle);
  }, [isOnSettings, routeSplitViewId, routeThreadId]);

  // Both handlers step from the effective clamped page count, so stale oversized stored paging self-heals on the next click.
  const setThreadListExtraPagesForProject = useCallback(
    (projectCwd: string, nextExtraPages: number) => {
      const cwdKey = normalizeSidebarProjectThreadListCwd(projectCwd);
      if (cwdKey.length === 0) return;
      setThreadListExtraPagesByProjectCwd((current) => {
        const clampedExtraPages = Math.max(0, nextExtraPages);
        if ((current.get(cwdKey) ?? 0) === clampedExtraPages) return current;
        const next = new Map(current);
        if (clampedExtraPages === 0) {
          next.delete(cwdKey);
        } else {
          next.set(cwdKey, clampedExtraPages);
        }
        return next;
      });
    },
    [],
  );

  const showMoreThreadsForProject = useCallback(
    (projectCwd: string, currentExtraPages: number) => {
      setThreadListExtraPagesForProject(projectCwd, currentExtraPages + 1);
    },
    [setThreadListExtraPagesForProject],
  );

  const showLessThreadsForProject = useCallback(
    (projectCwd: string, currentExtraPages: number) => {
      setThreadListExtraPagesForProject(projectCwd, currentExtraPages - 1);
    },
    [setThreadListExtraPagesForProject],
  );

  return {
    threadListExtraPagesByProjectCwd,
    setThreadListExtraPagesByProjectCwd,
    chatSectionExpanded,
    setChatSectionExpanded,
    chatThreadListExtraPages,
    setChatThreadListExtraPages,
    dismissedThreadStatusKeyByThreadId,
    lastThreadRoute,
    activityViewEnabled,
    activityScope,
    setActivityScope,
    activityGroupMode,
    setActivityGroupMode,
    activityOffscreenIds,
    setActivityOffscreenIds,
    activityVisibleThreadIds,
    classicSnoozedVisibleThreadIds,
    setClassicSnoozedVisibleThreadIds,
    handleActivityVisibleThreadIdsChange,
    setActivityViewEnabledSmoothly,
    dismissThreadStatus,
    handleMarkThreadUnread,
    resolveThreadStatusForSidebar,
    resolveActivityPriorityTierForSidebar,
    rememberLastThreadRouteNow,
    showMoreThreadsForProject,
    showLessThreadsForProject,
  };
}
