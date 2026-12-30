import {
  type EditorId,
  type HubWorkItem,
  type MessageId,
  type ResolvedKeybindingsConfig,
  ThreadId,
  type ThreadGoalAchievement,
  type TurnId,
} from "@qooqi/contracts";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import {
  DEFAULT_CHAT_FONT_SIZE_PX,
  normalizeChatFontSizePx,
  type TimestampFormat,
} from "../../appSettings";
import { getAppTypographyScale } from "../../lib/appTypography";
import { deriveTimelineEntries } from "../../session-logic";
import {
  type TurnDiffSummary,
  type WorktreeSetupResolutionAction,
  type WorktreeSetupSnapshot,
} from "../../types";
import { useStableCallback } from "~/hooks/useStableCallback";
import { mapsEqual, setsEqual, useStableValue } from "~/hooks/useStableValue";
import { useTranslation } from "~/i18n";
import { ActivityLoadingIcon, MessageDeliveryCheckIcon } from "~/lib/icons";
import { cn } from "~/lib/utils";
import { mateByThreadId } from "~/mates/matesState.logic";
import { useMatesStore } from "~/mates/matesStore";
import { isWaitingOnUserWorkingLabel, type WorkingLabel } from "../ChatView.logic";
import { composerOverlayScrollFadeVars } from "./composerOverlay";
import {
  CHAT_COLUMN_FRAME_CLASS_NAME,
  CHAT_COLUMN_GUTTER_CLASS_NAME,
  ENVIRONMENT_CONTENT_INSET_MOTION_CLASS,
} from "./composerPickerStyles";
import {
  getChatMessageFooterTextStyle,
  getChatTranscriptTextStyle,
  getChatTranscriptUserMessageTextStyle,
  userMessageBubbleBorderClassName,
} from "./chatTypography";
import { type CrossTaskOrigin } from "./CrossTaskOriginLabel";
import { type ExpandedImagePreview } from "./ExpandedImagePreview";
import { ForkSourceDivider, type ForkSourceReference } from "./ForkSourceDivider";
import { InlineVisual } from "./InlineVisual";
import { InlineVisualEmbedContext } from "./inlineVisualEmbedContext";
import {
  collectInlineVisualEmbedOwners,
  collectInlineVisuals,
  isWorkRowYieldedToLiveToolCall,
  type MessagesTimelineRow,
  type MessagesTimelineRowsInput,
  resolveLiveTailClaim,
  type TurnTiming,
} from "./MessagesTimeline.logic";
import {
  createInlineVisualEmbedResolverCache,
  ignoreTimelineImageLoad,
  sameTimelineStructure,
  TRAIL_VIEWABILITY_CONFIG,
  type LiveToolCallClaim,
  type MessagesTimelineController,
  type MessagesTimelineRowRenderContext,
} from "./MessagesTimeline.shared";
import { MessagesTimelineRowContent } from "./MessagesTimelineRowContent";
import { type ActiveTrailSnapshot } from "./messageTrail.logic";
import { type SubagentThreadPresentation } from "./SubagentThreadIntro";
import { type ThreadFindHighlight } from "./threadFind.logic";
import { TranscriptReadingContext } from "./transcriptReadingContext";
import { getScrollContainer, useTailAnchorScroll } from "./useTailAnchorScroll";
import { useTimelineRowHeightHints } from "./useTimelineRowHeightHints";
import { useTimelineRowOverlapGuard } from "./useTimelineRowOverlapGuard";
import { useTimelineRows } from "./useTimelineRows";
import { useMessagesTimelineController } from "./useMessagesTimelineController";
import { useMessagesTimelineScroll } from "./useMessagesTimelineScroll";
import {
  useMessageSendEnterAnimations,
  useOptionalEventCallback,
  useSettledTurnCollapseTransitions,
  useWorktreeSetupPresentation,
} from "./useMessagesTimelineTransitions";

export type { MessagesTimelineController };

const EMPTY_EDITOR_KEYBINDINGS: ResolvedKeybindingsConfig = [];
const EMPTY_AVAILABLE_EDITORS: ReadonlyArray<EditorId> = [];
const BOTTOM_CONTENT_INSET_PX = 64;
const EMPTY_GOAL_ACHIEVEMENTS: readonly ThreadGoalAchievement[] = [];
const EMPTY_GOAL_ACHIEVEMENTS_BY_TURN_ID = new Map<TurnId, ThreadGoalAchievement>();
const EMPTY_MESSAGE_ID_SET: ReadonlySet<MessageId> = new Set();
const EMPTY_LIVE_SUBAGENT_RUN_ENTRY_IDS: ReadonlySet<string> = new Set();

interface MessagesTimelineProps {
  hasMessages: boolean;
  heightCacheScope?: string;
  isWorking: boolean;
  workingLabel?: WorkingLabel | undefined;
  activeTurnInProgress: boolean;
  liveSubagentRunEntryIds?: ReadonlySet<string>;
  collapseFinishedTurns?: boolean;
  activeTurnStartedAt: string | null;
  worktreeSetup?: WorktreeSetupSnapshot | null;
  worktreeSetupPendingAction?: WorktreeSetupResolutionAction | null;
  onResolveWorktreeSetup?: (action: WorktreeSetupResolutionAction) => void;
  followLiveOutput?: boolean;
  animateTailAnchorSlide?: boolean;
  emptyStateContent?: ReactNode;
  historyHeader?: ReactElement | undefined;
  listRef?: RefObject<LegendListRef | null>;
  controllerRef?: RefObject<MessagesTimelineController | null>;
  pinnedMessageIds?: ReadonlySet<MessageId>;
  canPinMessage?: (messageId: MessageId) => boolean;
  onTogglePinMessage?: (messageId: MessageId) => void;
  onForkFromMessage?: (messageId: MessageId) => void;
  goalAchievements?: readonly ThreadGoalAchievement[];
  enteringUserMessageIds?: ReadonlySet<MessageId>;
  tailAnchorMessageId?: MessageId | null;
  tailAnchorScrollInFlightRef?: RefObject<boolean> | undefined;
  crossTaskOrigin?: CrossTaskOrigin | null;
  subagentThread?: SubagentThreadPresentation | null;
  forkSource?: ForkSourceReference | null;
  isTemporaryThread?: boolean;
  timelineEntries: ReturnType<typeof deriveTimelineEntries>;
  messageChangeSignal?: unknown;
  hubWorkItemsByMessageId?: ReadonlyMap<MessageId, readonly HubWorkItem[]> | undefined;
  turnDiffSummaryByAssistantMessageId: Map<MessageId, TurnDiffSummary>;
  turnTimingByTurnId?: ReadonlyMap<TurnId, TurnTiming> | undefined;
  conversationOnly?: boolean;
  recoverableTurnId?: TurnId | null;
  turnRecoveryDisabled?: boolean;
  onContinueFailedTurn?: (turnId: TurnId) => Promise<boolean>;
  onChangeRecoveryModel?: () => void;
  nowIso?: string;
  expandedWorkGroups?: Record<string, boolean>;
  onToggleWorkGroup?: (groupId: string) => void;
  onOpenAgentActivity?: (activityId: string) => void;
  onOpenTurnDiff: (turnId: TurnId, filePath?: string) => void;
  onOpenThread?: (threadId: ThreadId) => void;
  onOpenAutomation?: (automationId: string) => void;
  computerControlEnabled?: boolean;
  onEnableComputerControl?: () => void;
  revertTurnCountByUserMessageId: Map<MessageId, number>;
  onRevertUserMessage: (messageId: MessageId) => void;
  onUndoTurnFiles?: (turnCounts: readonly number[]) => void;
  onRespondToAsyncUserInput?: (messageId: MessageId, answers: readonly string[]) => Promise<void>;
  onEditUserMessage?: (messageId: MessageId, text: string) => boolean | Promise<boolean>;
  /** Do not re-derive this from rows: they are createdAt-sorted and include optimistic entries, so the target could be one the server rejects. */
  editableUserMessageId?: MessageId | null;
  activeTurnId?: TurnId | null;
  isRevertingCheckpoint: boolean;
  onImageExpand: (preview: ExpandedImagePreview) => void;
  onIsAtEndChange?: (isAtEnd: boolean) => void;
  onNavigate?: () => void;
  onTrailHighlightsChange?: (snapshot: ActiveTrailSnapshot) => void;
  onMessagesClickCapture?: ComponentProps<typeof LegendList>["onClickCapture"];
  onMessagesMouseUp?: ComponentProps<typeof LegendList>["onMouseUp"];
  onMessagesPointerCancel?: ComponentProps<typeof LegendList>["onPointerCancel"];
  onMessagesPointerDown?: ComponentProps<typeof LegendList>["onPointerDown"];
  onMessagesPointerUp?: ComponentProps<typeof LegendList>["onPointerUp"];
  onMessagesScroll?: ComponentProps<typeof LegendList>["onScroll"];
  onMessagesTouchEnd?: ComponentProps<typeof LegendList>["onTouchEnd"];
  onMessagesTouchMove?: ComponentProps<typeof LegendList>["onTouchMove"];
  onMessagesTouchStart?: ComponentProps<typeof LegendList>["onTouchStart"];
  onMessagesWheel?: ComponentProps<typeof LegendList>["onWheel"];
  onEmbeddedScrollIntent?: ((upward: boolean) => void) | undefined;
  onSendVisualChoice?: ((message: string) => void) | undefined;
  threadId?: string | null | undefined;
  markdownCwd: string | undefined;
  resolvedTheme: "light" | "dark";
  chatFontSizePx?: number;
  timestampFormat: TimestampFormat;
  workspaceRoot: string | undefined;
  keybindings?: ResolvedKeybindingsConfig;
  availableEditors?: ReadonlyArray<EditorId>;
  contentInsetRightPx?: number | undefined;
  /** Passed via `style`, not a class: LegendList reads style padding, so it counts the inset in its end-space math. */
  contentInsetBottomPx?: number | undefined;
  contentInsetBottomClearancePx?: number | undefined;
  findHighlight?: ThreadFindHighlight | null;
}

export const MessagesTimeline = memo(function MessagesTimeline({
  hasMessages,
  heightCacheScope,
  historyHeader,
  isWorking,
  workingLabel: workingLabelProp,
  activeTurnInProgress,
  liveSubagentRunEntryIds: liveSubagentRunEntryIdsProp,
  collapseFinishedTurns,
  activeTurnStartedAt,
  worktreeSetup: worktreeSetupProp,
  worktreeSetupPendingAction: worktreeSetupPendingActionProp,
  onResolveWorktreeSetup,
  followLiveOutput: followLiveOutputProp,
  animateTailAnchorSlide,
  listRef,
  controllerRef,
  pinnedMessageIds,
  canPinMessage,
  onTogglePinMessage,
  onForkFromMessage: onForkFromMessageProp,
  goalAchievements: goalAchievementsProp,
  enteringUserMessageIds: enteringUserMessageIdsProp,
  tailAnchorMessageId: tailAnchorMessageIdProp,
  tailAnchorScrollInFlightRef,
  crossTaskOrigin: crossTaskOriginProp,
  subagentThread: subagentThreadProp,
  forkSource: forkSourceProp,
  isTemporaryThread: isTemporaryThreadProp,
  timelineEntries,
  messageChangeSignal: messageChangeSignalProp,
  hubWorkItemsByMessageId,
  turnDiffSummaryByAssistantMessageId,
  turnTimingByTurnId,
  conversationOnly: conversationOnlyProp,
  recoverableTurnId,
  turnRecoveryDisabled,
  onContinueFailedTurn,
  onChangeRecoveryModel: onChangeRecoveryModelProp,
  nowIso,
  expandedWorkGroups,
  onToggleWorkGroup,
  onOpenAgentActivity,
  onOpenTurnDiff,
  onOpenThread,
  onOpenAutomation,
  computerControlEnabled,
  onEnableComputerControl,
  revertTurnCountByUserMessageId,
  onRevertUserMessage: onRevertUserMessageProp,
  onUndoTurnFiles: onUndoTurnFilesProp,
  onEditUserMessage: onEditUserMessageProp,
  onRespondToAsyncUserInput,
  editableUserMessageId,
  activeTurnId,
  isRevertingCheckpoint,
  onImageExpand,
  onIsAtEndChange,
  onNavigate,
  onTrailHighlightsChange,
  onMessagesClickCapture,
  onMessagesMouseUp,
  onMessagesPointerCancel,
  onMessagesPointerDown,
  onMessagesPointerUp,
  onMessagesScroll,
  onMessagesTouchEnd,
  onMessagesTouchMove,
  onMessagesTouchStart,
  onMessagesWheel,
  onEmbeddedScrollIntent,
  onSendVisualChoice,
  threadId,
  markdownCwd,
  resolvedTheme,
  chatFontSizePx: chatFontSizePxProp,
  timestampFormat,
  workspaceRoot,
  keybindings,
  availableEditors,
  emptyStateContent,
  contentInsetRightPx,
  contentInsetBottomPx,
  contentInsetBottomClearancePx,
  findHighlight: findHighlightProp,
}: MessagesTimelineProps) {
  const { t } = useTranslation();

  // Defaults resolved in the body: an AssignmentPattern in the parameter list silently makes React Compiler bail out on the whole component.
  const workingLabel = workingLabelProp ?? t("chat:timeline_thinking");
  const workingIsThinking = workingLabelProp === undefined || workingLabelProp === "Thinking";
  const workingIsWaitingOnUser = isWaitingOnUserWorkingLabel(workingLabelProp);
  const workingIcon =
    workingIsThinking || workingIsWaitingOnUser
      ? null
      : workingLabel === "Checking message delivery…"
        ? MessageDeliveryCheckIcon
        : ActivityLoadingIcon;
  const worktreeSetup = worktreeSetupProp ?? null;
  const worktreeSetupPendingAction = worktreeSetupPendingActionProp ?? null;
  const followLiveOutput = followLiveOutputProp ?? false;
  const enteringUserMessageIds = enteringUserMessageIdsProp ?? EMPTY_MESSAGE_ID_SET;
  const tailAnchorMessageId = tailAnchorMessageIdProp ?? null;
  const forkSource = forkSourceProp ?? null;
  const isTemporaryThread = isTemporaryThreadProp ?? false;
  const findHighlight = findHighlightProp ?? null;
  // Event-only callbacks keep one identity; the owner rebuilds them every flush, which would re-render every cached row.
  const onForkFromMessage = useOptionalEventCallback(onForkFromMessageProp);
  const onChangeRecoveryModel = useOptionalEventCallback(onChangeRecoveryModelProp);
  const onRevertUserMessage = useStableCallback(onRevertUserMessageProp);
  const onUndoTurnFiles = useOptionalEventCallback(onUndoTurnFilesProp);
  const onEditUserMessage = useOptionalEventCallback(onEditUserMessageProp);
  const editorKeybindings = keybindings ?? EMPTY_EDITOR_KEYBINDINGS;
  const installedEditors = availableEditors ?? EMPTY_AVAILABLE_EDITORS;
  const userMessageBubbleBorderClass = userMessageBubbleBorderClassName(isTemporaryThread);
  // The anchor survives timeline remounts, so one set at mount describes a slide that already played: land at the end, do not replay it.
  const [inheritedTailAnchorMessageId] = useState<MessageId | null>(
    () => tailAnchorMessageIdProp ?? null,
  );
  const hasInheritedTailAnchor =
    inheritedTailAnchorMessageId !== null && tailAnchorMessageId === inheritedTailAnchorMessageId;
  const [settledTailAnchorMessageId, setSettledTailAnchorMessageId] = useState<MessageId | null>(
    () => inheritedTailAnchorMessageId,
  );
  const tailAnchorSlideInFlight =
    tailAnchorMessageId !== null && tailAnchorMessageId !== settledTailAnchorMessageId;
  const handleTailAnchorSlideFinished = useCallback((messageId: MessageId) => {
    setSettledTailAnchorMessageId((current) => (current === messageId ? current : messageId));
  }, []);
  const crossTaskOrigin = crossTaskOriginProp ?? null;
  const matesSourceThreadId = crossTaskOrigin?.sourceThreadId ?? null;
  const matesSourceMate = useMatesStore((store) =>
    matesSourceThreadId ? mateByThreadId(store.data, matesSourceThreadId) : null,
  );
  const subagentThread = subagentThreadProp ?? null;
  const normalizedChatFontSizePx = normalizeChatFontSizePx(
    chatFontSizePxProp ?? DEFAULT_CHAT_FONT_SIZE_PX,
  );
  // Bottom inset is viewport padding, not a taller footer, so the list's footer-layout and initial-scroll machinery is never resized externally.
  const listScrollStyle = useMemo(() => {
    if (!contentInsetRightPx && !contentInsetBottomPx) {
      return undefined;
    }
    const style: CSSProperties = {};
    if (contentInsetRightPx) {
      style.paddingRight = contentInsetRightPx;
    }
    if (contentInsetBottomPx) {
      style.paddingBottom = contentInsetBottomPx;
      Object.assign(
        style,
        composerOverlayScrollFadeVars(contentInsetBottomPx, contentInsetBottomClearancePx),
      );
    }
    return style;
  }, [contentInsetBottomClearancePx, contentInsetBottomPx, contentInsetRightPx]);
  const appTypographyScale = useMemo(
    () => getAppTypographyScale(normalizedChatFontSizePx),
    [normalizedChatFontSizePx],
  );
  const chatTypographyStyle = useMemo(
    () => getChatTranscriptTextStyle(normalizedChatFontSizePx),
    [normalizedChatFontSizePx],
  );
  const userMessageTypographyStyle = useMemo(
    () => getChatTranscriptUserMessageTextStyle(normalizedChatFontSizePx),
    [normalizedChatFontSizePx],
  );
  const chatMessageFooterStyle = useMemo(
    () => getChatMessageFooterTextStyle(normalizedChatFontSizePx),
    [normalizedChatFontSizePx],
  );
  const [localExpandedWorkGroups, setLocalExpandedWorkGroups] = useState<Record<string, boolean>>(
    {},
  );
  const expandedWorkGroupsState = expandedWorkGroups ?? localExpandedWorkGroups;
  const handleToggleWorkGroup = useCallback(
    (groupId: string) => {
      if (onToggleWorkGroup) {
        onToggleWorkGroup(groupId);
        return;
      }
      setLocalExpandedWorkGroups((current) => ({
        ...current,
        [groupId]: !(current[groupId] ?? false),
      }));
    },
    [onToggleWorkGroup],
  );
  const [expandedCollapsedWork, setExpandedCollapsedWork] = useState<Record<string, boolean>>({});
  const setCollapsedWorkExpanded = useCallback((messageId: string, open: boolean) => {
    setExpandedCollapsedWork((current) => ({
      ...current,
      [messageId]: open,
    }));
  }, []);
  const [toolGroupSummaryOverrides, setToolGroupSummaryOverrides] = useState<
    Record<string, boolean>
  >({});
  const setToolGroupSummaryOpen = useCallback((groupKey: string, open: boolean) => {
    setToolGroupSummaryOverrides((current) => ({
      ...current,
      [groupKey]: open,
    }));
  }, []);
  const [expandedFileListByTurnId, setExpandedFileListByTurnId] = useState<Record<string, boolean>>(
    {},
  );
  const [expandedUserMessagesById, setExpandedUserMessagesById] = useState<Record<string, boolean>>(
    {},
  );
  const toggleUserMessageExpanded = useCallback((messageId: MessageId) => {
    setExpandedUserMessagesById((previous) => ({
      ...previous,
      [messageId]: !(previous[messageId] ?? false),
    }));
  }, []);
  const [editingUserMessageId, setEditingUserMessageId] = useState<MessageId | null>(null);
  const [submittingEditedUserMessageId, setSubmittingEditedUserMessageId] =
    useState<MessageId | null>(null);
  const goalAchievements = goalAchievementsProp ?? EMPTY_GOAL_ACHIEVEMENTS;
  const goalAchievementByTurnId = useMemo<ReadonlyMap<TurnId, ThreadGoalAchievement>>(() => {
    if (goalAchievements.length === 0) {
      return EMPTY_GOAL_ACHIEVEMENTS_BY_TURN_ID;
    }
    const byTurnId = new Map<TurnId, ThreadGoalAchievement>();
    for (const achievement of goalAchievements) {
      if (achievement.turnId !== null) {
        byTurnId.set(achievement.turnId, achievement);
      }
    }
    return byTurnId;
  }, [goalAchievements]);
  const fallbackListRef = useRef<LegendListRef | null>(null);
  const resolvedListRef = listRef ?? fallbackListRef;
  const timelineRootRef = useRef<HTMLDivElement | null>(null);
  const observeTimelineRow = useTimelineRowOverlapGuard();
  const canRememberRowHeight = useCallback(
    (row: MessagesTimelineRow) =>
      row.kind === "message" &&
      !expandedUserMessagesById[row.message.id] &&
      editingUserMessageId !== row.message.id &&
      submittingEditedUserMessageId !== row.message.id &&
      !forkSource &&
      !crossTaskOrigin &&
      !subagentThread &&
      !hubWorkItemsByMessageId?.has(row.message.id),
    [
      expandedUserMessagesById,
      editingUserMessageId,
      submittingEditedUserMessageId,
      forkSource,
      crossTaskOrigin,
      subagentThread,
      hubWorkItemsByMessageId,
    ],
  );
  const rowHeightHints = useTimelineRowHeightHints(
    resolvedListRef,
    normalizedChatFontSizePx,
    heightCacheScope,
    canRememberRowHeight,
  );
  useTailAnchorScroll({
    listRef: resolvedListRef,
    timelineRootRef,
    anchorMessageId: hasInheritedTailAnchor ? null : tailAnchorMessageId,
    anchorScrollInFlightRef: tailAnchorScrollInFlightRef,
    onAnchorSlideFinished: handleTailAnchorSlideFinished,
    contentChangeSignal: timelineEntries,
    messageChangeSignal: messageChangeSignalProp ?? timelineEntries,
    animateAnchorSlide: animateTailAnchorSlide ?? !followLiveOutput,
  });

  const presentedWorktreeSetup = useWorktreeSetupPresentation(worktreeSetup);
  const conversationOnly = conversationOnlyProp === true;
  // Both maps are rebuilt every streamed flush; identity-stable maps keep `renderRowContent` (and `extraData`) stable.
  const derivedInlineVisualsById = useMemo(
    () => collectInlineVisuals(timelineEntries),
    [timelineEntries],
  );
  const inlineVisualsById = useStableValue(derivedInlineVisualsById, mapsEqual);
  const derivedInlineVisualOwners = useMemo(
    () => collectInlineVisualEmbedOwners(timelineEntries),
    [timelineEntries],
  );
  const inlineVisualOwners = useStableValue(derivedInlineVisualOwners, mapsEqual);
  const rowsInput = useMemo<MessagesTimelineRowsInput>(
    () => ({
      timelineEntries,
      isWorking,
      worktreeSetup: presentedWorktreeSetup?.snapshot ?? null,
      worktreeSetupOpen: presentedWorktreeSetup?.open ?? false,
      activeTurnInProgress,
      collapseFinishedTurns: collapseFinishedTurns !== false,
      activeTurnId,
      activeTurnStartedAt,
      turnDiffSummaryByAssistantMessageId,
      revertTurnCountByUserMessageId,
      ...(turnTimingByTurnId ? { turnTimingByTurnId } : {}),
      conversationOnly,
      embeddedVisualOwners: inlineVisualOwners,
    }),
    [
      timelineEntries,
      isWorking,
      presentedWorktreeSetup,
      activeTurnInProgress,
      collapseFinishedTurns,
      activeTurnId,
      activeTurnStartedAt,
      turnDiffSummaryByAssistantMessageId,
      revertTurnCountByUserMessageId,
      turnTimingByTurnId,
      conversationOnly,
      inlineVisualOwners,
    ],
  );
  const rows = useTimelineRows(rowsInput, heightCacheScope);
  const reading = useContext(TranscriptReadingContext);
  const structuralRows = useStableValue(rows, sameTimelineStructure);
  const readingTarget = reading?.initial;
  const readingIndex = useMemo(
    () =>
      readingTarget && !followLiveOutput
        ? structuralRows.findIndex((row) => row.id === readingTarget.rowId)
        : -1,
    [structuralRows, readingTarget, followLiveOutput],
  );
  const canRenderForkSourceDivider = forkSource !== null && onOpenThread !== undefined;
  const forkSourceDivider = useMemo(
    () =>
      forkSource && onOpenThread ? (
        <ForkSourceDivider source={forkSource} onOpenSourceThread={onOpenThread} />
      ) : null,
    [forkSource, onOpenThread],
  );
  const forkDividerBeforeRowId = useMemo(() => {
    if (!canRenderForkSourceDivider) {
      return null;
    }
    let lastImportedMessageIndex = -1;
    for (let index = 0; index < structuralRows.length; index += 1) {
      const row = structuralRows[index]!;
      if (row.kind === "message" && row.message.source === "fork-import") {
        lastImportedMessageIndex = index;
      }
    }
    return structuralRows[lastImportedMessageIndex + 1]?.id ?? null;
  }, [canRenderForkSourceDivider, structuralRows]);
  const forkDividerAtEnd = canRenderForkSourceDivider && forkDividerBeforeRowId === null;
  // Fixed inset only: the anchored-send reserve comes from LegendList's `anchoredEndSpace`; resizing the footer causes send-time scroll jumps.
  const listFooter = useMemo(
    () => (
      <>
        {forkDividerAtEnd ? (
          <div className={cn(CHAT_COLUMN_FRAME_CLASS_NAME, "px-1")}>{forkSourceDivider}</div>
        ) : null}
        <div
          aria-hidden="true"
          data-tail-anchor-spacer="true"
          style={{ height: BOTTOM_CONTENT_INSET_PX }}
        />
      </>
    ),
    [forkDividerAtEnd, forkSourceDivider],
  );
  // `anchorOffset` carries the container's CSS vertical padding, which the list cannot see because it reads only style props.
  const tailAnchorRowIndex = useMemo(() => {
    if (tailAnchorMessageId === null) {
      return -1;
    }
    return structuralRows.findIndex(
      (row) => row.kind === "message" && row.message.id === tailAnchorMessageId,
    );
  }, [structuralRows, tailAnchorMessageId]);
  const [anchorVerticalInsetPx, setAnchorVerticalInsetPx] = useState(0);
  useLayoutEffect(() => {
    if (tailAnchorMessageId === null) {
      return;
    }
    const node = getScrollContainer(resolvedListRef);
    const view = node?.ownerDocument.defaultView;
    if (!node || !view) {
      return;
    }
    // Measured by the node's own window: in the mini chat it is not this one.
    const style = view.getComputedStyle(node);
    // Only the *class-based* padding belongs here. The composer inset is applied through
    // `style.paddingBottom`, which the list already reads and reserves for itself —
    // counting it twice would push the anchored message a composer-height off the top.
    const bottomPadding = Math.max(
      0,
      (Number.parseFloat(style.paddingBottom) || 0) - (contentInsetBottomPx ?? 0),
    );
    const inset = (Number.parseFloat(style.paddingTop) || 0) + bottomPadding;
    setAnchorVerticalInsetPx((current) => (Math.abs(current - inset) > 0.5 ? inset : current));
  }, [contentInsetBottomPx, resolvedListRef, tailAnchorMessageId]);
  const anchoredEndSpace = useMemo(
    () =>
      tailAnchorRowIndex < 0
        ? undefined
        : {
            anchorIndex: tailAnchorRowIndex,
            anchorOffset: anchorVerticalInsetPx,
          },
    [anchorVerticalInsetPx, tailAnchorRowIndex],
  );
  // `anchoredEndSpaceSize` is internal to LegendList and absent from its public listener union; narrow the hook locally.
  useEffect(() => {
    const state = resolvedListRef.current?.getState?.();
    const listenForAnchoredEndSpace = state?.listen as
      | ((listenerType: "anchoredEndSpaceSize", callback: (size: number) => void) => () => void)
      | undefined;
    return listenForAnchoredEndSpace?.("anchoredEndSpaceSize", (size) => {
      timelineRootRef.current?.setAttribute("data-anchored-end-space", String(Math.round(size)));
    });
  }, [resolvedListRef]);
  const liveTailClaim = resolveLiveTailClaim(rows, workingIsThinking);
  const liveToolCallGroupId = liveTailClaim?.groupId ?? null;
  const liveToolCallChunkId = liveTailClaim?.chunkId ?? null;
  const liveToolCallEntryOnly = liveTailClaim?.entryOnly;
  const liveToolCallClaim = useMemo<LiveToolCallClaim | null>(
    () =>
      liveToolCallGroupId !== null && liveToolCallChunkId !== null
        ? {
            groupId: liveToolCallGroupId,
            chunkId: liveToolCallChunkId,
            entryOnly: liveToolCallEntryOnly,
          }
        : null,
    [liveToolCallGroupId, liveToolCallChunkId, liveToolCallEntryOnly],
  );
  const firstUserMessageId = useMemo(() => {
    for (const row of structuralRows) {
      if (row.kind === "message" && row.message.role === "user") {
        return row.message.id;
      }
    }
    return null;
  }, [structuralRows]);
  // The delivered-ids Set keeps its identity while members are unchanged: it reaches LegendList `extraData`, and a new one re-renders every row.
  const derivedSubagentDeliveredMessageIds = useMemo((): ReadonlySet<MessageId> => {
    if (!subagentThread) return EMPTY_MESSAGE_ID_SET;
    const ids = new Set<MessageId>();
    let answeringParent = false;
    for (const row of structuralRows) {
      if (row.kind !== "message") continue;
      if (row.message.role === "user") {
        answeringParent = row.message.dispatchOrigin === "agent";
      } else if (answeringParent && row.message.role === "assistant") {
        ids.add(row.message.id);
      }
    }
    return ids;
  }, [structuralRows, subagentThread]);
  const subagentDeliveredMessageIds = useStableValue(derivedSubagentDeliveredMessageIds, setsEqual);
  const liveSubagentRunEntryIds = useStableValue(
    liveSubagentRunEntryIdsProp ?? EMPTY_LIVE_SUBAGENT_RUN_ENTRY_IDS,
    setsEqual,
  );
  const settledTurnCollapseTransitions = useSettledTurnCollapseTransitions(structuralRows);
  const enteringMessageRowIds = useMessageSendEnterAnimations(
    structuralRows,
    enteringUserMessageIds,
  );
  const highlightedMessageId = useMessagesTimelineController({
    controllerRef,
    resolvedListRef,
    timelineRootRef,
    rows,
    findHighlight,
    onNavigate,
    setCollapsedWorkExpanded,
    setExpandedUserMessagesById,
  });
  const tailContentRowId = useMemo(() => {
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const row = rows[index]!;
      if (row.kind === "working" || row.kind === "worktree-setup") continue;
      if (isWorkRowYieldedToLiveToolCall(row, liveToolCallClaim)) continue;
      return row.id;
    }
    return null;
  }, [rows, liveToolCallClaim]);
  const latestEditableUserMessageId = editableUserMessageId ?? null;
  const hasRenderableTranscriptContent =
    hasMessages || rows.length > 0 || canRenderForkSourceDivider;
  const hasScrollContainer = hasRenderableTranscriptContent || isWorking;
  const {
    scrollTailExpansionToEnd,
    handleListScroll,
    handleMessagesPointerCancel,
    handleMessagesPointerDown,
    handleMessagesTouchMove,
    handleMessagesTouchStart,
    handleMessagesWheel,
    handleEmbeddedScrollIntent,
    handleViewableItemsChanged,
  } = useMessagesTimelineScroll({
    resolvedListRef,
    timelineRootRef,
    structuralRows,
    rowsLength: rows.length,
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
  });
  const inlineVisualActions = useMemo(
    () => ({ cwd: markdownCwd, onSendChoice: onSendVisualChoice }),
    [markdownCwd, onSendVisualChoice],
  );
  const renderInlineVisual = useCallback(
    (visualId: string) => {
      const visual = inlineVisualsById.get(visualId);
      if (visual === undefined || !threadId) return null;
      return (
        <InlineVisual
          threadId={ThreadId.makeUnsafe(threadId)}
          visual={visual}
          actions={inlineVisualActions}
          onScrollIntent={handleEmbeddedScrollIntent}
        />
      );
    },
    [handleEmbeddedScrollIntent, inlineVisualActions, inlineVisualsById, threadId],
  );
  const resolveInlineVisualEmbed = useMemo(
    () => createInlineVisualEmbedResolverCache(inlineVisualOwners, renderInlineVisual),
    [inlineVisualOwners, renderInlineVisual],
  );
  const toggleFileListExpanded = useCallback((turnId: TurnId) => {
    setExpandedFileListByTurnId((current) => ({
      ...current,
      [turnId]: !(current[turnId] ?? false),
    }));
  }, []);
  const cancelUserMessageEdit = useCallback(() => {
    setEditingUserMessageId(null);
  }, []);
  const startUserMessageEdit = useCallback((messageId: MessageId) => {
    setEditingUserMessageId(messageId);
  }, []);
  const submitUserMessageEdit = useCallback(
    (messageId: MessageId, text: string, allowEmpty = false) => {
      if (!onEditUserMessage) {
        return Promise.resolve();
      }
      const nextText = text.trim();
      if (!nextText && !allowEmpty) {
        return Promise.resolve();
      }
      setSubmittingEditedUserMessageId(messageId);
      return Promise.resolve(onEditUserMessage(messageId, nextText))
        .then((saved) => {
          if (saved) {
            cancelUserMessageEdit();
          }
        })
        .finally(() => {
          setSubmittingEditedUserMessageId(null);
        });
    },
    [cancelUserMessageEdit, onEditUserMessage],
  );

  const rowRenderContext = useMemo<MessagesTimelineRowRenderContext>(
    () => ({
      activeTurnInProgress,
      appTypographyScale,
      canPinMessage,
      cancelUserMessageEdit,
      chatMessageFooterStyle,
      chatTypographyStyle,
      computerControlEnabled,
      conversationOnly,
      crossTaskOrigin,
      editingUserMessageId,
      editorKeybindings,
      enteringMessageRowIds,
      expandedCollapsedWork,
      expandedFileListByTurnId,
      expandedUserMessagesById,
      expandedWorkGroupsState,
      findHighlight,
      firstUserMessageId,
      forkDividerBeforeRowId,
      forkSourceDivider,
      goalAchievementByTurnId,
      handleEmbeddedScrollIntent,
      handleToggleWorkGroup,
      highlightedMessageId,
      hubWorkItemsByMessageId,
      ignoreTimelineImageLoad,
      inlineVisualActions,
      installedEditors,
      isRevertingCheckpoint,
      isWorking,
      latestEditableUserMessageId,
      liveSubagentRunEntryIds,
      liveToolCallClaim,
      markdownCwd,
      matesSourceMate,
      normalizedChatFontSizePx,
      nowIso,
      observeTimelineRow,
      onChangeRecoveryModel,
      onContinueFailedTurn,
      onEditUserMessage,
      onEnableComputerControl,
      onForkFromMessage,
      onImageExpand,
      onOpenAgentActivity,
      onOpenAutomation,
      onOpenThread,
      onOpenTurnDiff,
      onResolveWorktreeSetup,
      onRespondToAsyncUserInput,
      onRevertUserMessage,
      onTogglePinMessage,
      onUndoTurnFiles,
      pinnedMessageIds,
      recoverableTurnId,
      resolvedTheme,
      resolveInlineVisualEmbed,
      scrollTailExpansionToEnd,
      setCollapsedWorkExpanded,
      setToolGroupSummaryOpen,
      settledTurnCollapseTransitions,
      startUserMessageEdit,
      subagentDeliveredMessageIds,
      subagentThread,
      submitUserMessageEdit,
      submittingEditedUserMessageId,
      tailContentRowId,
      threadId,
      timestampFormat,
      toggleFileListExpanded,
      toggleUserMessageExpanded,
      toolGroupSummaryOverrides,
      turnRecoveryDisabled,
      userMessageBubbleBorderClass,
      userMessageTypographyStyle,
      workingIcon,
      workingIsThinking,
      workingIsWaitingOnUser,
      workingLabel,
      workspaceRoot,
      worktreeSetupPendingAction,
    }),
    [
      activeTurnInProgress,
      appTypographyScale,
      canPinMessage,
      cancelUserMessageEdit,
      chatMessageFooterStyle,
      chatTypographyStyle,
      computerControlEnabled,
      conversationOnly,
      crossTaskOrigin,
      editingUserMessageId,
      editorKeybindings,
      enteringMessageRowIds,
      expandedCollapsedWork,
      expandedFileListByTurnId,
      expandedUserMessagesById,
      expandedWorkGroupsState,
      findHighlight,
      firstUserMessageId,
      forkDividerBeforeRowId,
      forkSourceDivider,
      goalAchievementByTurnId,
      handleEmbeddedScrollIntent,
      handleToggleWorkGroup,
      highlightedMessageId,
      hubWorkItemsByMessageId,
      inlineVisualActions,
      installedEditors,
      isRevertingCheckpoint,
      isWorking,
      latestEditableUserMessageId,
      liveSubagentRunEntryIds,
      liveToolCallClaim,
      markdownCwd,
      matesSourceMate,
      normalizedChatFontSizePx,
      nowIso,
      observeTimelineRow,
      onChangeRecoveryModel,
      onContinueFailedTurn,
      onEditUserMessage,
      onEnableComputerControl,
      onForkFromMessage,
      onImageExpand,
      onOpenAgentActivity,
      onOpenAutomation,
      onOpenThread,
      onOpenTurnDiff,
      onResolveWorktreeSetup,
      onRespondToAsyncUserInput,
      onRevertUserMessage,
      onTogglePinMessage,
      onUndoTurnFiles,
      pinnedMessageIds,
      recoverableTurnId,
      resolvedTheme,
      resolveInlineVisualEmbed,
      scrollTailExpansionToEnd,
      setCollapsedWorkExpanded,
      setToolGroupSummaryOpen,
      settledTurnCollapseTransitions,
      startUserMessageEdit,
      subagentDeliveredMessageIds,
      subagentThread,
      submitUserMessageEdit,
      submittingEditedUserMessageId,
      tailContentRowId,
      threadId,
      timestampFormat,
      toggleFileListExpanded,
      toggleUserMessageExpanded,
      toolGroupSummaryOverrides,
      turnRecoveryDisabled,
      userMessageBubbleBorderClass,
      userMessageTypographyStyle,
      workingIcon,
      workingIsThinking,
      workingIsWaitingOnUser,
      workingLabel,
      workspaceRoot,
      worktreeSetupPendingAction,
    ],
  );

  const renderRowContent = useCallback(
    (row: MessagesTimelineRow) => (
      <MessagesTimelineRowContent row={row} context={rowRenderContext} />
    ),
    [rowRenderContext],
  );

  // LegendList re-renders a cached row only when its data or `extraData` changes, so every value a row reads must be carried here.
  const timelineExtraData = useMemo(
    () => ({
      renderRowContent,
      hubWorkItemsByMessageId,
      crossTaskOrigin,
      subagentThread,
      subagentDeliveredMessageIds,
      editingUserMessageId,
      enteringMessageRowIds,
      expandedCollapsedWork,
      expandedFileListByTurnId,
      expandedUserMessagesById,
      expandedWorkGroupsState,
      findHighlight,
      firstUserMessageId,
      highlightedMessageId,
      liveToolCallChunkId,
      liveToolCallEntryOnly,
      liveToolCallGroupId,
      pinnedMessageIds,
      settledTurnCollapseTransitions,
      submittingEditedUserMessageId,
      toolGroupSummaryOverrides,
    }),
    [
      renderRowContent,
      hubWorkItemsByMessageId,
      crossTaskOrigin,
      subagentThread,
      subagentDeliveredMessageIds,
      editingUserMessageId,
      enteringMessageRowIds,
      expandedCollapsedWork,
      expandedFileListByTurnId,
      expandedUserMessagesById,
      expandedWorkGroupsState,
      findHighlight,
      firstUserMessageId,
      highlightedMessageId,
      liveToolCallChunkId,
      liveToolCallEntryOnly,
      liveToolCallGroupId,
      pinnedMessageIds,
      settledTurnCollapseTransitions,
      submittingEditedUserMessageId,
      toolGroupSummaryOverrides,
    ],
  );

  if (!hasScrollContainer) {
    return (
      <div className="flex h-full flex-col">
        {historyHeader}
        <div className="flex flex-1 items-center justify-center">
          {emptyStateContent ?? (
            <p className="text-ui leading-snug text-[var(--color-text-foreground-tertiary)]">
              {t("chat:timeline_sendMessageToStart")}
            </p>
          )}
        </div>
      </div>
    );
  }

  return (
    <InlineVisualEmbedContext.Provider value={null}>
      <div ref={timelineRootRef} className="contents" data-messages-timeline-root="true">
        <LegendList<MessagesTimelineRow>
          ref={resolvedListRef}
          data={rows}
          keyExtractor={(row) => row.id}
          renderItem={({ item }) => renderRowContent(item)}
          estimatedItemSize={90}
          getEstimatedItemSize={rowHeightHints.getEstimatedItemSize}
          onItemSizeChanged={rowHeightHints.onItemSizeChanged}
          // LegendList caches rendered rows, so every local expansion map that changes row content must go through extraData.
          extraData={timelineExtraData}
          // Keyed off the inherited anchor, not `tailAnchorSlideInFlight`: LegendList re-targets the end on each data change while that is true.
          {...(readingTarget && readingIndex >= 0
            ? {
                initialScrollIndex: {
                  index: readingIndex,
                  viewOffset: readingTarget.viewOffset,
                },
              }
            : { initialScrollAtEnd: tailAnchorMessageId === null || hasInheritedTailAnchor })}
          {...(anchoredEndSpace ? { anchoredEndSpace } : {})}
          maintainScrollAtEnd={followLiveOutput && !tailAnchorSlideInFlight}
          maintainScrollAtEndThreshold={
            followLiveOutput && !tailAnchorSlideInFlight ? Number.POSITIVE_INFINITY : 0.1
          }
          {...(tailAnchorMessageId !== null
            ? { maintainVisibleContentPosition: false }
            : !followLiveOutput
              ? { maintainVisibleContentPosition: true }
              : {})}
          onClickCapture={onMessagesClickCapture}
          onMouseUp={onMessagesMouseUp}
          onPointerCancel={handleMessagesPointerCancel}
          onPointerDown={handleMessagesPointerDown}
          onPointerUp={onMessagesPointerUp}
          onScroll={handleListScroll}
          {...(onTrailHighlightsChange
            ? {
                onViewableItemsChanged: handleViewableItemsChanged,
                viewabilityConfig: TRAIL_VIEWABILITY_CONFIG,
              }
            : {})}
          onTouchEnd={onMessagesTouchEnd}
          onTouchMove={handleMessagesTouchMove}
          onTouchStart={handleMessagesTouchStart}
          onWheel={handleMessagesWheel}
          data-chat-scroll-container="true"
          // LegendList sets overflow inline, so a CSS class cannot stop this vertical transcript gaining a horizontal scrollbar.
          showsHorizontalScrollIndicator={false}
          ListFooterComponent={listFooter}
          ListHeaderComponent={historyHeader}
          className={cn(
            "scroll-edge-fade h-full overscroll-y-contain py-3 [scrollbar-gutter:stable] sm:py-4",
            ENVIRONMENT_CONTENT_INSET_MOTION_CLASS,
            CHAT_COLUMN_GUTTER_CLASS_NAME,
          )}
          {...(listScrollStyle ? { style: listScrollStyle } : {})}
        />
      </div>
    </InlineVisualEmbedContext.Provider>
  );
});
