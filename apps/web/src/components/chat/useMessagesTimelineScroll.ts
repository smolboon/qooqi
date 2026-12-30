import { type LegendList, type LegendListRef } from "@legendapp/list/react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ComponentProps,
  type ContextType,
  type RefObject,
} from "react";
import { type MessagesTimelineRow } from "./MessagesTimeline.logic";
import { scrollLegendListToEnd, scrollLegendListToIndex } from "./MessagesTimeline.shared";
import {
  resolveActiveTrailSnapshot,
  type ActiveTrailSnapshot,
  type MessageTrailAnchor,
} from "./messageTrail.logic";
import { type TranscriptReadingContext } from "./transcriptReadingContext";
import { readLegendListState } from "./transcriptScroll";

type LegendListComponentProps = ComponentProps<typeof LegendList>;

export function useMessagesTimelineScroll(params: {
  resolvedListRef: RefObject<LegendListRef | null>;
  timelineRootRef: RefObject<HTMLDivElement | null>;
  structuralRows: readonly MessagesTimelineRow[];
  rowsLength: number;
  reading: ContextType<typeof TranscriptReadingContext>;
  readingIndex: number;
  hasScrollContainer: boolean;
  onIsAtEndChange: ((isAtEnd: boolean) => void) | undefined;
  onTrailHighlightsChange: ((snapshot: ActiveTrailSnapshot) => void) | undefined;
  onMessagesScroll: LegendListComponentProps["onScroll"];
  onMessagesPointerCancel: LegendListComponentProps["onPointerCancel"];
  onMessagesPointerDown: LegendListComponentProps["onPointerDown"];
  onMessagesTouchMove: LegendListComponentProps["onTouchMove"];
  onMessagesTouchStart: LegendListComponentProps["onTouchStart"];
  onMessagesWheel: LegendListComponentProps["onWheel"];
  onEmbeddedScrollIntent: ((upward: boolean) => void) | undefined;
}) {
  const {
    resolvedListRef,
    timelineRootRef,
    structuralRows,
    rowsLength,
    reading,
    readingIndex,
    hasScrollContainer,
    onIsAtEndChange,
    onTrailHighlightsChange,
    onMessagesScroll,
    onMessagesPointerCancel,
    onMessagesPointerDown,
    onMessagesTouchMove,
    onMessagesTouchStart,
    onMessagesWheel,
    onEmbeddedScrollIntent,
  } = params;
  const readingTarget = reading?.initial;
  const tailScrollFrameRef = useRef<number | null>(null);
  const tailScrollTimeoutsRef = useRef<number[]>([]);
  const tailExpansionScrollSuppressedRef = useRef(false);
  const clearTailExpansionScrollTimers = useCallback(() => {
    if (tailScrollFrameRef.current !== null) {
      window.cancelAnimationFrame(tailScrollFrameRef.current);
      tailScrollFrameRef.current = null;
    }
    for (const timeoutId of tailScrollTimeoutsRef.current) {
      window.clearTimeout(timeoutId);
    }
    tailScrollTimeoutsRef.current = [];
  }, []);
  const scrollTailExpansionToEnd = useCallback(() => {
    clearTailExpansionScrollTimers();
    if (tailExpansionScrollSuppressedRef.current) {
      return;
    }
    const scrollToEnd = () => {
      scrollLegendListToEnd(resolvedListRef);
    };
    tailScrollFrameRef.current = window.requestAnimationFrame(() => {
      tailScrollFrameRef.current = null;
      scrollToEnd();
    });
    for (const delay of [80, 180, 260]) {
      const timeoutId = window.setTimeout(scrollToEnd, delay);
      tailScrollTimeoutsRef.current.push(timeoutId);
    }
  }, [clearTailExpansionScrollTimers, resolvedListRef]);
  useEffect(() => clearTailExpansionScrollTimers, [clearTailExpansionScrollTimers]);
  const previousRowCountRef = useRef(readingTarget ? 0 : rowsLength);
  useLayoutEffect(() => {
    if (!readingTarget || !reading?.restore.isPending() || readingIndex < 0) return;
    if (!previousRowCountRef.current) {
      reading.restore.finish();
      return;
    }
    // A prepend can remeasure rows above the target while LegendList is scrolling to an estimated position.
    const scrollParams = {
      index: readingIndex,
      viewOffset: readingTarget.viewOffset,
      animated: false,
    };
    let cancelled = false;
    void scrollLegendListToIndex(resolvedListRef, scrollParams)?.then(() => {
      if (cancelled || !reading.restore.isPending()) return;
      reading.restore.finish();
      const state = readLegendListState(resolvedListRef);
      if (
        state &&
        Math.abs(state.positionAtIndex(readingIndex) - state.scroll - scrollParams.viewOffset) > 1
      ) {
        void scrollLegendListToIndex(resolvedListRef, scrollParams);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [reading, readingTarget, readingIndex, resolvedListRef]);
  useEffect(() => {
    const previousRowCount = previousRowCountRef.current;
    previousRowCountRef.current = rowsLength;
    if (previousRowCount > 0 || rowsLength === 0 || reading?.initial) {
      return;
    }
    onIsAtEndChange?.(true);
    const frameId = window.requestAnimationFrame(() => {
      scrollLegendListToEnd(resolvedListRef);
    });
    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [onIsAtEndChange, resolvedListRef, rowsLength, reading]);
  const userMessageAnchors = useMemo<MessageTrailAnchor[]>(() => {
    const anchors: MessageTrailAnchor[] = [];
    structuralRows.forEach((row, index) => {
      if (row.kind === "message" && row.message.role === "user") {
        anchors.push({ id: row.message.id, rowIndex: index });
      }
    });
    return anchors;
  }, [structuralRows]);
  const userMessageAnchorsRef = useRef(userMessageAnchors);
  useLayoutEffect(() => {
    userMessageAnchorsRef.current = userMessageAnchors;
  }, [userMessageAnchors]);
  const emitTrailHighlightsForViewport = useCallback(
    (topRowIndex: number, bottomRowIndex: number) => {
      if (!onTrailHighlightsChange || !Number.isFinite(topRowIndex)) {
        return;
      }
      onTrailHighlightsChange(
        resolveActiveTrailSnapshot(userMessageAnchorsRef.current, topRowIndex, bottomRowIndex),
      );
    },
    [onTrailHighlightsChange],
  );
  // At-end ownership stays synchronous: auto-follow reads it in the same frame, and deferring could let scrollToEnd override a user scroll.
  const listScrollFrameRef = useRef<number | null>(null);
  const scrollbarHideTimerRef = useRef<number | null>(null);
  const scrollbarElementRef = useRef<HTMLElement | null>(null);
  const revealChatScrollbar = useCallback((element: HTMLElement | null) => {
    if (!element) return;
    scrollbarElementRef.current = element;
    if (!element.hasAttribute("data-chat-scrollbar-active")) {
      element.setAttribute("data-chat-scrollbar-active", "true");
    }
    if (scrollbarHideTimerRef.current !== null) {
      window.clearTimeout(scrollbarHideTimerRef.current);
    }
    scrollbarHideTimerRef.current = window.setTimeout(() => {
      scrollbarHideTimerRef.current = null;
      scrollbarElementRef.current?.removeAttribute("data-chat-scrollbar-active");
    }, 900);
  }, []);
  useEffect(() => {
    return () => {
      if (listScrollFrameRef.current !== null) {
        window.cancelAnimationFrame(listScrollFrameRef.current);
        listScrollFrameRef.current = null;
      }
      if (scrollbarHideTimerRef.current !== null) {
        window.clearTimeout(scrollbarHideTimerRef.current);
        scrollbarHideTimerRef.current = null;
      }
      scrollbarElementRef.current?.removeAttribute("data-chat-scrollbar-active");
      scrollbarElementRef.current?.removeAttribute("data-chat-scrollbar-edge");
    };
  }, []);
  const handleListScroll = useCallback<NonNullable<LegendListComponentProps["onScroll"]>>(
    (event) => {
      const target = scrollbarElementRef.current;
      if (
        target &&
        (target.hasAttribute("data-chat-scrollbar-active") ||
          target.hasAttribute("data-chat-scrollbar-edge") ||
          document.activeElement === target)
      ) {
        revealChatScrollbar(target);
      }
      onMessagesScroll?.(event);
      const state = readLegendListState(resolvedListRef);
      if (!state) {
        return;
      }
      tailExpansionScrollSuppressedRef.current = !state.isAtEnd;
      if (!state.isAtEnd) {
        clearTailExpansionScrollTimers();
      }
      onIsAtEndChange?.(state.isAtEnd);
      if (!onTrailHighlightsChange || listScrollFrameRef.current !== null) {
        return;
      }
      listScrollFrameRef.current = window.requestAnimationFrame(() => {
        listScrollFrameRef.current = null;
        const frameState = readLegendListState(resolvedListRef);
        if (frameState) {
          emitTrailHighlightsForViewport(frameState.start, frameState.end);
        }
      });
    },
    [
      clearTailExpansionScrollTimers,
      emitTrailHighlightsForViewport,
      onIsAtEndChange,
      onMessagesScroll,
      onTrailHighlightsChange,
      resolvedListRef,
      revealChatScrollbar,
    ],
  );
  const suppressTailExpansionScroll = useCallback(() => {
    tailExpansionScrollSuppressedRef.current = true;
    clearTailExpansionScrollTimers();
  }, [clearTailExpansionScrollTimers]);
  // Retries only keep an existing bottom stick; a user gesture must cancel every delayed re-stick.
  const handleMessagesPointerCancel = useCallback<
    NonNullable<LegendListComponentProps["onPointerCancel"]>
  >(
    (event) => {
      clearTailExpansionScrollTimers();
      onMessagesPointerCancel?.(event);
    },
    [clearTailExpansionScrollTimers, onMessagesPointerCancel],
  );
  const handleMessagesPointerDown = useCallback<
    NonNullable<LegendListComponentProps["onPointerDown"]>
  >(
    (event) => {
      clearTailExpansionScrollTimers();
      if (event.currentTarget instanceof HTMLElement) {
        const rect = event.currentTarget.getBoundingClientRect();
        if (event.clientX >= rect.right - 20) {
          revealChatScrollbar(event.currentTarget);
        }
      }
      onMessagesPointerDown?.(event);
    },
    [clearTailExpansionScrollTimers, onMessagesPointerDown, revealChatScrollbar],
  );
  const handleMessagesTouchMove = useCallback<NonNullable<LegendListComponentProps["onTouchMove"]>>(
    (event) => {
      suppressTailExpansionScroll();
      if (event.currentTarget instanceof HTMLElement) {
        revealChatScrollbar(event.currentTarget);
      }
      onMessagesTouchMove?.(event);
    },
    [onMessagesTouchMove, revealChatScrollbar, suppressTailExpansionScroll],
  );
  const handleMessagesTouchStart = useCallback<
    NonNullable<LegendListComponentProps["onTouchStart"]>
  >(
    (event) => {
      clearTailExpansionScrollTimers();
      onMessagesTouchStart?.(event);
    },
    [clearTailExpansionScrollTimers, onMessagesTouchStart],
  );
  const handleMessagesWheel = useCallback<NonNullable<LegendListComponentProps["onWheel"]>>(
    (event) => {
      suppressTailExpansionScroll();
      if (event.currentTarget instanceof HTMLElement) {
        revealChatScrollbar(event.currentTarget);
      }
      onMessagesWheel?.(event);
    },
    [onMessagesWheel, revealChatScrollbar, suppressTailExpansionScroll],
  );
  const handleEmbeddedScrollIntent = useCallback(
    (upward: boolean) => {
      suppressTailExpansionScroll();
      onEmbeddedScrollIntent?.(upward);
    },
    [onEmbeddedScrollIntent, suppressTailExpansionScroll],
  );
  const handleViewableItemsChanged = useCallback<
    NonNullable<LegendListComponentProps["onViewableItemsChanged"]>
  >(
    ({ viewableItems }) => {
      let topIndex = Number.POSITIVE_INFINITY;
      let bottomIndex = Number.NEGATIVE_INFINITY;
      for (const token of viewableItems) {
        if (token.isViewable) {
          topIndex = Math.min(topIndex, token.index);
          bottomIndex = Math.max(bottomIndex, token.index);
        }
      }
      emitTrailHighlightsForViewport(topIndex, bottomIndex);
    },
    [emitTrailHighlightsForViewport],
  );
  useEffect(() => {
    if (!onTrailHighlightsChange) {
      return;
    }
    const frameId = window.requestAnimationFrame(() => {
      const state = readLegendListState(resolvedListRef);
      if (state) {
        emitTrailHighlightsForViewport(state.start, state.end);
      }
    });
    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [emitTrailHighlightsForViewport, onTrailHighlightsChange, resolvedListRef, rowsLength]);
  useEffect(() => {
    if (!hasScrollContainer) return;
    const root = timelineRootRef.current;
    const scroller = root?.querySelector<HTMLElement>("[data-chat-scroll-container='true']");
    if (!scroller) return;
    scrollbarElementRef.current = scroller;
    let hoveringEdge = false;
    let cachedRightEdge: number | null = null;
    const insideTransformedCanvas = scroller.closest("[data-infinity-world]") !== null;
    const measureRightEdge = () => {
      cachedRightEdge = scroller.getBoundingClientRect().right;
    };
    const resizeObserver =
      typeof ResizeObserver === "function" ? new ResizeObserver(measureRightEdge) : null;
    resizeObserver?.observe(scroller);
    const setEdgeHover = (next: boolean) => {
      if (hoveringEdge === next) return;
      hoveringEdge = next;
      if (next) {
        scroller.setAttribute("data-chat-scrollbar-edge", "true");
      } else {
        scroller.removeAttribute("data-chat-scrollbar-edge");
      }
    };
    const handlePointerEnter = () => {
      measureRightEdge();
    };
    const handlePointerMove = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      if (cachedRightEdge === null || insideTransformedCanvas) {
        measureRightEdge();
      }
      setEdgeHover(event.clientX >= (cachedRightEdge ?? 0) - 20);
    };
    const handlePointerLeave = () => {
      cachedRightEdge = null;
      setEdgeHover(false);
    };
    window.addEventListener("resize", measureRightEdge, { passive: true });
    scroller.addEventListener("pointerenter", handlePointerEnter, { passive: true });
    scroller.addEventListener("pointermove", handlePointerMove, { passive: true });
    scroller.addEventListener("pointerleave", handlePointerLeave, { passive: true });
    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener("resize", measureRightEdge);
      scroller.removeEventListener("pointerenter", handlePointerEnter);
      scroller.removeEventListener("pointermove", handlePointerMove);
      scroller.removeEventListener("pointerleave", handlePointerLeave);
      scroller.removeAttribute("data-chat-scrollbar-edge");
    };
  }, [hasScrollContainer, timelineRootRef]);

  return {
    scrollTailExpansionToEnd,
    handleListScroll,
    handleMessagesPointerCancel,
    handleMessagesPointerDown,
    handleMessagesTouchMove,
    handleMessagesTouchStart,
    handleMessagesWheel,
    handleEmbeddedScrollIntent,
    handleViewableItemsChanged,
  };
}
