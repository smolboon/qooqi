import { type InlineVisualActivityPayload, type MessageId, type TurnId } from "@qooqi/contracts";
import { type TimelineEntry, type WorkLogEntry } from "../../session-logic";
import { type WorkLogUserInputExchangeItem } from "../../workLog";
import { type ToolCallGroupSummary } from "./toolCallGroup.logic";
import {
  type ChatMessage,
  type ProposedPlan,
  type TurnDiffSummary,
  type WorktreeSetupSnapshot,
  type WorktreeSetupStep,
} from "../../types";

export type CollapsedTurnItem =
  | { kind: "work"; id: string; entry: WorkLogEntry }
  | { kind: "narration"; id: string; message: ChatMessage };

export type CollapsedTurnChunk =
  | { kind: "item"; item: CollapsedTurnItem }
  | { kind: "tool-group"; id: string; entries: WorkLogEntry[] };

export type WorkEntryChunk =
  | { kind: "item"; id: string; entry: WorkLogEntry }
  | { kind: "tool-group"; id: string; entries: WorkLogEntry[] };

export type CollapsedTurnLine =
  | { kind: "item"; item: CollapsedTurnItem }
  | { kind: "group"; id: string; entries: WorkLogEntry[]; summary: ToolCallGroupSummary };

export interface WorkEntryRenderPlanChunk {
  id: string;
  entries: WorkLogEntry[];
  summary: ToolCallGroupSummary | null;
}

export interface CappedWorkEntryRenderPlan {
  chunks: WorkEntryRenderPlanChunk[];
  hasOverflow: boolean;
  hiddenEntryCount: number;
}

export type WorkLine =
  | { kind: "entry"; entry: WorkLogEntry }
  | { kind: "group"; id: string; entries: WorkLogEntry[]; summary: ToolCallGroupSummary }
  | { kind: "overflow"; hiddenCount: number };

export type LiveToolCallTone = "running" | "status" | "failed";

export interface LiveToolCallDisplay {
  entry: WorkLogEntry;
  tone: LiveToolCallTone;
}

export interface LiveToolCallTarget {
  groupId: string;
  chunkId: string;
  entryOnly?: true | undefined;
  display: LiveToolCallDisplay | null;
}

export interface TurnTiming {
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly interrupted: boolean;
  readonly stoppedByUser?: boolean;
  readonly failed?: boolean;
  readonly failureReason?: string | null;
}

export interface TimelineDurationMessage {
  id: string;
  role: "user" | "assistant" | "system";
  createdAt: string;
  turnId?: string | null;
  completedAt?: string | undefined;
}

export interface TurnResumedBy {
  readonly description: string | null;
  readonly outcome: "finished" | "failed" | "stopped" | "updated";
}

export interface TurnHeader {
  readonly elapsed: string | null;
  readonly endedAt: string | null;
  readonly outcome: "completed" | "stopped" | "interrupted";
  readonly reason: string | null;
  readonly resumedBy: ReadonlyArray<TurnResumedBy> | null;
}

export interface TurnEndMarker {
  readonly elapsed: string | null;
  readonly outcome: "stopped" | "interrupted";
  readonly reason: string | null;
}

export type MessagesTimelineRow =
  | {
      kind: "work";
      id: string;
      createdAt: string;
      groupedEntries: WorkLogEntry[];
      turnEndMarker?: TurnEndMarker;
    }
  | {
      kind: "message";
      id: string;
      createdAt: string;
      message: ChatMessage;
      leadingWorkEntries?: WorkLogEntry[];
      leadingWorkGroupId?: string;
      inlineWorkEntries?: WorkLogEntry[];
      inlineWorkGroupId?: string;
      collapsedTurnItems?: CollapsedTurnItem[];
      connectorProposalIds?: string[];
      swarmIds?: string[];
      turnHeader?: TurnHeader;
      turnHeaderRowId?: string;
      turnEndMarker?: TurnEndMarker;
      durationStart: string;
      showAssistantCopyButton: boolean;
      assistantResponseContinues?: true;
      assistantReplyCopyText?: string;
      assistantCopyStreaming: boolean;
      assistantTurnDiffSummary?: TurnDiffSummary | undefined;
      assistantTurnInProgress?: boolean | undefined;
      revertTurnCount?: number | undefined;
    }
  | {
      kind: "message-segment";
      id: string;
      createdAt: string;
      message: ChatMessage;
      segmentIndex: number;
    }
  | {
      kind: "proposed-plan";
      id: string;
      createdAt: string;
      proposedPlan: ProposedPlan;
    }
  | {
      kind: "user-input";
      id: string;
      createdAt: string;
      entry: WorkLogEntry & { userInputExchange: ReadonlyArray<WorkLogUserInputExchangeItem> };
    }
  | {
      kind: "inline-visual";
      id: string;
      createdAt: string;
      visual: InlineVisualActivityPayload;
      turnId?: TurnId;
      turnHeaderSource?: Extract<MessagesTimelineRow, { kind: "message" }>;
      turnEndMarker?: TurnEndMarker;
    }
  | {
      kind: "working";
      id: string;
      createdAt: string | null;
      liveToolCall?: LiveToolCallTarget;
    }
  | {
      kind: "working-header";
      id: string;
      createdAt: string;
      resumedBy?: ReadonlyArray<TurnResumedBy> | null;
    }
  | {
      kind: "worktree-setup";
      id: string;
      steps: ReadonlyArray<WorktreeSetupStep>;
      open: boolean;
    };

export interface StableMessagesTimelineRowsState {
  byId: Map<string, MessagesTimelineRow>;
  result: MessagesTimelineRow[];
}

export interface ThreadFindJumpTarget {
  rowIndex: number;
  visibleMessageId: MessageId;
  expandCollapsedWorkMessageId?: MessageId;
  collapsedNarrationMessageId?: MessageId;
}

export interface TurnDiffSummaryIndex {
  readonly byAssistantMessageId: Map<MessageId, TurnDiffSummary>;
  readonly summaries: ReadonlyArray<TurnDiffSummary>;
  readonly terminalAssistantMessageIds: ReadonlyArray<MessageId | null>;
  readonly checkpointTurnCounts: ReadonlyArray<number | undefined>;
}

export type MessagesTimelineRowsInput = {
  timelineEntries: ReadonlyArray<TimelineEntry>;
  isWorking: boolean;
  worktreeSetup: WorktreeSetupSnapshot | null;
  worktreeSetupOpen: boolean;
  activeTurnInProgress?: boolean;
  collapseFinishedTurns?: boolean;
  activeTurnId?: TurnId | null | undefined;
  activeTurnStartedAt: string | null;
  turnDiffSummaryByAssistantMessageId: ReadonlyMap<MessageId, TurnDiffSummary>;
  revertTurnCountByUserMessageId: ReadonlyMap<MessageId, number>;
  turnTimingByTurnId?: ReadonlyMap<TurnId, TurnTiming>;
  conversationOnly?: boolean;
  embeddedVisualOwners?: ReadonlyMap<string, string>;
};

export type MessagesTimelineRowsCache = {
  scopeKey: string | undefined;
  settledCount: number;
  entries: ReadonlyArray<TimelineEntry>;
  rows: MessagesTimelineRow[];
  turnTimings: ReadonlyMap<TurnId, TurnTiming | undefined>;
  hasChrome: boolean;
  foldedWithTerminalAssistantMessageId: string | null;
  tailTerminalAssistantMessageId: string | null;
  embeddedVisualOwners: ReadonlyMap<string, string>;
  flags: TimelineRowsDerivationFlags;
};

export type TimelineRowsDerivationFlags = {
  isWorking: boolean;
  activeTurnInProgress: boolean;
  activeTurnId: TurnId | null;
  activeTurnStartedAt: string | null;
  worktreeSetup: WorktreeSetupSnapshot | null;
  worktreeSetupOpen: boolean;
  collapseFinishedTurns: boolean;
  conversationOnly: boolean;
};

export type MessagesTimelineRowsDerivation = {
  rows: MessagesTimelineRow[];
  cache: MessagesTimelineRowsCache | null;
};
