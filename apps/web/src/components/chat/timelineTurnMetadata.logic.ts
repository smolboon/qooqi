import {
  type InlineVisualActivityPayload,
  type MessageId,
  type OrchestrationLatestTurn,
  type OrchestrationThreadActivity,
  type ThreadId,
  type TurnId,
} from "@qooqi/contracts";
import { readInlineVisualEmbedIds } from "@qooqi/shared/inlineVisual";
import { isLocalAbsolutePath } from "@qooqi/shared/path";
import { t } from "~/i18n";
import { registerIdleCacheReclaimer } from "~/lib/rendererIdleCacheRegistry";
import { subscribeThreadDetailEvictions } from "~/threadDetailSubscriptionRetention";
import { type TimelineEntry, type WorkLogEntry } from "../../session-logic";
import { normalizeCompactToolLabel as normalizeCompactToolLabelValue } from "../../lib/toolCallLabel";
import { type ChatMessage, type TurnDiffSummary } from "../../types";
import {
  type CollapsedTurnItem,
  type MessagesTimelineRow,
  type ThreadFindJumpTarget,
  type TimelineDurationMessage,
  type TurnDiffSummaryIndex,
  type TurnHeader,
  type TurnResumedBy,
  type TurnTiming,
} from "./timelineRowTypes.logic";

export function canSubmitUserMessageEdit(input: {
  draft: string;
  allowEmpty: boolean;
  disabled: boolean;
}): boolean {
  return (input.allowEmpty || input.draft.trim().length > 0) && !input.disabled;
}

function activityPayloadRecord(
  activity: OrchestrationThreadActivity,
): Record<string, unknown> | null {
  const payload = activity.payload;
  return typeof payload === "object" && payload !== null && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

const MAX_TURN_FAILURE_REASON_CHARS = 80;

export function summarizeTurnFailureReason(input: {
  errorCode?: string | null;
  message?: string | null;
}): string | null {
  const message = input.message?.trim() ?? "";
  if (input.errorCode === "server_overloaded" || /at capacity|overloaded/i.test(message)) {
    return "model at capacity";
  }
  if (/usage limit|rate limit|quota|out of credits/i.test(message)) {
    return "usage limit reached";
  }
  const firstLine = message.split(/\r?\n/u, 1)[0]?.trim() ?? "";
  if (firstLine.length === 0) {
    return null;
  }
  return firstLine.length > MAX_TURN_FAILURE_REASON_CHARS
    ? `${firstLine.slice(0, MAX_TURN_FAILURE_REASON_CHARS - 1).trimEnd()}…`
    : firstLine;
}

export function deriveTurnTimingByTurnId(input: {
  turnDiffSummaries: ReadonlyArray<Pick<TurnDiffSummary, "turnId" | "startedAt" | "completedAt">>;
  latestTurn: Pick<
    OrchestrationLatestTurn,
    "turnId" | "state" | "startedAt" | "completedAt"
  > | null;
  activities: ReadonlyArray<OrchestrationThreadActivity>;
}): ReadonlyMap<TurnId, TurnTiming> {
  const timings = new Map<TurnId, TurnTiming>();
  const update = (turnId: TurnId, patch: Partial<TurnTiming>) => {
    const timing = timings.get(turnId);
    timings.set(turnId, {
      startedAt: timing?.startedAt ?? null,
      completedAt: timing?.completedAt ?? null,
      interrupted: timing?.interrupted ?? false,
      ...(timing?.failed ? { failed: true, failureReason: timing.failureReason ?? null } : {}),
      ...patch,
    });
  };
  for (const summary of input.turnDiffSummaries) {
    timings.set(summary.turnId, {
      startedAt: summary.startedAt ?? null,
      completedAt: summary.completedAt,
      interrupted: false,
    });
  }
  const settledStateByTurnId = new Map<TurnId, unknown>();
  const stopRequestedAtByTurnId = new Map<TurnId, string>();
  for (const activity of input.activities) {
    if (activity.turnId === null) continue;
    const payload = activityPayloadRecord(activity);
    if (activity.kind === "turn.stop-requested" && payload?.requestedBy === "user") {
      if (!stopRequestedAtByTurnId.has(activity.turnId))
        stopRequestedAtByTurnId.set(activity.turnId, activity.createdAt);
      continue;
    }
    if (activity.kind === "turn.started") {
      update(activity.turnId, {
        startedAt: timings.get(activity.turnId)?.startedAt ?? activity.createdAt,
      });
    }
    if (activity.kind === "turn.completed") {
      update(activity.turnId, {
        completedAt: timings.get(activity.turnId)?.completedAt ?? activity.createdAt,
      });
    }
    if (activity.kind === "turn.completed" || activity.kind === "turn.aborted") {
      settledStateByTurnId.set(
        activity.turnId,
        activity.kind === "turn.aborted" ? "interrupted" : payload?.state,
      );
    }
    const stopped =
      activity.kind === "turn.aborted" ||
      (activity.kind === "turn.completed" &&
        (payload?.state === "interrupted" || payload?.state === "cancelled"));
    if (stopped) {
      update(activity.turnId, {
        completedAt: timings.get(activity.turnId)?.completedAt ?? activity.createdAt,
        interrupted: true,
      });
      continue;
    }
    const failed =
      (activity.kind === "turn.completed" &&
        (payload?.state === "failed" || activity.tone === "error")) ||
      activity.kind === "runtime.error";
    if (failed) {
      const previousReason = timings.get(activity.turnId)?.failureReason ?? null;
      update(activity.turnId, {
        failed: true,
        failureReason:
          summarizeTurnFailureReason({
            errorCode: nonEmptyString(payload?.errorCode),
            message: nonEmptyString(payload?.errorMessage) ?? nonEmptyString(payload?.message),
          }) ?? previousReason,
        ...(activity.kind === "turn.completed"
          ? { completedAt: timings.get(activity.turnId)?.completedAt ?? activity.createdAt }
          : {}),
      });
    }
  }
  for (const [turnId, state] of settledStateByTurnId) {
    const timing = timings.get(turnId);
    if (timing?.failed && state === "completed") {
      const { failed: _failed, failureReason: _failureReason, ...rest } = timing;
      timings.set(turnId, rest);
    }
  }
  const latestTurn = input.latestTurn;
  if (latestTurn) {
    const timing = timings.get(latestTurn.turnId);
    update(latestTurn.turnId, {
      startedAt: latestTurn.startedAt ?? timing?.startedAt ?? null,
      completedAt: latestTurn.completedAt ?? timing?.completedAt ?? null,
      interrupted: latestTurn.state === "interrupted" || (timing?.interrupted ?? false),
      ...(latestTurn.state === "error" && !timing?.failed
        ? { failed: true, failureReason: null }
        : {}),
    });
  }
  for (const [turnId, timing] of timings) {
    const requestedAt = stopRequestedAtByTurnId.get(turnId);
    if (
      timing.interrupted &&
      !timing.failed &&
      requestedAt &&
      timing.completedAt &&
      Date.parse(requestedAt) <= Date.parse(timing.completedAt)
    ) {
      timings.set(turnId, { ...timing, stoppedByUser: true });
    }
  }
  return timings;
}

const TURN_RESUMED_TASK_MESSAGES = {
  finished: "chat:turnResumedTaskFinished",
  failed: "chat:turnResumedTaskFailed",
  stopped: "chat:turnResumedTaskStopped",
  updated: "chat:turnResumedTaskUpdated",
} as const;

const TURN_RESUMED_TASKS_MESSAGES = {
  finished: "chat:turnResumedTasksFinished",
  failed: "chat:turnResumedTasksFailed",
  stopped: "chat:turnResumedTasksStopped",
  updated: "chat:turnResumedTasksUpdated",
} as const;

// React callers pass their hook translator so the compiler observes locale changes.
export function formatTurnResumedBy(
  resumedBy: ReadonlyArray<TurnResumedBy>,
  translate: typeof t = t,
): string {
  if (resumedBy.length === 1) {
    const only = resumedBy[0]!;
    return translate(TURN_RESUMED_TASK_MESSAGES[only.outcome], {
      description: only.description ?? translate("chat:backgroundTask"),
    });
  }
  const outcomes = new Set(resumedBy.map((item) => item.outcome));
  return translate(
    outcomes.size === 1
      ? TURN_RESUMED_TASKS_MESSAGES[resumedBy[0]!.outcome]
      : "chat:turnResumedTasksEnded",
    { count: resumedBy.length },
  );
}

export function formatTurnHeaderLabel(
  header: Pick<TurnHeader, "elapsed" | "outcome" | "reason" | "resumedBy">,
  translate: typeof t = t,
): string {
  switch (header.outcome) {
    case "stopped":
      return header.elapsed
        ? translate("chat:turnStoppedByYouAfter", { elapsed: header.elapsed })
        : translate("chat:turnStoppedByYou");
    case "interrupted": {
      const base = header.elapsed
        ? translate("chat:turnInterruptedAfter", { elapsed: header.elapsed })
        : translate("chat:runStatus_interrupted");
      return header.reason ? `${base} · ${header.reason}` : base;
    }
    case "completed":
      if (header.resumedBy && header.resumedBy.length > 0) {
        const task = formatTurnResumedBy(header.resumedBy, translate);
        return header.elapsed
          ? translate("chat:turnResumedAfter", { task, elapsed: header.elapsed })
          : translate("chat:turnResumed", { task });
      }
      return header.elapsed
        ? translate("chat:turnWorkedFor", { elapsed: header.elapsed })
        : translate("common:detail_details");
  }
}

interface TimelineDiffMessage {
  id: MessageId;
  role: "user" | "assistant" | "system";
  turnId?: TurnId | null;
}

export function resolveWorkEntryJumpTarget(
  rows: readonly MessagesTimelineRow[],
  entryId: string,
): {
  rowIndex: number;
  cardEntryId: string;
  expandCollapsedWorkMessageId?: MessageId;
} | null {
  const matches = (entry: WorkLogEntry) =>
    entry.id === entryId || (entry.subagentRun?.entryIds ?? []).includes(entryId);
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex]!;
    if (row.kind === "work" && row.groupedEntries.some(matches)) {
      const cardEntryId = row.groupedEntries.every((entry) => entry.subagentRun)
        ? (row.groupedEntries[0]?.id ?? entryId)
        : entryId;
      return { rowIndex, cardEntryId };
    }
    if (row.kind !== "message") continue;
    const hasEntry = (entries: readonly WorkLogEntry[] | undefined) =>
      (entries ?? []).some(matches);
    if (hasEntry(row.leadingWorkEntries) || hasEntry(row.inlineWorkEntries)) {
      return { rowIndex, cardEntryId: entryId };
    }
    const collapsed = (row.collapsedTurnItems ?? []).find(
      (item) => item.kind === "work" && matches(item.entry),
    );
    if (collapsed?.kind === "work") {
      return {
        rowIndex: turnHeaderRowIndex(rows, rowIndex),
        cardEntryId: collapsed.entry.id,
        expandCollapsedWorkMessageId: row.message.id,
      };
    }
  }
  return null;
}

export function resolveThreadFindJumpTarget(
  rows: readonly MessagesTimelineRow[],
  match: { messageId: MessageId; segmentIndex?: number },
): ThreadFindJumpTarget | null {
  const { messageId, segmentIndex } = match;
  if (segmentIndex !== undefined) {
    const segmentRowIndex = rows.findIndex(
      (row) =>
        row.kind === "message-segment" &&
        row.message.id === messageId &&
        row.segmentIndex === segmentIndex,
    );
    if (segmentRowIndex >= 0) {
      return { rowIndex: segmentRowIndex, visibleMessageId: messageId };
    }
  }

  const messageRowIndex = rows.findIndex(
    (row) => row.kind === "message" && row.message.id === messageId,
  );
  if (messageRowIndex >= 0) {
    return { rowIndex: messageRowIndex, visibleMessageId: messageId };
  }

  const anySegmentRowIndex = rows.findIndex(
    (row) => row.kind === "message-segment" && row.message.id === messageId,
  );
  if (anySegmentRowIndex >= 0) {
    return { rowIndex: anySegmentRowIndex, visibleMessageId: messageId };
  }

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex]!;
    if (row.kind !== "message" || row.message.role !== "assistant") {
      continue;
    }
    const hasNarration = (row.collapsedTurnItems ?? []).some(
      (item) => item.kind === "narration" && item.message.id === messageId,
    );
    if (!hasNarration) {
      continue;
    }
    return {
      rowIndex: turnHeaderRowIndex(rows, rowIndex),
      visibleMessageId: row.message.id,
      expandCollapsedWorkMessageId: row.message.id,
      collapsedNarrationMessageId: messageId,
    };
  }

  return null;
}

function turnHeaderRowIndex(rows: readonly MessagesTimelineRow[], messageRowIndex: number): number {
  const row = rows[messageRowIndex];
  const headerRowId = row?.kind === "message" ? row.turnHeaderRowId : undefined;
  if (headerRowId === undefined) return messageRowIndex;
  const headerRowIndex = rows.findIndex((candidate) => candidate.id === headerRowId);
  return headerRowIndex >= 0 ? headerRowIndex : messageRowIndex;
}

export function computeMessageDurationStart(
  messages: ReadonlyArray<TimelineDurationMessage>,
): Map<string, string> {
  const result = new Map<string, string>();
  let lastBoundary: string | null = null;

  for (const message of messages) {
    if (message.role === "user") {
      lastBoundary = message.createdAt;
    }
    result.set(message.id, lastBoundary ?? message.createdAt);
    if (message.role === "assistant" && message.completedAt) {
      lastBoundary = message.completedAt;
    }
  }

  return result;
}

export function normalizeCompactToolLabel(value: string): string {
  return normalizeCompactToolLabelValue(value);
}

// A multi-line value is tool output: only lines that are bare absolute paths count, so a blob ending in a path never becomes the known path.
function collectWorkEntryPathCandidates(paths: Set<string>, value: string | undefined) {
  const trimmed = value?.trim();
  if (!trimmed) return;
  if (!/[\r\n]/.test(trimmed)) {
    if (isLocalAbsolutePath(trimmed)) paths.add(trimmed);
    return;
  }
  for (const line of trimmed.split(/\r?\n/)) {
    const candidate = line.trim();
    if (candidate && !/\s/.test(candidate) && isLocalAbsolutePath(candidate)) {
      paths.add(candidate);
    }
  }
}

export function collectAbsoluteFilePathsFromWorkEntries(
  entries: ReadonlyArray<WorkLogEntry>,
): string[] {
  const paths = new Set<string>();
  for (const entry of entries) {
    for (const path of entry.changedFiles ?? []) {
      if (isLocalAbsolutePath(path)) paths.add(path);
    }
    collectWorkEntryPathCandidates(paths, entry.detail);
    collectWorkEntryPathCandidates(paths, entry.command);
  }
  return [...paths];
}

export function resolveAssistantMessageCopyState({
  text,
  showCopyButton,
  streaming,
}: {
  text: string | null;
  showCopyButton: boolean;
  streaming: boolean;
}) {
  const normalizedText = text?.trim() ? text : null;
  return {
    text: normalizedText,
    visible: showCopyButton && normalizedText !== null && !streaming,
  };
}

type AssistantMessageDisplayInput = {
  readonly message: Pick<ChatMessage, "text" | "streaming">;
  readonly leadingWorkEntries?: ReadonlyArray<WorkLogEntry>;
  readonly inlineWorkEntries?: ReadonlyArray<WorkLogEntry>;
  readonly collapsedTurnItems?: ReadonlyArray<CollapsedTurnItem>;
};

function isVisibleGeneratedImageEntry(entry: WorkLogEntry): boolean {
  return (
    entry.itemType === "image_generation" &&
    entry.activityKind === "tool.completed" &&
    entry.tone !== "error"
  );
}

export function resolveAssistantMessageDisplayText(
  input: AssistantMessageDisplayInput,
): string | null {
  if (input.message.text) {
    return input.message.text;
  }
  if (input.message.streaming) {
    return "";
  }

  const hasVisibleGeneratedImage = [
    ...(input.leadingWorkEntries ?? []),
    ...(input.inlineWorkEntries ?? []),
    ...(input.collapsedTurnItems ?? []).flatMap((item) =>
      item.kind === "work" ? [item.entry] : [],
    ),
  ].some(isVisibleGeneratedImageEntry);

  return hasVisibleGeneratedImage ? null : "(empty response)";
}

export function resolveTurnDiffAnchors(
  messages: ReadonlyArray<TimelineDiffMessage>,
  wantedTurnIds?: ReadonlySet<string>,
): Map<string, MessageId> {
  const lastAssistantIdBySegment: (MessageId | null)[] = [null];
  const segmentByTurnId = new Map<string, number>();
  let segment = 0;
  for (const message of messages) {
    if (message.role === "user") {
      segment += 1;
      lastAssistantIdBySegment[segment] = null;
      continue;
    }
    if (message.role !== "assistant") continue;
    lastAssistantIdBySegment[segment] = message.id;
    if (message.turnId && (!wantedTurnIds || wantedTurnIds.has(message.turnId))) {
      segmentByTurnId.set(message.turnId, segment);
    }
  }

  const anchorByTurnId = new Map<string, MessageId>();
  for (const [turnId, segmentIndex] of segmentByTurnId) {
    const terminalAssistantMessageId = lastAssistantIdBySegment[segmentIndex];
    if (terminalAssistantMessageId) {
      anchorByTurnId.set(turnId, terminalAssistantMessageId);
    }
  }
  return anchorByTurnId;
}

export function buildTurnDiffSummaryByAssistantMessageId(input: {
  turnDiffSummaries: ReadonlyArray<TurnDiffSummary>;
  messages: ReadonlyArray<TimelineDiffMessage>;
}): Map<MessageId, TurnDiffSummary> {
  const byMessageId = new Map<MessageId, TurnDiffSummary>();
  if (input.turnDiffSummaries.length === 0) return byMessageId;

  const summaryByTurnId = new Map<string, TurnDiffSummary>();
  for (const summary of input.turnDiffSummaries) {
    summaryByTurnId.set(summary.turnId, summary);
  }

  const anchorByTurnId = resolveTurnDiffAnchors(input.messages, new Set(summaryByTurnId.keys()));
  for (const [turnId, summary] of summaryByTurnId) {
    const terminalAssistantMessageId = anchorByTurnId.get(turnId);
    if (!terminalAssistantMessageId) continue;

    byMessageId.set(
      terminalAssistantMessageId,
      mergeTurnDiffSummaries(byMessageId.get(terminalAssistantMessageId), summary),
    );
  }
  return byMessageId;
}

const EMPTY_TURN_DIFF_SUMMARY_INDEX: TurnDiffSummaryIndex = {
  byAssistantMessageId: new Map(),
  summaries: [],
  terminalAssistantMessageIds: [],
  checkpointTurnCounts: [],
};

function sameElements<T>(left: ReadonlyArray<T>, right: ReadonlyArray<T>): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

const turnDiffSummaryIndexByThreadId = new Map<ThreadId, TurnDiffSummaryIndex>();
const MAX_CACHED_TURN_DIFF_SUMMARY_INDEXES = 8;

subscribeThreadDetailEvictions((threadId) => {
  turnDiffSummaryIndexByThreadId.delete(threadId);
});
registerIdleCacheReclaimer(() => {
  turnDiffSummaryIndexByThreadId.clear();
});

function rememberTurnDiffSummaryIndex(
  threadId: ThreadId,
  index: TurnDiffSummaryIndex,
): TurnDiffSummaryIndex {
  turnDiffSummaryIndexByThreadId.delete(threadId);
  turnDiffSummaryIndexByThreadId.set(threadId, index);
  if (turnDiffSummaryIndexByThreadId.size > MAX_CACHED_TURN_DIFF_SUMMARY_INDEXES) {
    const oldestThreadId = turnDiffSummaryIndexByThreadId.keys().next().value;
    if (oldestThreadId !== undefined) {
      turnDiffSummaryIndexByThreadId.delete(oldestThreadId);
    }
  }
  return index;
}

export function deriveTurnDiffSummaryIndex(input: {
  threadId: ThreadId;
  turnDiffSummaries: ReadonlyArray<TurnDiffSummary>;
  messages: ReadonlyArray<TimelineDiffMessage>;
  inferredCheckpointTurnCountByTurnId: Readonly<Record<string, number | undefined>>;
}): TurnDiffSummaryIndex {
  const previous = turnDiffSummaryIndexByThreadId.get(input.threadId) ?? null;
  if (input.turnDiffSummaries.length === 0) {
    return rememberTurnDiffSummaryIndex(
      input.threadId,
      previous?.summaries.length === 0 ? previous : EMPTY_TURN_DIFF_SUMMARY_INDEX,
    );
  }

  const summaryByTurnId = new Map<string, TurnDiffSummary>();
  for (const summary of input.turnDiffSummaries) {
    summaryByTurnId.set(summary.turnId, summary);
  }
  const anchorByTurnId = resolveTurnDiffAnchors(input.messages, new Set(summaryByTurnId.keys()));

  const summaries: TurnDiffSummary[] = [];
  const terminalAssistantMessageIds: (MessageId | null)[] = [];
  const checkpointTurnCounts: (number | undefined)[] = [];
  for (const [turnId, summary] of summaryByTurnId) {
    summaries.push(summary);
    terminalAssistantMessageIds.push(anchorByTurnId.get(turnId) ?? null);
    checkpointTurnCounts.push(
      summary.checkpointTurnCount ?? input.inferredCheckpointTurnCountByTurnId[turnId],
    );
  }

  if (
    previous &&
    sameElements(previous.summaries, summaries) &&
    sameElements(previous.terminalAssistantMessageIds, terminalAssistantMessageIds) &&
    sameElements(previous.checkpointTurnCounts, checkpointTurnCounts)
  ) {
    return rememberTurnDiffSummaryIndex(input.threadId, previous);
  }

  const byAssistantMessageId = new Map<MessageId, TurnDiffSummary>();
  for (let index = 0; index < summaries.length; index += 1) {
    const terminalAssistantMessageId = terminalAssistantMessageIds[index];
    if (!terminalAssistantMessageId) continue;
    const summary = {
      ...summaries[index]!,
      checkpointTurnCount: checkpointTurnCounts[index],
    };
    byAssistantMessageId.set(
      terminalAssistantMessageId,
      mergeTurnDiffSummaries(byAssistantMessageId.get(terminalAssistantMessageId), summary),
    );
  }
  return rememberTurnDiffSummaryIndex(input.threadId, {
    byAssistantMessageId,
    summaries,
    terminalAssistantMessageIds,
    checkpointTurnCounts,
  });
}

const checkpointTurnCountsFor = (summary: TurnDiffSummary): number[] => {
  if (
    summary.files.length === 0 ||
    summary.status === "missing" ||
    summary.status === "error" ||
    summary.checkpointRef === undefined ||
    summary.checkpointRef.startsWith("provider-diff:")
  ) {
    return [];
  }
  return (
    summary.checkpointTurnCounts ??
    (summary.checkpointTurnCount === undefined ? [] : [summary.checkpointTurnCount])
  );
};

export function mergeTurnDiffSummaries(
  existing: TurnDiffSummary | undefined,
  next: TurnDiffSummary,
): TurnDiffSummary {
  if (!existing) {
    const checkpointTurnCounts = checkpointTurnCountsFor(next);
    return { ...next, checkpointTurnCounts };
  }

  const filesByPath = new Map(existing.files.map((file) => [file.path, file]));
  for (const file of next.files) {
    filesByPath.set(file.path, file);
  }
  const checkpointTurnCounts = new Set([
    ...checkpointTurnCountsFor(existing),
    ...checkpointTurnCountsFor(next),
  ]);
  const undoMetadata =
    checkpointTurnCountsFor(next).length > 0
      ? next
      : checkpointTurnCountsFor(existing).length > 0
        ? existing
        : next;
  const allDisplayedFilesUndoable = [existing, next].every(
    (summary) => summary.files.length === 0 || checkpointTurnCountsFor(summary).length > 0,
  );

  return {
    ...next,
    files: [...filesByPath.values()],
    checkpointRef: undoMetadata.checkpointRef,
    status: undoMetadata.status,
    checkpointTurnCount: undoMetadata.checkpointTurnCount,
    checkpointTurnCounts: allDisplayedFilesUndoable
      ? [...checkpointTurnCounts].toSorted((left, right) => left - right)
      : [],
  };
}

export function deriveTerminalAssistantMessageIds(
  messages: ReadonlyArray<TimelineDurationMessage>,
): Set<string> {
  const terminalAssistantMessageIds = new Set<string>();
  let latestAssistantMessageId: string | null = null;

  for (const message of messages) {
    if (message.role !== "assistant") {
      if (latestAssistantMessageId) {
        terminalAssistantMessageIds.add(latestAssistantMessageId);
        latestAssistantMessageId = null;
      }
      continue;
    }
    latestAssistantMessageId = message.id;
  }

  if (latestAssistantMessageId) {
    terminalAssistantMessageIds.add(latestAssistantMessageId);
  }

  return terminalAssistantMessageIds;
}

export function deriveContinuedAssistantMessageIds(
  messages: ReadonlyArray<TimelineDurationMessage>,
  terminalAssistantMessageIds: ReadonlySet<string>,
  wakeIds: ReadonlySet<string>,
): Set<string> {
  const continuedAssistantMessageIds = new Set<string>();
  let latestTerminalId: string | null = null;
  let wokenAfterTerminal = false;

  for (const message of messages) {
    if (wakeIds.has(message.id)) {
      wokenAfterTerminal = latestTerminalId !== null;
      continue;
    }
    if (message.role !== "assistant") {
      latestTerminalId = null;
      wokenAfterTerminal = false;
      continue;
    }
    if (latestTerminalId !== null && wokenAfterTerminal) {
      continuedAssistantMessageIds.add(latestTerminalId);
    }
    latestTerminalId = terminalAssistantMessageIds.has(message.id) ? message.id : null;
    wokenAfterTerminal = false;
  }

  return continuedAssistantMessageIds;
}

export function deriveReplyCopyTextByMessageId(
  messages: ReadonlyArray<Pick<TimelineDurationMessage, "id" | "role"> & { text?: string }>,
  terminalAssistantMessageIds: ReadonlySet<string>,
  continuedAssistantMessageIds: ReadonlySet<string>,
  wakeIds: ReadonlySet<string>,
): Map<string, string> {
  const replyCopyTextByMessageId = new Map<string, string>();
  let earlierAnswers: string[] = [];

  for (const message of messages) {
    if (wakeIds.has(message.id)) continue;
    if (message.role !== "assistant") {
      earlierAnswers = [];
      continue;
    }
    if (!terminalAssistantMessageIds.has(message.id)) continue;
    const text = message.text?.trim() ?? "";
    if (continuedAssistantMessageIds.has(message.id)) {
      if (text) earlierAnswers.push(text);
      continue;
    }
    if (earlierAnswers.length > 0 && text) {
      replyCopyTextByMessageId.set(message.id, [...earlierAnswers, text].join("\n\n"));
    }
    earlierAnswers = [];
  }

  return replyCopyTextByMessageId;
}

const EMPTY_INLINE_VISUALS: ReadonlyMap<string, InlineVisualActivityPayload> = new Map();
const EMPTY_INLINE_VISUAL_OWNERS: ReadonlyMap<string, string> = new Map();

export function collectInlineVisuals(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): ReadonlyMap<string, InlineVisualActivityPayload> {
  let visuals: Map<string, InlineVisualActivityPayload> | null = null;
  for (const entry of timelineEntries) {
    if (entry.kind === "work" && entry.entry.inlineVisual) {
      visuals ??= new Map();
      visuals.set(entry.entry.inlineVisual.visualId, entry.entry.inlineVisual);
    }
  }
  return visuals ?? EMPTY_INLINE_VISUALS;
}

export function collectInlineVisualEmbedOwners(
  entries: ReadonlyArray<TimelineEntry>,
): ReadonlyMap<string, string> {
  let turnByVisual: Map<string, string> | null = null;
  for (const entry of entries) {
    if (entry.kind === "work" && entry.entry.inlineVisual && entry.entry.turnId) {
      turnByVisual ??= new Map();
      turnByVisual.set(entry.entry.inlineVisual.visualId, entry.entry.turnId);
    }
  }
  if (!turnByVisual) {
    return EMPTY_INLINE_VISUAL_OWNERS;
  }
  const visualTurnIds = new Set(turnByVisual.values());
  const replyByTurn = new Map<string, { id: string; text: string }>();
  for (const entry of entries) {
    if (
      (entry.kind === "message" || entry.kind === "message-segment") &&
      entry.message.role === "assistant" &&
      entry.message.turnId &&
      visualTurnIds.has(entry.message.turnId)
    ) {
      replyByTurn.set(entry.message.turnId, entry.message);
    }
  }
  const owners = new Map<string, string>();
  for (const [turnId, reply] of replyByTurn) {
    for (const id of readInlineVisualEmbedIds(reply.text)) {
      if (turnByVisual.get(id) === turnId) owners.set(id, reply.id);
    }
  }
  return owners;
}
