import {
  type Mate,
  type ResolvedKeybindingsConfig,
  type SpaceId,
  ThreadId,
} from "@qooqi/contracts";
import { type useNavigate } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { isModelPickerShortcutScopeActive } from "../components/chat/ComposerModelPicker.logic";
import {
  getNextVisibleSidebarThreadId,
  isProjectsSidebarSurface,
  shouldClearThreadSelectionOnMouseDown,
  type SidebarView,
} from "../components/Sidebar.logic";
import {
  type ActivityPriorityTier,
  findNextThreadNeedingAttention,
} from "../components/SidebarActivityView.logic";
import { type SidebarSearchPaletteMode } from "../components/SidebarSearchPalette";
import {
  buildThreadJumpLabelMap,
  EMPTY_THREAD_JUMP_LABELS,
  threadJumpLabelMapsEqual,
} from "../components/SidebarThreadMeta";
import {
  resolveShortcutCommand,
  shouldShowThreadJumpHints,
  spaceJumpIndexFromCommand,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
} from "../keybindings";
import { type WorkspaceSidebarKeyboardEvent } from "../lib/hosts/workspaceFrame";
import { readWorkspaceSessions } from "../lib/hosts/workspaceSessions";
import { type WorkspaceThreadEntry } from "../lib/hosts/workspaceSidebar";
import { isTerminalFocused } from "../lib/terminalFocus";
import { useMatesSidebarView } from "../mates/matesSidebarView";
import { openSidebarMate, sidebarMateLayout } from "../mates/remoteMates.logic";
import type { SidebarThreadSummary, Space } from "../types";

export interface UseSidebarKeyboardShortcutsInput {
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly terminalOpen: boolean;
  readonly terminalWorkspaceOpen: boolean;
  readonly visibleWorkspaceThreads: ReadonlyMap<
    string,
    { threadId: ThreadId; session: WorkspaceThreadEntry["session"]; projectRow: boolean }
  >;
  readonly visibleWorkspaceThreadKeys: readonly string[];
  readonly activeWorkspaceThreadKey: string | undefined;
  readonly activateWorkspaceThread: (key: string) => void;
  readonly visibleNonGroupSidebarThreads: readonly SidebarThreadSummary[];
  readonly activeSidebarThreadId: ThreadId | null;
  readonly resolveActivityPriorityTierForSidebar: (
    thread: SidebarThreadSummary,
  ) => ActivityPriorityTier | null;
  readonly activateThreadFromSidebarIntent: (threadId: ThreadId) => void;
  readonly activityViewEnabled: boolean;
  readonly setActivityViewEnabledSmoothly: (enabled: boolean) => void;
  readonly handleSidebarViewChange: (view: SidebarView) => void;
  readonly isOnSettings: boolean;
  readonly isOnGroups: boolean;
  readonly isOnMates: boolean;
  readonly matesMates: readonly Mate[];
  readonly openMate: (mate: Pick<Mate, "id" | "kind">) => void;
  readonly spaces: readonly Space[];
  readonly activeSpaceId: SpaceId | null;
  readonly handleSelectSpace: (spaceId: SpaceId | null) => void;
  readonly searchPaletteMode: SidebarSearchPaletteMode;
  readonly setSearchPaletteMode: React.Dispatch<React.SetStateAction<SidebarSearchPaletteMode>>;
  readonly setSearchPaletteOpen: React.Dispatch<React.SetStateAction<boolean>>;
  readonly setCreateProjectDialogOpen: (open: boolean) => void;
  readonly selectedThreadCount: number;
  readonly clearSelection: () => void;
  readonly isCustomizingNav: boolean;
  readonly setIsCustomizingNav: React.Dispatch<React.SetStateAction<boolean>>;
  readonly navigate: ReturnType<typeof useNavigate>;
}

export function useSidebarKeyboardShortcuts(input: UseSidebarKeyboardShortcutsInput) {
  const {
    keybindings,
    terminalOpen,
    terminalWorkspaceOpen,
    visibleWorkspaceThreads,
    visibleWorkspaceThreadKeys,
    activeWorkspaceThreadKey,
    activateWorkspaceThread,
    visibleNonGroupSidebarThreads,
    activeSidebarThreadId,
    resolveActivityPriorityTierForSidebar,
    activateThreadFromSidebarIntent,
    activityViewEnabled,
    setActivityViewEnabledSmoothly,
    handleSidebarViewChange,
    isOnSettings,
    isOnGroups,
    isOnMates,
    matesMates,
    openMate,
    spaces,
    activeSpaceId,
    handleSelectSpace,
    searchPaletteMode,
    setSearchPaletteMode,
    setSearchPaletteOpen,
    setCreateProjectDialogOpen,
    selectedThreadCount,
    clearSelection,
    isCustomizingNav,
    setIsCustomizingNav,
    navigate,
  } = input;

  useEffect(() => {
    if (!isCustomizingNav) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setIsCustomizingNav(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isCustomizingNav, setIsCustomizingNav]);

  const threadJumpCommandByThreadId = useMemo(() => {
    const mapping = new Map<string, NonNullable<ReturnType<typeof threadJumpCommandForIndex>>>();
    for (const [visibleThreadIndex, threadId] of visibleWorkspaceThreadKeys.entries()) {
      const jumpCommand = threadJumpCommandForIndex(visibleThreadIndex);
      if (!jumpCommand) {
        break;
      }
      mapping.set(threadId, jumpCommand);
    }

    return mapping;
  }, [visibleWorkspaceThreadKeys]);
  const threadJumpThreadIds = useMemo(
    () => [...threadJumpCommandByThreadId.keys()],
    [threadJumpCommandByThreadId],
  );
  const getCurrentSidebarShortcutContext = useStableCallback(() => ({
    terminalFocus: isTerminalFocused(),
    terminalOpen,
    terminalWorkspaceOpen,
  }));
  const [threadJumpLabelByThreadId, setThreadJumpLabelByThreadId] =
    useState<ReadonlyMap<string, string>>(EMPTY_THREAD_JUMP_LABELS);
  const threadJumpLabelsRef = useRef<ReadonlyMap<string, string>>(EMPTY_THREAD_JUMP_LABELS);
  useEffect(() => {
    threadJumpLabelsRef.current = threadJumpLabelByThreadId;
  }, [threadJumpLabelByThreadId]);
  const [showThreadJumpHints, setShowThreadJumpHints] = useState(false);
  const showThreadJumpHintsRef = useRef(false);
  useEffect(() => {
    showThreadJumpHintsRef.current = showThreadJumpHints;
  }, [showThreadJumpHints]);
  const visibleThreadJumpLabelByKey = showThreadJumpHints
    ? threadJumpLabelByThreadId
    : EMPTY_THREAD_JUMP_LABELS;
  const visibleThreadJumpLabelByThreadId = useMemo(() => {
    const labels = new Map<ThreadId, string>();
    for (const [key, label] of visibleThreadJumpLabelByKey) {
      const target = visibleWorkspaceThreads.get(key);
      if (target && !target.session) labels.set(target.threadId, label);
    }
    return labels;
  }, [visibleWorkspaceThreads, visibleThreadJumpLabelByKey]);
  const activityThreadJumpLabelByThreadId = useMemo(() => {
    if (!activityViewEnabled || !visibleThreadJumpLabelByKey.size)
      return visibleThreadJumpLabelByThreadId;
    const labels = new Map(visibleThreadJumpLabelByThreadId);
    for (const [key, label] of visibleThreadJumpLabelByKey) {
      if (visibleWorkspaceThreads.get(key)?.session) {
        labels.set(ThreadId.makeUnsafe(`workspace:${key}`), label);
      }
    }
    return labels;
  }, [
    activityViewEnabled,
    visibleWorkspaceThreads,
    visibleThreadJumpLabelByKey,
    visibleThreadJumpLabelByThreadId,
  ]);

  useEffect(() => {
    const onMouseDown = (event: globalThis.MouseEvent) => {
      if (selectedThreadCount === 0) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (!shouldClearThreadSelectionOnMouseDown(target)) return;
      clearSelection();
    };

    window.addEventListener("mousedown", onMouseDown);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
    };
  }, [clearSelection, selectedThreadCount]);

  // Reads the latest threads at key time so the shortcut listener is not re-subscribed on every thread update.
  const openNextThreadNeedingAttention = useEffectEvent(() => {
    const nextThreadId = findNextThreadNeedingAttention(
      visibleNonGroupSidebarThreads,
      activeSidebarThreadId,
      resolveActivityPriorityTierForSidebar,
    );
    if (nextThreadId) activateThreadFromSidebarIntent(nextThreadId);
  });

  useEffect(() => {
    const clearThreadJumpHints = () => {
      setThreadJumpLabelByThreadId((current) =>
        current === EMPTY_THREAD_JUMP_LABELS ? current : EMPTY_THREAD_JUMP_LABELS,
      );
      setShowThreadJumpHints(false);
    };
    const shouldIgnoreThreadJumpHintUpdate = (event: KeyboardEvent) =>
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey &&
      event.key !== "Meta" &&
      event.key !== "Control" &&
      event.key !== "Alt" &&
      event.key !== "Shift" &&
      !showThreadJumpHintsRef.current &&
      threadJumpLabelsRef.current === EMPTY_THREAD_JUMP_LABELS;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;

      const shortcutContext =
        (event as WorkspaceSidebarKeyboardEvent).workspaceShortcutContext ??
        getCurrentSidebarShortcutContext();
      if (!shouldIgnoreThreadJumpHintUpdate(event)) {
        const shouldShowHints = shouldShowThreadJumpHints(event, keybindings, {
          platform: navigator.platform,
          context: shortcutContext,
        });
        if (!shouldShowHints) {
          if (
            showThreadJumpHintsRef.current ||
            threadJumpLabelsRef.current !== EMPTY_THREAD_JUMP_LABELS
          ) {
            clearThreadJumpHints();
          }
        } else {
          setThreadJumpLabelByThreadId((current) => {
            const nextLabelMap = buildThreadJumpLabelMap({
              keybindings,
              platform: navigator.platform,
              terminalOpen: shortcutContext.terminalOpen,
              threadJumpCommandByThreadId,
            });
            return threadJumpLabelMapsEqual(current, nextLabelMap) ? current : nextLabelMap;
          });
          setShowThreadJumpHints(true);
        }
      }

      const command = resolveShortcutCommand(event, keybindings, {
        context: shortcutContext,
      });
      if (command === "sidebar.search") {
        event.preventDefault();
        event.stopPropagation();
        setSearchPaletteMode("search");
        setSearchPaletteOpen((prev) => !prev || searchPaletteMode !== "search");
        return;
      }
      if (command === "sidebar.activity") {
        event.preventDefault();
        event.stopPropagation();
        const shouldOpenActivity = isOnSettings || isOnGroups || !activityViewEnabled;
        setActivityViewEnabledSmoothly(shouldOpenActivity);
        if (shouldOpenActivity && (isOnSettings || isOnGroups)) {
          handleSidebarViewChange("threads");
        }
        return;
      }
      if (command === "sidebar.addProject") {
        event.preventDefault();
        event.stopPropagation();
        setCreateProjectDialogOpen(true);
        return;
      }
      if (command === "sidebar.importThread") {
        event.preventDefault();
        event.stopPropagation();
        setSearchPaletteMode("import");
        setSearchPaletteOpen((prev) => !prev || searchPaletteMode !== "import");
        return;
      }
      if (command === "settings.usage") {
        event.preventDefault();
        event.stopPropagation();
        void navigate({
          to: "/settings",
          search: { section: "usage", computer: "local" },
        });
        return;
      }
      if (command === "space.previous" || command === "space.next") {
        if (!isProjectsSidebarSurface({ isOnSettings, isOnGroups })) return;
        event.preventDefault();
        event.stopPropagation();
        const orderedSpaceIds: ReadonlyArray<SpaceId | null> = [
          null,
          ...spaces.map((space) => space.id),
        ];
        const currentIndex = Math.max(0, orderedSpaceIds.indexOf(activeSpaceId));
        const offset = command === "space.previous" ? -1 : 1;
        const nextIndex = (currentIndex + offset + orderedSpaceIds.length) % orderedSpaceIds.length;
        handleSelectSpace(orderedSpaceIds[nextIndex] ?? null);
        return;
      }
      const spaceJumpIndex = spaceJumpIndexFromCommand(command ?? "");
      if (spaceJumpIndex !== null) {
        if (!isProjectsSidebarSurface({ isOnSettings, isOnGroups })) return;
        const orderedSpaceIds: ReadonlyArray<SpaceId | null> = [
          null,
          ...spaces.map((space) => space.id),
        ];
        if (spaceJumpIndex >= orderedSpaceIds.length) return;
        event.preventDefault();
        event.stopPropagation();
        const targetSpaceId = orderedSpaceIds[spaceJumpIndex] ?? null;
        if (targetSpaceId !== activeSpaceId) {
          handleSelectSpace(targetSpaceId);
        }
        return;
      }
      const jumpIndex = threadJumpIndexFromCommand(command ?? "");
      if (jumpIndex !== null) {
        if (isModelPickerShortcutScopeActive()) return;
        event.preventDefault();
        event.stopPropagation();
        // On QooMate the digits pick mates in the order the Mates sidebar shows them.
        if (isOnMates) {
          const target = sidebarMateLayout(
            matesMates,
            readWorkspaceSessions(),
            useMatesSidebarView.getState(),
          ).order[jumpIndex];
          if (target) openSidebarMate(target, openMate);
          return;
        }
        const threadJumpTargetId = threadJumpThreadIds[jumpIndex];
        if (threadJumpTargetId) {
          activateWorkspaceThread(threadJumpTargetId);
        }
        return;
      }
      if (command === "chat.attention.next") {
        event.preventDefault();
        event.stopPropagation();
        openNextThreadNeedingAttention();
        return;
      }
      if (command !== "chat.visible.next" && command !== "chat.visible.previous") {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      const nextThreadId = getNextVisibleSidebarThreadId({
        visibleThreadIds: visibleWorkspaceThreadKeys,
        activeThreadId: activeWorkspaceThreadKey,
        direction: command === "chat.visible.previous" ? "backward" : "forward",
      });
      if (nextThreadId && nextThreadId !== activeWorkspaceThreadKey) {
        activateWorkspaceThread(nextThreadId);
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (shouldIgnoreThreadJumpHintUpdate(event)) {
        return;
      }
      const shortcutContext =
        (event as WorkspaceSidebarKeyboardEvent).workspaceShortcutContext ??
        getCurrentSidebarShortcutContext();
      const shouldShowHints = shouldShowThreadJumpHints(event, keybindings, {
        platform: navigator.platform,
        context: shortcutContext,
      });
      if (!shouldShowHints) {
        clearThreadJumpHints();
        return;
      }
      setThreadJumpLabelByThreadId((current) => {
        const nextLabelMap = buildThreadJumpLabelMap({
          keybindings,
          platform: navigator.platform,
          terminalOpen: shortcutContext.terminalOpen,
          threadJumpCommandByThreadId,
        });
        return threadJumpLabelMapsEqual(current, nextLabelMap) ? current : nextLabelMap;
      });
      setShowThreadJumpHints(true);
    };
    const onWindowBlur = () => {
      clearThreadJumpHints();
    };

    window.addEventListener("keydown", onKeyDown, { capture: true });
    window.addEventListener("keyup", onKeyUp, { capture: true });
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown, { capture: true });
      window.removeEventListener("keyup", onKeyUp, { capture: true });
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [
    activeSpaceId,
    activityViewEnabled,
    handleSelectSpace,
    handleSidebarViewChange,
    keybindings,
    getCurrentSidebarShortcutContext,
    isOnSettings,
    isOnGroups,
    navigate,
    searchPaletteMode,
    setActivityViewEnabledSmoothly,
    setCreateProjectDialogOpen,
    setSearchPaletteMode,
    setSearchPaletteOpen,
    spaces,
    threadJumpCommandByThreadId,
    threadJumpThreadIds,
    visibleWorkspaceThreadKeys,
    activeWorkspaceThreadKey,
    activateWorkspaceThread,
    isOnMates,
    matesMates,
    openMate,
  ]);

  return {
    visibleThreadJumpLabelByKey,
    visibleThreadJumpLabelByThreadId,
    activityThreadJumpLabelByThreadId,
  };
}
