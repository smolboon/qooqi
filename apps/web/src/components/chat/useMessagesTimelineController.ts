import { type MessageId } from "@qooqi/contracts";
import { type LegendListRef } from "@legendapp/list/react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  resolveThreadFindJumpTarget,
  resolveWorkEntryJumpTarget,
  type MessagesTimelineRow,
} from "./MessagesTimeline.logic";
import {
  cssAttributeSelectorValue,
  getMonotonicTimeMs,
  scrollLegendListToIndex,
  type MessagesTimelineController,
} from "./MessagesTimeline.shared";
import {
  applyActiveChatFindMatch,
  type ThreadFindHighlight,
  type ThreadFindMatch,
} from "./threadFind.logic";

const JUMP_HIGHLIGHT_DURATION_MS = 1200;
const FIND_FINE_SCROLL_RETRY_TIMEOUT_MS = 900;
const FIND_FINE_SCROLL_MAX_RETRY_FRAMES = 90;

export function useMessagesTimelineController(params: {
  controllerRef: RefObject<MessagesTimelineController | null> | undefined;
  resolvedListRef: RefObject<LegendListRef | null>;
  timelineRootRef: RefObject<HTMLDivElement | null>;
  rows: readonly MessagesTimelineRow[];
  findHighlight: ThreadFindHighlight | null;
  onNavigate: (() => void) | undefined;
  setCollapsedWorkExpanded: (messageId: string, open: boolean) => void;
  setExpandedUserMessagesById: Dispatch<SetStateAction<Record<string, boolean>>>;
}): MessageId | null {
  const {
    controllerRef,
    resolvedListRef,
    timelineRootRef,
    rows,
    findHighlight,
    onNavigate,
    setCollapsedWorkExpanded,
    setExpandedUserMessagesById,
  } = params;
  const [highlightedMessageId, setHighlightedMessageId] = useState<MessageId | null>(null);
  const activeFindMatchRef = useRef<ThreadFindMatch | null>(null);
  useLayoutEffect(() => {
    activeFindMatchRef.current = findHighlight?.activeMatch ?? null;
  }, [findHighlight]);
  const rowsRef = useRef(rows);
  useEffect(() => {
    rowsRef.current = rows;
  }, [rows]);
  const jumpHighlightTimeoutRef = useRef<number | null>(null);
  const findFineScrollFrameRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (jumpHighlightTimeoutRef.current !== null) {
        window.clearTimeout(jumpHighlightTimeoutRef.current);
      }
      if (findFineScrollFrameRef.current !== null) {
        window.cancelAnimationFrame(findFineScrollFrameRef.current);
      }
    },
    [],
  );
  useEffect(() => {
    if (!controllerRef) {
      return;
    }
    const scrollToMessage = (
      messageId: MessageId,
      segmentIndex?: number,
    ): ReturnType<typeof resolveThreadFindJumpTarget> => {
      const target = resolveThreadFindJumpTarget(rowsRef.current, {
        messageId,
        ...(segmentIndex === undefined ? {} : { segmentIndex }),
      });
      if (!target) {
        return null;
      }
      onNavigate?.();
      if (target.expandCollapsedWorkMessageId) {
        setCollapsedWorkExpanded(target.expandCollapsedWorkMessageId, true);
      }
      setExpandedUserMessagesById((previous) => {
        const expandIds = [messageId, target.visibleMessageId];
        let changed = false;
        const next = { ...previous };
        for (const id of expandIds) {
          if (next[id] !== true) {
            next[id] = true;
            changed = true;
          }
        }
        return changed ? next : previous;
      });
      void scrollLegendListToIndex(resolvedListRef, {
        index: target.rowIndex,
        animated: true,
        viewPosition: 0.2,
      });
      return target;
    };
    const clearJumpHighlightAfterDelay = () => {
      if (jumpHighlightTimeoutRef.current !== null) {
        window.clearTimeout(jumpHighlightTimeoutRef.current);
      }
      jumpHighlightTimeoutRef.current = window.setTimeout(() => {
        setHighlightedMessageId(null);
        jumpHighlightTimeoutRef.current = null;
      }, JUMP_HIGHLIGHT_DURATION_MS);
    };
    const cancelPendingFindFineScroll = () => {
      if (findFineScrollFrameRef.current !== null) {
        window.cancelAnimationFrame(findFineScrollFrameRef.current);
        findFineScrollFrameRef.current = null;
      }
    };
    const applyActiveFindMatch = () => {
      const root = timelineRootRef.current;
      const match = activeFindMatchRef.current;
      applyActiveChatFindMatch(root, null);
      if (!root || match === null) {
        return;
      }
      const segmentSelector =
        match.segmentIndex === undefined
          ? ":not([data-chat-find-segment-index])"
          : `[data-chat-find-segment-index="${String(match.segmentIndex)}"]`;
      const scope = root.querySelector(
        `[data-chat-find-document-id="${cssAttributeSelectorValue(match.messageId)}"]${segmentSelector}`,
      );
      applyActiveChatFindMatch(scope, match);
    };
    const scheduleFindMatchFineScroll = (
      target: NonNullable<ReturnType<typeof resolveThreadFindJumpTarget>>,
    ) => {
      cancelPendingFindFineScroll();
      const deadlineMs = getMonotonicTimeMs() + FIND_FINE_SCROLL_RETRY_TIMEOUT_MS;
      let attempts = 0;
      const tick = () => {
        findFineScrollFrameRef.current = null;
        const root = timelineRootRef.current;
        if (!root) {
          return;
        }
        applyActiveFindMatch();
        const narrationId = target.collapsedNarrationMessageId;
        const scope =
          narrationId === undefined
            ? root
            : (root.querySelector(
                `[data-chat-find-narration-id="${cssAttributeSelectorValue(narrationId)}"]`,
              ) ?? root);
        const activeMatch = scope.querySelector('[data-chat-find-match="active"]');
        if (activeMatch instanceof HTMLElement) {
          activeMatch.scrollIntoView({ block: "center", inline: "nearest", behavior: "smooth" });
          return;
        }
        if (narrationId !== undefined) {
          const narration = root.querySelector(
            `[data-chat-find-narration-id="${cssAttributeSelectorValue(narrationId)}"]`,
          );
          if (narration instanceof HTMLElement) {
            narration.scrollIntoView({ block: "center", inline: "nearest", behavior: "smooth" });
            return;
          }
        }
        attempts += 1;
        if (getMonotonicTimeMs() <= deadlineMs && attempts < FIND_FINE_SCROLL_MAX_RETRY_FRAMES) {
          findFineScrollFrameRef.current = window.requestAnimationFrame(tick);
        }
      };
      findFineScrollFrameRef.current = window.requestAnimationFrame(tick);
    };
    const controller: MessagesTimelineController = {
      scrollToMessage: (messageId, options) => {
        cancelPendingFindFineScroll();
        const target = scrollToMessage(messageId, options?.segmentIndex);
        if (!target) {
          return;
        }
        setHighlightedMessageId(target.visibleMessageId);
        clearJumpHighlightAfterDelay();
        if (options?.fineScrollFind || target.collapsedNarrationMessageId) {
          scheduleFindMatchFineScroll(target);
        }
      },
      setActiveFindMatch: (match) => {
        activeFindMatchRef.current = match;
        applyActiveFindMatch();
      },
      scrollToWorkEntry: (entryId) => {
        const target = resolveWorkEntryJumpTarget(rowsRef.current, entryId);
        if (!target) return;
        onNavigate?.();
        const selector = `[data-subagent-run-card="${cssAttributeSelectorValue(target.cardEntryId)}"]`;
        const mounted = timelineRootRef.current?.querySelector(selector);
        const pinnedOnScreen =
          mounted instanceof HTMLElement && !mounted.closest('[aria-hidden="true"], [inert]');
        if (target.expandCollapsedWorkMessageId && !pinnedOnScreen) {
          setCollapsedWorkExpanded(target.expandCollapsedWorkMessageId, true);
        }
        if (mounted instanceof HTMLElement) {
          mounted.scrollIntoView({ block: "center", inline: "nearest", behavior: "smooth" });
          return;
        }
        void scrollLegendListToIndex(resolvedListRef, {
          index: target.rowIndex,
          animated: true,
          viewPosition: 0.3,
        });
      },
    };
    controllerRef.current = controller;
    return () => {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, [
    controllerRef,
    onNavigate,
    resolvedListRef,
    setCollapsedWorkExpanded,
    setExpandedUserMessagesById,
    timelineRootRef,
  ]);
  return highlightedMessageId;
}
