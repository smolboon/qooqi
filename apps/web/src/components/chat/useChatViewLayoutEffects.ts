import type { MessageId, ThreadId } from "@qooqi/contracts";
import {
  useEffect,
  useLayoutEffect,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  collapseExpandedComposerCursor,
  detectComposerTrigger,
  type ComposerTrigger,
} from "../../composer-logic";
import {
  takeComposerFocusRequest,
  useComposerFocusRequestStore,
} from "../../composerFocusRequestStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { getThreadFromState } from "../../threadDerivation";
import { useStore } from "../../store";
import type { Thread } from "../../types";
import {
  ACTIVE_TURN_LAYOUT_SETTLE_DELAY_MS,
  hasFileUndoSettled,
  shouldStartActiveTurnLayoutGrace,
  type PendingFileUndo,
  type PullRequestDialogState,
} from "../ChatView.logic";
import {
  COMPOSER_FOOTER_MODEL_LABEL_TIER,
  COMPOSER_MODEL_LABEL_MIN_VISIBLE_WIDTH_PX,
  resolveNextComposerFooterTier,
  shouldUseCompactComposerFooter,
} from "../composerFooterLayout";
import { hasUnseenSnoozeReturn } from "../Sidebar.logic";
import type { ComposerPromptEditorHandle } from "../ComposerPromptEditor";
import type { ComposerCommandItem } from "./ComposerCommandMenu";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import type { ThreadFindHighlightStore } from "./threadFind.logic";
import type { useChatTerminalController } from "./useChatTerminalController";
import { useComposerFocusCancellation } from "./useComposerFocusCancellation";

interface ThreadBranchActivation {
  threadId: ThreadId;
  branch: string | null;
  isSettled: boolean;
}

interface UseChatViewLayoutEffectsInput {
  threadId: ThreadId;
  activeThread: Thread | undefined;
  activeThreadId: ThreadId | null;
  activeLatestTurn: Thread["latestTurn"];
  latestTurnSettled: boolean;
  isInactiveSplitPane: boolean;
  composerFocusOnRequest: boolean;
  isFocusedPane: boolean;
  isCenteredEmptyLanding: boolean;
  anchorSentMessagesToTop: boolean;
  markThreadVisited: (threadId: ThreadId, visitedAt?: string) => void;
  setComposerCommandPicker: Dispatch<SetStateAction<null | "fork-target" | "review-target">>;
  setIsComposerExtrasPanelOpen: Dispatch<SetStateAction<boolean>>;
  setIsModelPickerOpen: Dispatch<SetStateAction<boolean>>;
  setIsTraitsPickerOpen: Dispatch<SetStateAction<boolean>>;
  setThreadFindOpen: Dispatch<SetStateAction<boolean>>;
  threadFindHighlightStore: ThreadFindHighlightStore;
  activeThreadBranchAtActivation: ThreadBranchActivation | null;
  setActiveThreadBranchAtActivation: Dispatch<SetStateAction<ThreadBranchActivation | null>>;
  setSettledThreadBranchWarningDismissedThreadId: Dispatch<SetStateAction<ThreadId | null>>;
  pendingThreadBranchActivationRef: MutableRefObject<ThreadBranchActivation | null>;
  pendingFileUndo: PendingFileUndo | null;
  setPendingFileUndo: Dispatch<SetStateAction<PendingFileUndo | null>>;
  setIsRevertingCheckpoint: Dispatch<SetStateAction<boolean>>;
  openAgentActivityId: string | null;
  setOpenAgentActivityId: Dispatch<SetStateAction<string | null>>;
  agentActivityDetailById: ReadonlyMap<string, unknown>;
  activeTurnLayoutKey: string | null;
  activeTurnLayoutLive: boolean;
  previousActiveTurnLayoutKeyRef: MutableRefObject<string | null>;
  previousActiveTurnLayoutLiveRef: MutableRefObject<boolean>;
  setKeepSettledActiveTurnLayout: Dispatch<SetStateAction<boolean>>;
  composerMenuOpen: boolean;
  composerMenuItems: ComposerCommandItem[];
  activeComposerMenuItem: ComposerCommandItem | null;
  composerMenuOpenRef: MutableRefObject<boolean>;
  composerMenuItemsRef: MutableRefObject<ComposerCommandItem[]>;
  activeComposerMenuItemRef: MutableRefObject<ComposerCommandItem | null>;
  pendingComposerFocusRef: MutableRefObject<boolean>;
  resolveComposerFocusTarget: () => "owned-elsewhere" | ComposerPromptEditorHandle | null;
  focusComposer: () => void;
  scheduleComposerFocus: () => void;
  tailAnchorScrollInFlightRef: MutableRefObject<boolean>;
  setTailAnchor: Dispatch<SetStateAction<{ threadId: ThreadId; messageId: MessageId } | null>>;
  composerFormRef: RefObject<HTMLFormElement | null>;
  composerStatusRowRef: RefObject<HTMLDivElement | null>;
  composerFooterHasWideActions: boolean;
  setIsComposerFooterCompact: Dispatch<SetStateAction<boolean>>;
  setComposerFooterTier: Dispatch<SetStateAction<number>>;
  composerFooterTierRef: MutableRefObject<number>;
  composerFooterDemotionWidthsRef: MutableRefObject<ReadonlyArray<number | undefined>>;
  composerFooterLayoutSyncRef: MutableRefObject<(() => void) | null>;
  composerFormHeightRef: MutableRefObject<number>;
  planSidebarOpenOnNextThreadRef: MutableRefObject<boolean>;
  planSidebarDismissedForTurnRef: MutableRefObject<string | null>;
  setPullRequestDialogState: Dispatch<
    SetStateAction<(PullRequestDialogState & { threadId: ThreadId }) | null>
  >;
  setRenameDialogOpen: Dispatch<SetStateAction<boolean>>;
  setPlanSidebarOpen: Dispatch<SetStateAction<boolean>>;
  setExpandedImage: Dispatch<SetStateAction<ExpandedImagePreview | null>>;
  setWorktreeHandoffDialogOpen: Dispatch<SetStateAction<boolean>>;
  dragDepthRef: MutableRefObject<number>;
  promptRef: MutableRefObject<string>;
  setComposerHighlightedItemId: Dispatch<SetStateAction<string | null>>;
  setComposerCursor: Dispatch<SetStateAction<number>>;
  setComposerTrigger: Dispatch<SetStateAction<ComposerTrigger | null>>;
  setIsDragOverComposer: Dispatch<SetStateAction<boolean>>;
  terminalState: ReturnType<typeof useChatTerminalController>["terminalState"];
  terminalWorkspaceOpen: boolean;
  terminalOpenByThreadRef: MutableRefObject<Record<string, boolean>>;
  activatedThreadIdRef: MutableRefObject<ThreadId | null>;
  requestTerminalFocus: () => void;
  storeOpenTerminalThreadPage: (threadId: ThreadId) => void;
}

export function useChatViewLayoutEffects({
  threadId,
  activeThread,
  activeThreadId,
  activeLatestTurn,
  latestTurnSettled,
  isInactiveSplitPane,
  composerFocusOnRequest,
  isFocusedPane,
  isCenteredEmptyLanding,
  anchorSentMessagesToTop,
  markThreadVisited,
  setComposerCommandPicker,
  setIsComposerExtrasPanelOpen,
  setIsModelPickerOpen,
  setIsTraitsPickerOpen,
  setThreadFindOpen,
  threadFindHighlightStore,
  activeThreadBranchAtActivation,
  setActiveThreadBranchAtActivation,
  setSettledThreadBranchWarningDismissedThreadId,
  pendingThreadBranchActivationRef,
  pendingFileUndo,
  setPendingFileUndo,
  setIsRevertingCheckpoint,
  openAgentActivityId,
  setOpenAgentActivityId,
  agentActivityDetailById,
  activeTurnLayoutKey,
  activeTurnLayoutLive,
  previousActiveTurnLayoutKeyRef,
  previousActiveTurnLayoutLiveRef,
  setKeepSettledActiveTurnLayout,
  composerMenuOpen,
  composerMenuItems,
  activeComposerMenuItem,
  composerMenuOpenRef,
  composerMenuItemsRef,
  activeComposerMenuItemRef,
  pendingComposerFocusRef,
  resolveComposerFocusTarget,
  focusComposer,
  scheduleComposerFocus,
  tailAnchorScrollInFlightRef,
  setTailAnchor,
  composerFormRef,
  composerStatusRowRef,
  composerFooterHasWideActions,
  setIsComposerFooterCompact,
  setComposerFooterTier,
  composerFooterTierRef,
  composerFooterDemotionWidthsRef,
  composerFooterLayoutSyncRef,
  composerFormHeightRef,
  planSidebarOpenOnNextThreadRef,
  planSidebarDismissedForTurnRef,
  setPullRequestDialogState,
  setRenameDialogOpen,
  setPlanSidebarOpen,
  setExpandedImage,
  setWorktreeHandoffDialogOpen,
  dragDepthRef,
  promptRef,
  setComposerHighlightedItemId,
  setComposerCursor,
  setComposerTrigger,
  setIsDragOverComposer,
  terminalState,
  terminalWorkspaceOpen,
  terminalOpenByThreadRef,
  activatedThreadIdRef,
  requestTerminalFocus,
  storeOpenTerminalThreadPage,
}: UseChatViewLayoutEffectsInput) {
  useEffect(() => {
    const settle = window.setTimeout(() => {
      setComposerCommandPicker(null);
      setIsComposerExtrasPanelOpen(false);
      setIsModelPickerOpen(false);
      setIsTraitsPickerOpen(false);
      setThreadFindOpen(false);
      threadFindHighlightStore.set(null);
    }, 0);
    return () => window.clearTimeout(settle);
  }, [
    setComposerCommandPicker,
    setIsComposerExtrasPanelOpen,
    setIsModelPickerOpen,
    setIsTraitsPickerOpen,
    setThreadFindOpen,
    threadId,
    threadFindHighlightStore,
  ]);

  const activeThreadBranchActivationThreadId = activeThreadBranchAtActivation?.threadId;
  useEffect(() => {
    if (!activeThread || activeThreadBranchActivationThreadId === activeThread.id) {
      return;
    }
    // Stored post-paint: writing on the activating commit would re-render the whole chat before first paint; the ref keeps the first capture.
    if (pendingThreadBranchActivationRef.current?.threadId !== activeThread.id) {
      pendingThreadBranchActivationRef.current = {
        threadId: activeThread.id,
        branch: activeThread.branch,
        isSettled: activeThread.settledAt != null,
      };
    }
    const activation = pendingThreadBranchActivationRef.current;
    const settle = window.setTimeout(() => {
      setActiveThreadBranchAtActivation(activation);
      setSettledThreadBranchWarningDismissedThreadId(null);
    }, 0);
    return () => window.clearTimeout(settle);
  }, [
    setActiveThreadBranchAtActivation,
    setSettledThreadBranchWarningDismissedThreadId,
    pendingThreadBranchActivationRef,
    activeThread,
    activeThreadBranchActivationThreadId,
  ]);

  useEffect(() => {
    if (
      !pendingFileUndo ||
      !hasFileUndoSettled({ pending: pendingFileUndo, thread: activeThread ?? null })
    ) {
      return;
    }
    const settle = window.setTimeout(() => {
      setPendingFileUndo(null);
      setIsRevertingCheckpoint(false);
    }, 0);
    return () => window.clearTimeout(settle);
  }, [setIsRevertingCheckpoint, setPendingFileUndo, activeThread, pendingFileUndo]);

  const autoReadThreadId = activeThread?.id;
  const activeTurnCompletedAt = activeLatestTurn?.completedAt;
  useEffect(() => {
    if (!autoReadThreadId || isInactiveSplitPane) return;
    if (!latestTurnSettled) return;
    if (!activeTurnCompletedAt) return;
    const turnCompletedAt = Date.parse(activeTurnCompletedAt);
    if (Number.isNaN(turnCompletedAt)) return;
    const visitedAt = getThreadFromState(useStore.getState(), autoReadThreadId)?.lastVisitedAt;
    const lastVisitedAt = visitedAt ? Date.parse(visitedAt) : NaN;
    if (!Number.isNaN(lastVisitedAt) && lastVisitedAt >= turnCompletedAt) return;

    markThreadVisited(autoReadThreadId);
  }, [
    autoReadThreadId,
    activeTurnCompletedAt,
    isInactiveSplitPane,
    latestTurnSettled,
    markThreadVisited,
  ]);

  // Stamp the reminder time rather than now: a client clock behind the server would leave the stamp before it.
  const activeSnoozedUntil = activeThread?.snoozedUntil;
  const activeSnoozeReminderAt = activeThread?.snoozeReminderAt;
  useEffect(() => {
    if (!autoReadThreadId || isInactiveSplitPane || !activeSnoozeReminderAt) return;
    const returned = {
      snoozedUntil: activeSnoozedUntil,
      snoozeReminderAt: activeSnoozeReminderAt,
      lastVisitedAt: getThreadFromState(useStore.getState(), autoReadThreadId)?.lastVisitedAt,
    };
    if (hasUnseenSnoozeReturn(returned))
      markThreadVisited(autoReadThreadId, activeSnoozeReminderAt);
  }, [
    autoReadThreadId,
    isInactiveSplitPane,
    activeSnoozedUntil,
    activeSnoozeReminderAt,
    markThreadVisited,
  ]);

  useEffect(() => {
    const settle = window.setTimeout(() => {
      setOpenAgentActivityId(null);
    }, 0);
    return () => window.clearTimeout(settle);
  }, [setOpenAgentActivityId, activeThreadId]);

  useEffect(() => {
    if (!openAgentActivityId || agentActivityDetailById.has(openAgentActivityId)) {
      return;
    }
    const settle = window.setTimeout(() => {
      setOpenAgentActivityId(null);
    }, 0);
    return () => window.clearTimeout(settle);
  }, [setOpenAgentActivityId, agentActivityDetailById, openAgentActivityId]);

  const activeLatestTurnStartedAt = activeLatestTurn?.startedAt;
  useLayoutEffect(() => {
    if (previousActiveTurnLayoutKeyRef.current !== activeTurnLayoutKey) {
      previousActiveTurnLayoutKeyRef.current = activeTurnLayoutKey;
      previousActiveTurnLayoutLiveRef.current = activeTurnLayoutLive;
      setKeepSettledActiveTurnLayout(false);
      return;
    }

    const shouldStartGrace = shouldStartActiveTurnLayoutGrace({
      previousTurnLayoutLive: previousActiveTurnLayoutLiveRef.current,
      currentTurnLayoutLive: activeTurnLayoutLive,
      latestTurnStartedAt: activeLatestTurnStartedAt ?? null,
    });
    previousActiveTurnLayoutLiveRef.current = activeTurnLayoutLive;

    if (activeTurnLayoutLive) {
      setKeepSettledActiveTurnLayout(false);
      return;
    }

    if (!shouldStartGrace) {
      return;
    }

    setKeepSettledActiveTurnLayout(true);
    const timeoutId = window.setTimeout(() => {
      setKeepSettledActiveTurnLayout(false);
    }, ACTIVE_TURN_LAYOUT_SETTLE_DELAY_MS);
    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [
    setKeepSettledActiveTurnLayout,
    previousActiveTurnLayoutLiveRef,
    previousActiveTurnLayoutKeyRef,
    activeLatestTurnStartedAt,
    activeTurnLayoutKey,
    activeTurnLayoutLive,
  ]);

  // Keydown can fire as soon as the updated menu commits, before passive effects.
  useLayoutEffect(() => {
    composerMenuOpenRef.current = composerMenuOpen;
    composerMenuItemsRef.current = composerMenuItems;
    activeComposerMenuItemRef.current = activeComposerMenuItem;
  }, [
    composerMenuOpenRef,
    composerMenuItemsRef,
    activeComposerMenuItemRef,
    composerMenuOpen,
    composerMenuItems,
    activeComposerMenuItem,
  ]);

  const composerFocusRequestNonce = useComposerFocusRequestStore(
    (store) => store.requestsByThreadId[threadId] ?? 0,
  );
  // An on-request composer drops a focus it still owes once the user leaves typing (Esc or a
  // key on the Infinity canvas, another pane): the caret never comes back on its own later.
  useComposerFocusCancellation({
    enabled: composerFocusOnRequest,
    isFocusedPane,
    pendingFocusRef: pendingComposerFocusRef,
  });
  const takeFocusRequest = useStableCallback((nonce: number) =>
    takeComposerFocusRequest(threadId, nonce),
  );
  useEffect(() => {
    if (composerFocusRequestNonce <= 0) return;
    // An on-request composer acts on each request once, including one made just before it
    // mounted, and never re-applies an old one when it remounts or re-renders.
    const fresh = takeFocusRequest(composerFocusRequestNonce);
    if (composerFocusOnRequest && !fresh) return;
    scheduleComposerFocus();
  }, [composerFocusOnRequest, composerFocusRequestNonce, scheduleComposerFocus, takeFocusRequest]);
  useEffect(() => {
    if (!pendingComposerFocusRef.current) return;
    const frame = window.requestAnimationFrame(() => {
      focusComposer();
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [pendingComposerFocusRef, focusComposer, threadId]);
  useEffect(() => {
    let pendingFrame: number | null = null;
    const handleWindowFocus = () => {
      if (!pendingComposerFocusRef.current) return;
      if (pendingFrame !== null) window.cancelAnimationFrame(pendingFrame);
      pendingFrame = window.requestAnimationFrame(() => {
        pendingFrame = null;
        if (!pendingComposerFocusRef.current) return;
        const activeElement = document.activeElement;
        if (
          document.hasFocus() &&
          activeElement &&
          activeElement !== document.body &&
          activeElement !== document.documentElement
        ) {
          pendingComposerFocusRef.current = false;
          return;
        }
        focusComposer();
      });
    };
    window.addEventListener("focus", handleWindowFocus);
    return () => {
      window.removeEventListener("focus", handleWindowFocus);
      if (pendingFrame !== null) window.cancelAnimationFrame(pendingFrame);
    };
  }, [pendingComposerFocusRef, focusComposer]);

  useLayoutEffect(() => {
    if (anchorSentMessagesToTop) return;
    tailAnchorScrollInFlightRef.current = false;
    setTailAnchor(null);
  }, [anchorSentMessagesToTop, setTailAnchor, tailAnchorScrollInFlightRef]);

  // Runs for unfocused split panes too: a side chat in a narrow dock is always one, and skipping it left the footer clipped.
  useLayoutEffect(() => {
    const composerForm = composerFormRef.current;
    if (!composerForm) return;
    const measureComposerFormWidth = () => composerForm.clientWidth;
    const syncComposerFooterLayout = () => {
      const composerFormWidth = measureComposerFormWidth();
      const nextCompact = shouldUseCompactComposerFooter(composerFormWidth, {
        hasWideActions: composerFooterHasWideActions,
      });
      setIsComposerFooterCompact((previous) => (previous === nextCompact ? previous : nextCompact));
      const footerRow =
        composerStatusRowRef.current ??
        composerForm.querySelector<HTMLElement>("[data-chat-composer-footer]");
      if (footerRow) {
        const rowOverflows = footerRow.scrollWidth > footerRow.clientWidth + 1;
        const leadingCluster = footerRow.querySelector<HTMLElement>("[data-chat-composer-leading]");
        const leadingClips =
          nextCompact &&
          leadingCluster !== null &&
          leadingCluster.scrollWidth > leadingCluster.clientWidth + 1;
        const modelLabel = footerRow.querySelector<HTMLElement>("[data-composer-model-label]");
        const modelLabelNeedsSpace =
          modelLabel !== null &&
          modelLabel.scrollWidth > modelLabel.clientWidth + 1 &&
          (composerFooterTierRef.current < COMPOSER_FOOTER_MODEL_LABEL_TIER ||
            modelLabel.clientWidth < COMPOSER_MODEL_LABEL_MIN_VISIBLE_WIDTH_PX);
        const nextStep = resolveNextComposerFooterTier({
          currentTier: composerFooterTierRef.current,
          clientWidth: footerRow.clientWidth,
          isOverflowing: rowOverflows || leadingClips || modelLabelNeedsSpace,
          demotionWidths: composerFooterDemotionWidthsRef.current,
        });
        composerFooterDemotionWidthsRef.current = nextStep.demotionWidths;
        if (nextStep.tier !== composerFooterTierRef.current) {
          composerFooterTierRef.current = nextStep.tier;
          setComposerFooterTier(nextStep.tier);
        }
      }
    };
    composerFooterLayoutSyncRef.current = syncComposerFooterLayout;

    const measuredHeight = Math.ceil(composerForm.getBoundingClientRect().height);
    composerFormHeightRef.current = measuredHeight;
    syncComposerFooterLayout();
    if (typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver((entries) => {
      syncComposerFooterLayout();
      const formEntry = entries.find((entry) => entry.target === composerForm);
      if (formEntry) composerFormHeightRef.current = formEntry.contentRect.height;
    });

    observer.observe(composerForm);
    if (composerStatusRowRef.current) observer.observe(composerStatusRowRef.current);
    return () => {
      observer.disconnect();
    };
  }, [
    setIsComposerFooterCompact,
    setComposerFooterTier,
    composerFooterTierRef,
    composerFooterDemotionWidthsRef,
    composerFooterLayoutSyncRef,
    composerFormRef,
    composerStatusRowRef,
    composerFormHeightRef,
    activeThreadId,
    composerFooterHasWideActions,
    isCenteredEmptyLanding,
  ]);

  useEffect(() => {
    const openPlanSidebar = planSidebarOpenOnNextThreadRef.current;
    planSidebarOpenOnNextThreadRef.current = false;
    planSidebarDismissedForTurnRef.current = null;
    const settle = window.setTimeout(() => {
      setPullRequestDialogState(null);
      setRenameDialogOpen(false);

      setPlanSidebarOpen(openPlanSidebar);
    }, 0);
    return () => window.clearTimeout(settle);
  }, [
    setPlanSidebarOpen,
    planSidebarDismissedForTurnRef,
    planSidebarOpenOnNextThreadRef,
    setPullRequestDialogState,
    setRenameDialogOpen,
    activeThreadId,
  ]);

  useEffect(() => {
    const settle = window.setTimeout(() => {
      setIsRevertingCheckpoint(false);
    }, 0);
    return () => window.clearTimeout(settle);
  }, [setIsRevertingCheckpoint, activeThreadId]);

  const terminalOpen = terminalState.terminalOpen;
  useLayoutEffect(() => {
    if (!activeThreadId || terminalOpen || isInactiveSplitPane || composerFocusOnRequest) {
      return;
    }
    // Claim focus in the commit that activates the thread: text typed right behind the
    // shortcut is queued behind this commit and would land on <body> until the next frame.
    // The claim reports no change, so the draft store is not written while the route swaps.
    const target = resolveComposerFocusTarget();
    if (target && target !== "owned-elsewhere") target.claimFocusAtEnd();
    const frame = window.requestAnimationFrame(() => {
      focusComposer();
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [
    activeThreadId,
    composerFocusOnRequest,
    focusComposer,
    isInactiveSplitPane,
    resolveComposerFocusTarget,
    terminalOpen,
  ]);

  useLayoutEffect(() => {
    setExpandedImage(null);
    setWorktreeHandoffDialogOpen(false);
  }, [setExpandedImage, setWorktreeHandoffDialogOpen, threadId]);

  useEffect(() => {
    dragDepthRef.current = 0;
    const settle = window.setTimeout(() => {
      setComposerHighlightedItemId(null);
      setComposerCursor(
        collapseExpandedComposerCursor(promptRef.current, promptRef.current.length),
      );
      setComposerTrigger(detectComposerTrigger(promptRef.current, promptRef.current.length));
      setIsDragOverComposer(false);
    }, 0);
    return () => window.clearTimeout(settle);
  }, [
    promptRef,
    setComposerCursor,
    setComposerTrigger,
    setIsDragOverComposer,
    setComposerHighlightedItemId,
    dragDepthRef,
    threadId,
  ]);

  useEffect(() => {
    if (!composerMenuOpen) {
      return;
    }

    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      setComposerCommandPicker(null);
      setComposerHighlightedItemId(null);
      setComposerTrigger(null);
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    setComposerTrigger,
    setComposerCommandPicker,
    setComposerHighlightedItemId,
    composerMenuOpen,
  ]);

  useEffect(() => {
    if (!activeThreadId) return;
    const previous = terminalOpenByThreadRef.current[activeThreadId] ?? false;
    const current = Boolean(terminalOpen);

    if (!previous && current) {
      terminalOpenByThreadRef.current[activeThreadId] = current;
      requestTerminalFocus();
      return;
    } else if (previous && !current) {
      terminalOpenByThreadRef.current[activeThreadId] = current;
      const frame = window.requestAnimationFrame(() => {
        focusComposer();
      });
      return () => {
        window.cancelAnimationFrame(frame);
      };
    }

    terminalOpenByThreadRef.current[activeThreadId] = current;
  }, [terminalOpenByThreadRef, activeThreadId, focusComposer, requestTerminalFocus, terminalOpen]);

  const terminalEntryPoint = terminalState.entryPoint;
  useEffect(() => {
    if (!activeThreadId) {
      activatedThreadIdRef.current = null;
      return;
    }
    if (activatedThreadIdRef.current === activeThreadId) {
      return;
    }
    activatedThreadIdRef.current = activeThreadId;
    if (terminalEntryPoint !== "terminal") {
      return;
    }
    storeOpenTerminalThreadPage(activeThreadId);
  }, [activatedThreadIdRef, activeThreadId, storeOpenTerminalThreadPage, terminalEntryPoint]);

  const terminalWorkspaceActiveTab = terminalState.workspaceActiveTab;
  useEffect(() => {
    if (!terminalWorkspaceOpen) {
      return;
    }

    if (terminalWorkspaceActiveTab === "terminal") {
      requestTerminalFocus();
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      focusComposer();
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [focusComposer, requestTerminalFocus, terminalWorkspaceActiveTab, terminalWorkspaceOpen]);
}
