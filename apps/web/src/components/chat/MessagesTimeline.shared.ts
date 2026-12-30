import {
  type EditorId,
  type HubWorkItem,
  type MessageId,
  type ResolvedKeybindingsConfig,
  type ThreadGoalAchievement,
  type ThreadId,
  type TurnId,
} from "@qooqi/contracts";
import { type LegendListRef } from "@legendapp/list/react";
import { type CSSProperties, type ReactNode, type RefObject } from "react";
import { type TimestampFormat } from "../../appSettings";
import { getAppTypographyScale } from "../../lib/appTypography";
import { type TurnDiffSummary, type WorktreeSetupResolutionAction } from "../../types";
import { type LucideIcon } from "~/lib/icons";
import { mateByThreadId } from "~/mates/matesState.logic";
import { type CrossTaskOrigin } from "./CrossTaskOriginLabel";
import { type ExpandedImagePreview } from "./ExpandedImagePreview";
import {
  type CollapsedTurnItem,
  type MessagesTimelineRow,
  collectAbsoluteFilePathsFromWorkEntries,
} from "./MessagesTimeline.logic";
import { type SubagentThreadPresentation } from "./SubagentThreadIntro";
import { type ThreadFindHighlight, type ThreadFindMatch } from "./threadFind.logic";

export const MAX_VISIBLE_CHANGED_FILES = 3;
export const MESSAGE_HOVER_REVEAL_CLASS_NAME =
  "opacity-0 transition-opacity pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto focus-visible:opacity-100 focus-visible:pointer-events-auto";
export const TRAIL_VIEWABILITY_CONFIG = { itemVisiblePercentThreshold: 0 } as const;

export interface MessagesTimelineController {
  scrollToMessage: (
    messageId: MessageId,
    options?: { segmentIndex?: number; fineScrollFind?: boolean },
  ) => void;
  setActiveFindMatch: (match: ThreadFindMatch | null) => void;
  scrollToWorkEntry: (entryId: string) => void;
}

export type MessageTimelineRow = Extract<MessagesTimelineRow, { kind: "message" }>;
export type TimelineMessage = MessageTimelineRow["message"];
export type SettledTurnCollapseTransition = {
  open: boolean;
  items: readonly CollapsedTurnItem[];
};
export type FileDiffStat = { additions: number; deletions: number };

export interface LiveToolCallClaim {
  groupId: string;
  chunkId: string;
  entryOnly: true | undefined;
}

export interface MessagesTimelineRowRenderContext {
  activeTurnInProgress: boolean;
  appTypographyScale: ReturnType<typeof getAppTypographyScale>;
  canPinMessage: ((messageId: MessageId) => boolean) | undefined;
  cancelUserMessageEdit: () => void;
  chatMessageFooterStyle: CSSProperties;
  chatTypographyStyle: CSSProperties;
  computerControlEnabled: boolean | undefined;
  conversationOnly: boolean;
  crossTaskOrigin: CrossTaskOrigin | null;
  editingUserMessageId: MessageId | null;
  editorKeybindings: ResolvedKeybindingsConfig;
  enteringMessageRowIds: ReadonlySet<string>;
  expandedCollapsedWork: Record<string, boolean>;
  expandedFileListByTurnId: Record<string, boolean>;
  expandedUserMessagesById: Record<string, boolean>;
  expandedWorkGroupsState: Record<string, boolean>;
  findHighlight: ThreadFindHighlight | null;
  firstUserMessageId: MessageId | null;
  forkDividerBeforeRowId: string | null;
  forkSourceDivider: ReactNode;
  goalAchievementByTurnId: ReadonlyMap<TurnId, ThreadGoalAchievement>;
  handleEmbeddedScrollIntent: (upward: boolean) => void;
  handleToggleWorkGroup: (groupId: string) => void;
  highlightedMessageId: MessageId | null;
  hubWorkItemsByMessageId: ReadonlyMap<MessageId, readonly HubWorkItem[]> | undefined;
  ignoreTimelineImageLoad: () => void;
  inlineVisualActions: {
    cwd: string | undefined;
    onSendChoice: ((message: string) => void) | undefined;
  };
  installedEditors: ReadonlyArray<EditorId>;
  isRevertingCheckpoint: boolean;
  isWorking: boolean;
  latestEditableUserMessageId: MessageId | null;
  liveSubagentRunEntryIds: ReadonlySet<string>;
  liveToolCallClaim: LiveToolCallClaim | null;
  markdownCwd: string | undefined;
  matesSourceMate: ReturnType<typeof mateByThreadId>;
  normalizedChatFontSizePx: number;
  nowIso: string | undefined;
  observeTimelineRow: (node: HTMLDivElement | null) => void;
  onChangeRecoveryModel: (() => void) | undefined;
  onContinueFailedTurn: ((turnId: TurnId) => Promise<boolean>) | undefined;
  onEditUserMessage:
    | ((messageId: MessageId, text: string) => boolean | Promise<boolean>)
    | undefined;
  onEnableComputerControl: (() => void) | undefined;
  onForkFromMessage: ((messageId: MessageId) => void) | undefined;
  onImageExpand: (preview: ExpandedImagePreview) => void;
  onOpenAgentActivity: ((activityId: string) => void) | undefined;
  onOpenAutomation: ((automationId: string) => void) | undefined;
  onOpenThread: ((threadId: ThreadId) => void) | undefined;
  onOpenTurnDiff: (turnId: TurnId, filePath?: string) => void;
  onResolveWorktreeSetup: ((action: WorktreeSetupResolutionAction) => void) | undefined;
  onRespondToAsyncUserInput:
    | ((messageId: MessageId, answers: readonly string[]) => Promise<void>)
    | undefined;
  onRevertUserMessage: (messageId: MessageId) => void;
  onTogglePinMessage: ((messageId: MessageId) => void) | undefined;
  onUndoTurnFiles: ((turnCounts: readonly number[]) => void) | undefined;
  pinnedMessageIds: ReadonlySet<MessageId> | undefined;
  recoverableTurnId: TurnId | null | undefined;
  resolvedTheme: "light" | "dark";
  resolveInlineVisualEmbed: (messageId: string) => (visualId: string) => ReactNode;
  scrollTailExpansionToEnd: () => void;
  setCollapsedWorkExpanded: (messageId: string, open: boolean) => void;
  setToolGroupSummaryOpen: (groupKey: string, open: boolean) => void;
  settledTurnCollapseTransitions: Readonly<Record<string, SettledTurnCollapseTransition>>;
  startUserMessageEdit: (messageId: MessageId) => void;
  subagentDeliveredMessageIds: ReadonlySet<MessageId>;
  subagentThread: SubagentThreadPresentation | null;
  submitUserMessageEdit: (
    messageId: MessageId,
    text: string,
    allowEmpty?: boolean,
  ) => Promise<void>;
  submittingEditedUserMessageId: MessageId | null;
  tailContentRowId: string | null;
  threadId: string | null | undefined;
  timestampFormat: TimestampFormat;
  toggleFileListExpanded: (turnId: TurnId) => void;
  toggleUserMessageExpanded: (messageId: MessageId) => void;
  toolGroupSummaryOverrides: Record<string, boolean>;
  turnRecoveryDisabled: boolean | undefined;
  userMessageBubbleBorderClass: string;
  userMessageTypographyStyle: CSSProperties;
  workingIcon: LucideIcon | null;
  workingIsThinking: boolean;
  workingIsWaitingOnUser: boolean;
  workingLabel: string;
  workspaceRoot: string | undefined;
  worktreeSetupPendingAction: WorktreeSetupResolutionAction | null;
}

// LegendList access goes through module-level helpers: an inline `ref.current` on `listRef ?? fallbackListRef` makes React Compiler bail out.
export function scrollLegendListToEnd(listRef: RefObject<LegendListRef | null>): void {
  void listRef.current?.scrollToEnd?.({ animated: false });
}

export function scrollLegendListToIndex(
  listRef: RefObject<LegendListRef | null>,
  params: Parameters<LegendListRef["scrollToIndex"]>[0],
): Promise<void> | undefined {
  return listRef.current?.scrollToIndex(params);
}

export function cssAttributeSelectorValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function getMonotonicTimeMs(): number {
  return typeof performance === "undefined" ? Date.now() : performance.now();
}

export function ignoreTimelineImageLoad(): void {}

export function sameTimelineStructure(
  previous: readonly MessagesTimelineRow[],
  next: readonly MessagesTimelineRow[],
): boolean {
  if (previous.length !== next.length) return false;
  for (let i = 0; i < next.length; i += 1) {
    const before = previous[i]!;
    const after = next[i]!;
    if (before === after) continue;
    if (before.id !== after.id || before.kind !== after.kind) return false;
    if (before.kind !== "message" || after.kind !== "message") continue;
    if (
      before.message.id !== after.message.id ||
      before.message.role !== after.message.role ||
      before.message.source !== after.message.source ||
      before.message.dispatchOrigin !== after.message.dispatchOrigin ||
      before.message.streaming !== after.message.streaming ||
      before.assistantTurnInProgress !== after.assistantTurnInProgress ||
      before.collapsedTurnItems !== after.collapsedTurnItems
    )
      return false;
  }
  return true;
}

const EMPTY_FILE_DIFF_STATS: ReadonlyMap<string, FileDiffStat> = new Map();
const knownAbsoluteFilePathsByRow = new WeakMap<MessageTimelineRow, string[]>();
const fileDiffStatsByTurnSummary = new WeakMap<
  TurnDiffSummary,
  ReadonlyMap<string, FileDiffStat>
>();

export function knownAbsoluteFilePathsForRow(row: MessageTimelineRow): string[] {
  const cached = knownAbsoluteFilePathsByRow.get(row);
  if (cached) return cached;
  const paths = collectAbsoluteFilePathsFromWorkEntries([
    ...(row.leadingWorkEntries ?? []),
    ...(row.inlineWorkEntries ?? []),
    ...(row.collapsedTurnItems ?? []).flatMap((item) => (item.kind === "work" ? [item.entry] : [])),
  ]);
  knownAbsoluteFilePathsByRow.set(row, paths);
  return paths;
}

export function fileDiffStatByPathForTurnSummary(
  turnSummary: TurnDiffSummary | undefined,
): ReadonlyMap<string, FileDiffStat> {
  if (!turnSummary) return EMPTY_FILE_DIFF_STATS;
  const cached = fileDiffStatsByTurnSummary.get(turnSummary);
  if (cached) return cached;
  const stats = new Map(
    turnSummary.files.map((file) => [
      file.path,
      { additions: file.additions ?? 0, deletions: file.deletions ?? 0 },
    ]),
  );
  fileDiffStatsByTurnSummary.set(turnSummary, stats);
  return stats;
}

// Module scope: the per-message cache is written while rows render, which React Compiler rejects inside a component.
export function createInlineVisualEmbedResolverCache(
  owners: ReadonlyMap<string, string>,
  renderInlineVisual: (visualId: string) => ReactNode,
): (messageId: string) => (visualId: string) => ReactNode {
  const resolvers = new Map<string, (visualId: string) => ReactNode>();
  return (messageId) => {
    let resolver = resolvers.get(messageId);
    if (!resolver) {
      resolver = (visualId) =>
        owners.get(visualId) === messageId ? renderInlineVisual(visualId) : null;
      resolvers.set(messageId, resolver);
    }
    return resolver;
  };
}
