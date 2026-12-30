import { type TurnId } from "@qooqi/contracts";
import { type TimelineEntry, type WorkLogEntry, formatElapsed } from "../../session-logic";
import { startsNewUserTurn } from "../../workLog";
import { mergeSubagentRunEntries } from "./SubagentRunCard.logic";
import {
  type CollapsedTurnItem,
  type MessagesTimelineRow,
  type MessagesTimelineRowsCache,
  type MessagesTimelineRowsDerivation,
  type MessagesTimelineRowsInput,
  type TimelineDurationMessage,
  type TimelineRowsDerivationFlags,
  type TurnHeader,
  type TurnResumedBy,
  type TurnTiming,
} from "./timelineRowTypes.logic";
import { findLiveToolCallTarget, isStandaloneWorkEntry } from "./timelineWorkLines.logic";
import {
  collectInlineVisualEmbedOwners,
  computeMessageDurationStart,
  deriveContinuedAssistantMessageIds,
  deriveReplyCopyTextByMessageId,
  deriveTerminalAssistantMessageIds,
  mergeTurnDiffSummaries,
} from "./timelineTurnMetadata.logic";

export type {
  CappedWorkEntryRenderPlan,
  CollapsedTurnChunk,
  CollapsedTurnItem,
  CollapsedTurnLine,
  LiveToolCallDisplay,
  LiveToolCallTarget,
  LiveToolCallTone,
  MessagesTimelineRow,
  MessagesTimelineRowsCache,
  MessagesTimelineRowsDerivation,
  MessagesTimelineRowsInput,
  StableMessagesTimelineRowsState,
  ThreadFindJumpTarget,
  TimelineDurationMessage,
  TurnDiffSummaryIndex,
  TurnEndMarker,
  TurnHeader,
  TurnResumedBy,
  TurnTiming,
  WorkEntryChunk,
  WorkEntryRenderPlanChunk,
  WorkLine,
} from "./timelineRowTypes.logic";

export {
  capOpenWorkEntryRenderChunks,
  chunkCollapsedTurnItems,
  chunkWorkEntries,
  collapsedTurnLines,
  collapsibleHiddenRowCount,
  findLiveToolCallTarget,
  foldedTurnItems,
  hasGenericFileChangeEntry,
  inlineWorkGroupListEntries,
  inlineWorkLines,
  isFoldedWorkEntryChunk,
  isPinnedSubagentRunEntry,
  isStandaloneWorkEntry,
  isWorkRowYieldedToLiveToolCall,
  MAX_VISIBLE_WORK_LOG_ENTRIES,
  MIN_HIDDEN_ROWS_TO_COLLAPSE,
  pickLiveToolCallDisplay,
  planWorkEntryRenderChunks,
  qooqiThreadCreationsOf,
  resolveLiveTailClaim,
  standaloneWorkGroupListEntries,
  standaloneWorkLines,
  turnHeaderShowsWithoutWork,
  withoutLiveToolCallRun,
} from "./timelineWorkLines.logic";

export {
  buildTurnDiffSummaryByAssistantMessageId,
  canSubmitUserMessageEdit,
  collectAbsoluteFilePathsFromWorkEntries,
  collectInlineVisualEmbedOwners,
  collectInlineVisuals,
  computeMessageDurationStart,
  deriveContinuedAssistantMessageIds,
  deriveReplyCopyTextByMessageId,
  deriveTerminalAssistantMessageIds,
  deriveTurnDiffSummaryIndex,
  deriveTurnTimingByTurnId,
  formatTurnHeaderLabel,
  formatTurnResumedBy,
  normalizeCompactToolLabel,
  resolveAssistantMessageCopyState,
  resolveAssistantMessageDisplayText,
  resolveThreadFindJumpTarget,
  resolveTurnDiffAnchors,
  resolveWorkEntryJumpTarget,
  summarizeTurnFailureReason,
} from "./timelineTurnMetadata.logic";

export { computeStableMessagesTimelineRows } from "./timelineRowStability.logic";

function isSubagentRunWorkRow(entries: ReadonlyArray<WorkLogEntry>): boolean {
  return entries.length > 0 && entries.every((entry) => entry.subagentRun);
}

const groupedEntriesEqual = (
  left: ReadonlyArray<WorkLogEntry>,
  right: ReadonlyArray<WorkLogEntry>,
) => left.length === right.length && left.every((entry, index) => entry === right[index]);

interface CachedTimelineRowsDerivation {
  readonly input: MessagesTimelineRowsInput;
  readonly result: MessagesTimelineRow[];
}

const timelineRowsDerivationCache = new WeakMap<
  ReadonlyArray<TimelineEntry>,
  CachedTimelineRowsDerivation
>();

function haveSameMapEntries<K, V>(
  left: ReadonlyMap<K, V> | undefined,
  right: ReadonlyMap<K, V> | undefined,
): boolean {
  if (left === right) return true;
  if ((left?.size ?? 0) !== (right?.size ?? 0)) return false;
  if (!left || !right) return true;
  for (const [key, value] of left) {
    if (!right.has(key) || right.get(key) !== value) return false;
  }
  return true;
}

function sameTimelineRowsInput(
  left: MessagesTimelineRowsInput,
  right: MessagesTimelineRowsInput,
): boolean {
  return (
    left.timelineEntries === right.timelineEntries &&
    left.isWorking === right.isWorking &&
    left.worktreeSetup === right.worktreeSetup &&
    left.worktreeSetupOpen === right.worktreeSetupOpen &&
    left.activeTurnInProgress === right.activeTurnInProgress &&
    left.collapseFinishedTurns === right.collapseFinishedTurns &&
    left.activeTurnId === right.activeTurnId &&
    left.activeTurnStartedAt === right.activeTurnStartedAt &&
    left.conversationOnly === right.conversationOnly &&
    haveSameMapEntries(
      left.turnDiffSummaryByAssistantMessageId,
      right.turnDiffSummaryByAssistantMessageId,
    ) &&
    haveSameMapEntries(left.revertTurnCountByUserMessageId, right.revertTurnCountByUserMessageId) &&
    haveSameMapEntries(left.turnTimingByTurnId, right.turnTimingByTurnId) &&
    haveSameMapEntries(left.embeddedVisualOwners, right.embeddedVisualOwners)
  );
}

function rememberTimelineRowsDerivation(
  input: MessagesTimelineRowsInput,
  result: MessagesTimelineRow[],
): MessagesTimelineRow[] {
  // Some callers mutate the same map between flushes; cache the values that produced these rows, not the live map references.
  const snapshot: MessagesTimelineRowsInput = {
    ...input,
    turnDiffSummaryByAssistantMessageId: new Map(input.turnDiffSummaryByAssistantMessageId),
    revertTurnCountByUserMessageId: new Map(input.revertTurnCountByUserMessageId),
    ...(input.turnTimingByTurnId ? { turnTimingByTurnId: new Map(input.turnTimingByTurnId) } : {}),
    ...(input.embeddedVisualOwners
      ? { embeddedVisualOwners: new Map(input.embeddedVisualOwners) }
      : {}),
  };
  timelineRowsDerivationCache.set(input.timelineEntries, { input: snapshot, result });
  return result;
}

type TimelineRowsRange = {
  entries: ReadonlyArray<TimelineEntry>;
  startIndex: number;
  lastUserMessageEntryIndex: number;
  embeddedVisualOwners: ReadonlyMap<string, string>;
};

type TimelineRowsRangeResult = {
  rows: MessagesTimelineRow[];
  terminalAssistantMessageIds: ReadonlySet<string>;
};

function buildTimelineRowsForRange(
  input: MessagesTimelineRowsInput,
  range: TimelineRowsRange,
): TimelineRowsRangeResult {
  const nextRows: MessagesTimelineRow[] = [];
  const entries = range.entries;
  const firstIndex = range.startIndex;
  const endIndex = firstIndex + entries.length;
  const embeddedVisualOwners = range.embeddedVisualOwners;
  const wakeIds = new Set<string>();
  const responseMessages = entries.flatMap(
    (entry): Array<TimelineDurationMessage & { text?: string }> => {
      if (entry.kind === "message") return [entry.message];
      if (entry.kind !== "work" || !wakesAgent(entry.entry)) return [];
      wakeIds.add(entry.id);
      return [{ id: entry.id, role: "user", createdAt: entry.createdAt }];
    },
  );
  const durationStartByMessageId = computeMessageDurationStart(responseMessages);
  const terminalAssistantMessageIds = deriveTerminalAssistantMessageIds(responseMessages);
  const continuedAssistantMessageIds = deriveContinuedAssistantMessageIds(
    responseMessages,
    terminalAssistantMessageIds,
    wakeIds,
  );
  const replyCopyTextByMessageId = deriveReplyCopyTextByMessageId(
    responseMessages,
    terminalAssistantMessageIds,
    continuedAssistantMessageIds,
    wakeIds,
  );
  let pendingWorkGroup: Extract<MessagesTimelineRow, { kind: "work" }> | null = null;
  const lastUserMessageEntryIndex = range.lastUserMessageEntryIndex;

  const appendWorkEntriesToPreviousAssistant = (
    groupedEntries: WorkLogEntry[],
    groupId: string,
  ): boolean => {
    const previousRow = nextRows.at(-1);
    if (
      !previousRow ||
      previousRow.kind !== "message" ||
      previousRow.message.role !== "assistant"
    ) {
      return false;
    }

    const nextInlineWorkEntries = previousRow.inlineWorkEntries
      ? [...previousRow.inlineWorkEntries, ...groupedEntries]
      : groupedEntries;

    if (groupedEntriesEqual(previousRow.inlineWorkEntries ?? [], nextInlineWorkEntries)) {
      return true;
    }

    previousRow.inlineWorkEntries = nextInlineWorkEntries;
    previousRow.inlineWorkGroupId ??= groupId;
    return true;
  };

  const flushPendingWorkGroup = (options?: { attachToPreviousAssistant?: boolean }) => {
    if (!pendingWorkGroup) return;
    const shouldAttachToPreviousAssistant = options?.attachToPreviousAssistant ?? true;
    if (
      !shouldAttachToPreviousAssistant ||
      !appendWorkEntriesToPreviousAssistant(pendingWorkGroup.groupedEntries, pendingWorkGroup.id)
    ) {
      nextRows.push(pendingWorkGroup);
    }
    pendingWorkGroup = null;
  };

  for (let index = firstIndex; index < endIndex; index += 1) {
    const timelineEntry = entries[index - firstIndex];
    if (!timelineEntry) {
      continue;
    }

    if (timelineEntry.kind === "work") {
      const run = [
        { entry: timelineEntry.entry, id: timelineEntry.id, createdAt: timelineEntry.createdAt },
      ];
      let cursor = index + 1;
      while (cursor < endIndex) {
        const nextEntry = entries[cursor - firstIndex];
        if (!nextEntry || nextEntry.kind !== "work") break;
        run.push({ entry: nextEntry.entry, id: nextEntry.id, createdAt: nextEntry.createdAt });
        cursor += 1;
      }
      for (const runEntry of run) {
        if (runEntry.entry.subagentRun) {
          flushPendingWorkGroup({ attachToPreviousAssistant: false });
          const previous = nextRows.at(-1);
          const members = runEntry.entry.subagentRun.members;
          if (
            runEntry.entry.turnId &&
            previous?.kind === "work" &&
            previous.groupedEntries.every(
              (entry) =>
                entry.subagentRun &&
                entry.turnId === runEntry.entry.turnId &&
                !entry.subagentRun.members.some((member) =>
                  members.some((next) => next.key === member.key),
                ),
            )
          ) {
            previous.groupedEntries.push(runEntry.entry);
          } else {
            nextRows.push({
              kind: "work",
              id: runEntry.id,
              createdAt: runEntry.createdAt,
              groupedEntries: [runEntry.entry],
            });
          }
          continue;
        }
        const inlineVisual = runEntry.entry.inlineVisual;
        if (inlineVisual) {
          if (
            embeddedVisualOwners.has(inlineVisual.visualId) ||
            (input.activeTurnInProgress === true &&
              runEntry.entry.turnId != null &&
              runEntry.entry.turnId === input.activeTurnId)
          ) {
            continue;
          }
          flushPendingWorkGroup({ attachToPreviousAssistant: false });
          nextRows.push({
            kind: "inline-visual",
            id: runEntry.id,
            createdAt: runEntry.createdAt,
            visual: inlineVisual,
            ...(runEntry.entry.turnId ? { turnId: runEntry.entry.turnId } : {}),
          });
          continue;
        }
        const userInputExchange = runEntry.entry.userInputExchange;
        if (userInputExchange) {
          flushPendingWorkGroup({ attachToPreviousAssistant: false });
          nextRows.push({
            kind: "user-input",
            id: runEntry.id,
            createdAt: runEntry.createdAt,
            entry: { ...runEntry.entry, userInputExchange },
          });
        } else if (isStandaloneWorkEntry(runEntry.entry) || wakesAgent(runEntry.entry)) {
          flushPendingWorkGroup();
          nextRows.push({
            kind: "work",
            id: runEntry.id,
            createdAt: runEntry.createdAt,
            groupedEntries: [runEntry.entry],
          });
        } else if (pendingWorkGroup) {
          pendingWorkGroup.groupedEntries.push(runEntry.entry);
        } else {
          pendingWorkGroup = {
            kind: "work",
            id: runEntry.id,
            createdAt: runEntry.createdAt,
            groupedEntries: [runEntry.entry],
          };
        }
      }
      index = cursor - 1;
      continue;
    }

    if (timelineEntry.kind === "proposed-plan") {
      flushPendingWorkGroup({ attachToPreviousAssistant: false });
      nextRows.push({
        kind: "proposed-plan",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        proposedPlan: timelineEntry.proposedPlan,
      });
      continue;
    }

    if (timelineEntry.kind === "message-segment") {
      flushPendingWorkGroup({ attachToPreviousAssistant: false });
      nextRows.push({
        kind: "message-segment",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        message: timelineEntry.message,
        segmentIndex: timelineEntry.segmentIndex,
      });
      continue;
    }

    const message = timelineEntry.message;
    const leadingWorkEntries =
      message.role === "assistant" ? pendingWorkGroup?.groupedEntries : undefined;
    const leadingWorkGroupId = message.role === "assistant" ? pendingWorkGroup?.id : undefined;
    if (message.role === "assistant") {
      pendingWorkGroup = null;
    } else {
      flushPendingWorkGroup();
    }

    const assistantTurnStillInProgress =
      message.role === "assistant" &&
      input.activeTurnInProgress === true &&
      input.activeTurnId != null &&
      (message.turnId === input.activeTurnId ||
        (message.turnId == null && index > lastUserMessageEntryIndex));

    nextRows.push({
      kind: "message",
      id: timelineEntry.id,
      createdAt: timelineEntry.createdAt,
      message,
      ...(leadingWorkEntries ? { leadingWorkEntries } : {}),
      ...(leadingWorkGroupId ? { leadingWorkGroupId } : {}),
      durationStart: durationStartByMessageId.get(message.id) ?? message.createdAt,
      showAssistantCopyButton:
        message.role === "assistant" && terminalAssistantMessageIds.has(message.id),
      ...(continuedAssistantMessageIds.has(message.id)
        ? { assistantResponseContinues: true as const }
        : {}),
      ...(replyCopyTextByMessageId.has(message.id)
        ? { assistantReplyCopyText: replyCopyTextByMessageId.get(message.id)! }
        : {}),
      assistantCopyStreaming: message.streaming || assistantTurnStillInProgress,
      assistantTurnInProgress: assistantTurnStillInProgress,
      assistantTurnDiffSummary:
        message.role === "assistant"
          ? input.turnDiffSummaryByAssistantMessageId.get(message.id)
          : undefined,
      revertTurnCount:
        message.role === "user" ? input.revertTurnCountByUserMessageId.get(message.id) : undefined,
    });
  }

  flushPendingWorkGroup();

  return { rows: nextRows, terminalAssistantMessageIds };
}

type TimelineRowsFinishOptions = {
  collapseFrom: number;
  terminalAssistantMessageIds: ReadonlySet<string>;
  carriedTailTerminalAssistantMessageId?: string | null;
};

function finishTimelineRows(
  rawRows: MessagesTimelineRow[],
  input: MessagesTimelineRowsInput,
  options: TimelineRowsFinishOptions,
): MessagesTimelineRow[] {
  const { collapseFrom } = options;
  const nextRows = rawRows;

  const liveBoundary = findLiveTurnHeaderInsertion(nextRows, input.activeTurnId ?? null);
  if (liveBoundary.resumedStartedAt) {
    for (let index = collapseFrom; index < nextRows.length; index += 1) {
      const row = nextRows[index]!;
      if (
        row.kind === "message" &&
        row.message.role === "assistant" &&
        row.assistantTurnInProgress &&
        Date.parse(row.createdAt) < Date.parse(liveBoundary.resumedStartedAt)
      ) {
        row.assistantTurnInProgress = false;
        row.assistantCopyStreaming = row.message.streaming;
      }
    }
  }

  if (input.worktreeSetup) {
    nextRows.push({
      kind: "worktree-setup",
      id: "worktree-setup-row",
      steps: input.worktreeSetup.steps,
      open: input.worktreeSetupOpen,
    });
  }

  if (input.isWorking && !(input.worktreeSetup && input.worktreeSetupOpen)) {
    nextRows.push({
      kind: "working",
      id: "working-indicator-row",
      createdAt: input.activeTurnStartedAt,
    });
  }

  if (input.conversationOnly !== true) {
    const carriedTailTerminal = options.carriedTailTerminalAssistantMessageId ?? null;
    const terminalIdsForFold = carriedTailTerminal
      ? new Set([...options.terminalAssistantMessageIds, carriedTailTerminal])
      : options.terminalAssistantMessageIds;
    collapseSettledTurns(nextRows, {
      terminalAssistantMessageIds: terminalIdsForFold,
      collapseWork: input.collapseFinishedTurns !== false,
      activeTurnInProgress: input.activeTurnInProgress ?? false,
      activeTurnId: input.activeTurnId ?? null,
      activeResponseStartedAt: liveBoundary.resumedStartedAt,
      turnTimingByTurnId: input.turnTimingByTurnId,
      fromIndex: collapseFrom,
    });
  }

  if (input.conversationOnly !== true && input.turnTimingByTurnId) {
    markInterruptedTurnsWithoutHeader(
      collapseFrom === 0 ? nextRows : nextRows.slice(collapseFrom),
      input.turnTimingByTurnId,
    );
  }

  if (
    input.conversationOnly !== true &&
    input.isWorking &&
    input.activeTurnStartedAt &&
    !(input.worktreeSetup && input.worktreeSetupOpen)
  ) {
    const { index, resumedBy, resumedStartedAt } = findLiveTurnHeaderInsertion(
      nextRows,
      input.activeTurnId ?? null,
    );
    nextRows.splice(index, 0, {
      kind: "working-header",
      id: "working-header-row",
      createdAt: resumedStartedAt ?? input.activeTurnStartedAt,
      ...(resumedBy ? { resumedBy } : {}),
    });
  }

  return nextRows;
}

function applyTimelineTailChrome(
  finishedRows: MessagesTimelineRow[],
  input: MessagesTimelineRowsInput,
): MessagesTimelineRow[] {
  if (input.conversationOnly === true) {
    return finishedRows;
  }
  const rows = finishedRows.filter((row) => !isBackgroundTaskCompletionRow(row));
  const liveToolCall = findLiveToolCallTarget(rows);
  if (liveToolCall) {
    const workingIndex = rows.findLastIndex((row) => row.kind === "working");
    const workingRow = rows[workingIndex];
    if (workingRow?.kind === "working") {
      rows[workingIndex] = { ...workingRow, liveToolCall };
    }
  }
  return rows;
}

export function deriveMessagesTimelineRows(
  input: MessagesTimelineRowsInput,
): MessagesTimelineRow[] {
  const cached = timelineRowsDerivationCache.get(input.timelineEntries);
  if (cached && sameTimelineRowsInput(cached.input, input)) return cached.result;
  const built = buildTimelineRowsForRange(input, {
    entries: input.timelineEntries,
    startIndex: 0,
    lastUserMessageEntryIndex: findLastUserMessageEntryIndex(input.timelineEntries),
    embeddedVisualOwners:
      input.embeddedVisualOwners ?? collectInlineVisualEmbedOwners(input.timelineEntries),
  });
  const result = applyTimelineTailChrome(
    finishTimelineRows(built.rows, input, {
      collapseFrom: 0,
      terminalAssistantMessageIds: built.terminalAssistantMessageIds,
    }),
    input,
  );
  return rememberTimelineRowsDerivation(input, result);
}

function findLastUserMessageEntryIndex(entries: ReadonlyArray<TimelineEntry>): number {
  return entries.findLastIndex(
    (entry) => entry.kind === "message" && entry.message.role === "user",
  );
}

function findSettledPrefixLength(
  entries: ReadonlyArray<TimelineEntry>,
  activeTurnId: TurnId | null,
  lastRequestIndex: number,
): number {
  if (activeTurnId == null) return findTurnOpeningRequestIndex(entries, lastRequestIndex);
  const activeRequestIndex = entries.findLastIndex(
    (entry) =>
      entry.kind === "message" &&
      entry.message.role === "user" &&
      entry.message.turnId === activeTurnId,
  );
  return findTurnOpeningRequestIndex(
    entries,
    activeRequestIndex >= 0 ? Math.min(lastRequestIndex, activeRequestIndex) : lastRequestIndex,
  );
}

function findTurnOpeningRequestIndex(
  entries: ReadonlyArray<TimelineEntry>,
  requestIndex: number,
): number {
  let openingIndex = requestIndex;
  while (openingIndex > 0) {
    const request = entries[openingIndex];
    if (request?.kind !== "message" || request.message.role !== "user") break;
    let previousRequestIndex = openingIndex - 1;
    while (previousRequestIndex >= 0) {
      const candidate = entries[previousRequestIndex]!;
      if (candidate.kind === "message" && candidate.message.role === "user") break;
      previousRequestIndex -= 1;
    }
    if (previousRequestIndex < 0) break;
    const previousRequest = entries[previousRequestIndex]!;
    const sameTurn =
      request.message.turnId != null &&
      previousRequest.kind === "message" &&
      previousRequest.message.turnId === request.message.turnId;
    if (!sameTurn && startsNewUserTurn(request.message)) break;
    openingIndex = previousRequestIndex;
  }
  return openingIndex;
}

export function deriveMessagesTimelineRowsIncremental(
  input: MessagesTimelineRowsInput,
  cache: MessagesTimelineRowsCache | null,
  scopeKey?: string,
): MessagesTimelineRowsDerivation {
  const entries = input.timelineEntries;
  const lastUserMessageEntryIndex = findLastUserMessageEntryIndex(entries);
  const settledCount = findSettledPrefixLength(
    entries,
    input.activeTurnId ?? null,
    lastUserMessageEntryIndex,
  );
  const flags: TimelineRowsDerivationFlags = {
    isWorking: input.isWorking,
    activeTurnInProgress: input.activeTurnInProgress === true,
    activeTurnId: input.activeTurnId ?? null,
    activeTurnStartedAt: input.activeTurnStartedAt,
    worktreeSetup: input.worktreeSetup,
    worktreeSetupOpen: input.worktreeSetupOpen,
    collapseFinishedTurns: input.collapseFinishedTurns !== false,
    conversationOnly: input.conversationOnly === true,
  };
  if (settledCount <= 0) {
    return { rows: deriveMessagesTimelineRows(input), cache: null };
  }

  const embeddedVisualOwners =
    input.embeddedVisualOwners ?? collectInlineVisualEmbedOwners(entries);
  const tailBuilt = buildTimelineRowsForRange(input, {
    entries: entries.slice(settledCount),
    startIndex: settledCount,
    lastUserMessageEntryIndex,
    embeddedVisualOwners,
  });
  const tailTerminalAssistantMessageId = findTailTerminalAssistantMessageId(
    tailBuilt.rows,
    tailBuilt.terminalAssistantMessageIds,
  );
  if (
    cache &&
    cache.tailTerminalAssistantMessageId === tailTerminalAssistantMessageId &&
    cacheMatchesFlush(cache, input, settledCount, flags, scopeKey, embeddedVisualOwners)
  ) {
    const assembled = [...cache.rows, ...tailBuilt.rows];
    const finished = finishTimelineRows(assembled, input, {
      collapseFrom: cache.rows.length,
      terminalAssistantMessageIds: tailBuilt.terminalAssistantMessageIds,
      carriedTailTerminalAssistantMessageId: cache.foldedWithTerminalAssistantMessageId,
    });
    return { rows: applyTimelineTailChrome(finished, input), cache };
  }

  const prefixBuilt = buildTimelineRowsForRange(input, {
    entries: entries.slice(0, settledCount),
    startIndex: 0,
    lastUserMessageEntryIndex,
    embeddedVisualOwners,
  });
  const finished = finishTimelineRows([...prefixBuilt.rows, ...tailBuilt.rows], input, {
    collapseFrom: 0,
    terminalAssistantMessageIds: new Set([
      ...prefixBuilt.terminalAssistantMessageIds,
      ...tailBuilt.terminalAssistantMessageIds,
    ]),
  });
  const firstTailRow = tailBuilt.rows[0];
  const tailStart = firstTailRow ? finished.findIndex((row) => row === firstTailRow) : -1;
  const prefixRows = tailStart > 0 ? finished.slice(0, tailStart) : null;
  const cacheable =
    prefixRows !== null &&
    !prefixRows.some((row) => row.kind === "working" || row.kind === "working-header");
  return {
    rows: applyTimelineTailChrome(finished, input),
    cache: cacheable
      ? {
          scopeKey,
          settledCount,
          entries,
          rows: prefixRows,
          turnTimings: collectPrefixTurnTimings(entries, settledCount, input.turnTimingByTurnId),
          hasChrome: prefixRows.some(
            (row) =>
              row.kind === "message" &&
              (row.assistantTurnDiffSummary !== undefined || row.revertTurnCount !== undefined),
          ),
          foldedWithTerminalAssistantMessageId:
            tailTerminalAssistantMessageId ??
            findTailTerminalAssistantMessageId(
              prefixBuilt.rows,
              prefixBuilt.terminalAssistantMessageIds,
            ),
          tailTerminalAssistantMessageId,
          embeddedVisualOwners,
          flags,
        }
      : null,
  };
}

function cacheMatchesFlush(
  cache: MessagesTimelineRowsCache,
  input: MessagesTimelineRowsInput,
  settledCount: number,
  flags: TimelineRowsDerivationFlags,
  scopeKey: string | undefined,
  embeddedVisualOwners: ReadonlyMap<string, string>,
): boolean {
  const cachedFlags = cache.flags;
  if (
    cache.scopeKey !== scopeKey ||
    cache.settledCount !== settledCount ||
    cache.entries[settledCount]?.createdAt !== input.timelineEntries[settledCount]?.createdAt ||
    cachedFlags.isWorking !== flags.isWorking ||
    cachedFlags.activeTurnInProgress !== flags.activeTurnInProgress ||
    cachedFlags.activeTurnId !== flags.activeTurnId ||
    cachedFlags.activeTurnStartedAt !== flags.activeTurnStartedAt ||
    cachedFlags.worktreeSetup !== flags.worktreeSetup ||
    cachedFlags.worktreeSetupOpen !== flags.worktreeSetupOpen ||
    cachedFlags.collapseFinishedTurns !== flags.collapseFinishedTurns ||
    cachedFlags.conversationOnly !== flags.conversationOnly
  ) {
    return false;
  }
  return timelinePrefixStillMatches(cache, input, settledCount, embeddedVisualOwners);
}

function timelinePrefixStillMatches(
  cache: MessagesTimelineRowsCache,
  input: MessagesTimelineRowsInput,
  settledCount: number,
  embeddedVisualOwners: ReadonlyMap<string, string>,
): boolean {
  const entries = input.timelineEntries;
  for (let index = 0; index < settledCount; index += 1) {
    const entry = entries[index];
    if (!sameTimelineEntry(cache.entries[index], entry)) return false;
    if (entry?.kind === "work" && entry.entry.inlineVisual) {
      const { visualId } = entry.entry.inlineVisual;
      if (cache.embeddedVisualOwners.has(visualId) !== embeddedVisualOwners.has(visualId)) {
        return false;
      }
    }
    if (
      entry?.kind === "message" &&
      input.activeTurnId != null &&
      entry.message.turnId === input.activeTurnId
    ) {
      return false;
    }
  }
  const diffSummaries = input.turnDiffSummaryByAssistantMessageId;
  const revertCounts = input.revertTurnCountByUserMessageId;
  if (!cache.hasChrome && diffSummaries.size === 0 && revertCounts.size === 0) {
    return prefixTimingsStillMatch(cache, input);
  }
  for (const row of cache.rows) {
    if (row.kind !== "message") continue;
    const message = row.message;
    if (message.role === "assistant") {
      if (diffSummaries.get(message.id) !== row.assistantTurnDiffSummary) {
        return false;
      }
    } else if (revertCounts.get(message.id) !== row.revertTurnCount) {
      return false;
    }
  }
  return prefixTimingsStillMatch(cache, input);
}

function prefixTimingsStillMatch(
  cache: MessagesTimelineRowsCache,
  input: MessagesTimelineRowsInput,
): boolean {
  for (const [turnId, timing] of cache.turnTimings) {
    if (!sameTurnTiming(input.turnTimingByTurnId?.get(turnId), timing)) return false;
  }
  return true;
}

function collectPrefixTurnTimings(
  entries: ReadonlyArray<TimelineEntry>,
  settledCount: number,
  turnTimingByTurnId: ReadonlyMap<TurnId, TurnTiming> | undefined,
): ReadonlyMap<TurnId, TurnTiming | undefined> {
  const turnTimings = new Map<TurnId, TurnTiming | undefined>();
  for (let index = 0; index < settledCount; index += 1) {
    const entry = entries[index];
    const turnId =
      entry?.kind === "message"
        ? entry.message.turnId
        : entry?.kind === "work"
          ? entry.entry.turnId
          : undefined;
    if (turnId != null && !turnTimings.has(turnId)) {
      turnTimings.set(turnId, turnTimingByTurnId?.get(turnId));
    }
  }
  return turnTimings;
}

function sameTurnTiming(left: TurnTiming | undefined, right: TurnTiming | undefined): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.startedAt === right.startedAt &&
    left.completedAt === right.completedAt &&
    left.interrupted === right.interrupted &&
    left.stoppedByUser === right.stoppedByUser &&
    left.failed === right.failed &&
    left.failureReason === right.failureReason
  );
}

function sameTimelineEntry(
  cached: TimelineEntry | undefined,
  next: TimelineEntry | undefined,
): boolean {
  if (cached === next) return true;
  if (
    !cached ||
    !next ||
    cached.kind !== next.kind ||
    cached.id !== next.id ||
    cached.createdAt !== next.createdAt
  )
    return false;
  if (cached.kind === "message" && next.kind === "message") {
    return sameShallowRecord(cached.message, next.message);
  }
  if (cached.kind === "message-segment" && next.kind === "message-segment") {
    return (
      cached.segmentIndex === next.segmentIndex && sameShallowRecord(cached.message, next.message)
    );
  }
  if (cached.kind === "work" && next.kind === "work") {
    return sameShallowRecord(cached.entry, next.entry);
  }
  if (cached.kind === "proposed-plan" && next.kind === "proposed-plan") {
    return sameShallowRecord(cached.proposedPlan, next.proposedPlan);
  }
  return false;
}

function sameShallowRecord(left: object, right: object): boolean {
  if (left === right) return true;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  if (leftKeys.length !== Object.keys(rightRecord).length) return false;
  for (const key of leftKeys) {
    if (!Object.hasOwn(rightRecord, key) || leftRecord[key] !== rightRecord[key]) return false;
  }
  return true;
}

function markInterruptedTurnsWithoutHeader(
  rows: MessagesTimelineRow[],
  turnTimingByTurnId: ReadonlyMap<TurnId, TurnTiming>,
): void {
  const headedTurnIds = new Set<TurnId>();
  const lastRowIndexByTurnId = new Map<TurnId, number>();
  const requestRowIndexByTurnId = new Map<TurnId, number>();
  rows.forEach((row, index) => {
    if (row.kind === "message" && row.message.role === "assistant" && row.message.turnId) {
      if (row.turnHeader) headedTurnIds.add(row.message.turnId);
      lastRowIndexByTurnId.set(row.message.turnId, index);
    } else if (row.kind === "work") {
      for (const entry of row.groupedEntries) {
        if (entry.turnId) lastRowIndexByTurnId.set(entry.turnId, index);
      }
    } else if (row.kind === "inline-visual" && row.turnId) {
      lastRowIndexByTurnId.set(row.turnId, index);
    } else if (
      row.kind === "message" &&
      row.message.role === "user" &&
      row.message.turnId &&
      row.message.startsNewTurn !== false &&
      !requestRowIndexByTurnId.has(row.message.turnId)
    ) {
      requestRowIndexByTurnId.set(row.message.turnId, index);
    }
  });
  for (const [turnId, index] of lastRowIndexByTurnId) {
    const timing = turnTimingByTurnId.get(turnId);
    if (!timing || (!timing.interrupted && !timing.failed) || headedTurnIds.has(turnId)) continue;
    const row = rows[index]!;
    if (row.kind !== "work" && row.kind !== "message" && row.kind !== "inline-visual") continue;
    if (
      row.kind === "work" &&
      row.groupedEntries.some((entry) => entry.turnId === turnId && entry.turnFailure?.loginExpired)
    ) {
      continue;
    }
    row.turnEndMarker = {
      elapsed:
        timing.startedAt && timing.completedAt
          ? (formatElapsed(timing.startedAt, timing.completedAt) ?? null)
          : null,
      outcome: timing.stoppedByUser && !timing.failed ? "stopped" : "interrupted",
      reason: timing.failureReason ?? null,
    };
  }
  for (const [turnId, index] of requestRowIndexByTurnId) {
    if (lastRowIndexByTurnId.has(turnId) || headedTurnIds.has(turnId)) continue;
    const timing = turnTimingByTurnId.get(turnId);
    if (!timing?.completedAt || (!timing.interrupted && !timing.failed)) continue;
    const row = rows[index]!;
    if (row.kind !== "message") continue;
    row.turnHeader = {
      elapsed: timing.startedAt
        ? (formatElapsed(timing.startedAt, timing.completedAt) ?? null)
        : null,
      endedAt: timing.completedAt,
      outcome: timing.stoppedByUser && !timing.failed ? "stopped" : "interrupted",
      reason: timing.failureReason ?? null,
      resumedBy: null,
    };
  }
}

function earliestTimestamp(a: string, b: string): string {
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (Number.isNaN(aMs)) return b;
  if (Number.isNaN(bMs)) return a;
  return bMs < aMs ? b : a;
}

function findLiveTurnHeaderInsertion(
  rows: ReadonlyArray<MessagesTimelineRow>,
  activeTurnId: TurnId | null,
): { index: number; resumedBy: TurnResumedBy[] | null; resumedStartedAt: string | null } {
  const lastCompletionIndex = rows.findLastIndex(isBackgroundTaskCompletionRow);
  const completionRow = rows[lastCompletionIndex];
  const completionBoundary = () => ({
    index: lastCompletionIndex + 1,
    resumedBy: collectResumedBy(rows, lastCompletionIndex),
    resumedStartedAt:
      completionRow?.kind === "work"
        ? collectWakeEntries(rows, lastCompletionIndex).reduce(
            (start, entry) => earliestTimestamp(start, entry.createdAt),
            completionRow.createdAt,
          )
        : null,
  });
  if (activeTurnId !== null) {
    const requestIndex = rows.findLastIndex(
      (row) =>
        row.kind === "message" &&
        row.message.role === "user" &&
        row.message.turnId === activeTurnId,
    );
    if (requestIndex >= 0) {
      const precedingAssistant = rows
        .slice(requestIndex + 1, lastCompletionIndex)
        .findLast(
          (row) =>
            row.kind === "message" &&
            row.message.role === "assistant" &&
            row.message.turnId === activeTurnId,
        );
      if (
        lastCompletionIndex > requestIndex &&
        precedingAssistant?.kind === "message" &&
        !precedingAssistant.message.streaming &&
        precedingAssistant.message.completedAt
      ) {
        return completionBoundary();
      }
      return { index: requestIndex + 1, resumedBy: null, resumedStartedAt: null };
    }
  }
  const lastRequestIndex = rows.findLastIndex(
    (row) => row.kind === "message" && row.message.role === "user",
  );
  if (lastCompletionIndex > lastRequestIndex) {
    return completionBoundary();
  }
  return { index: lastRequestIndex + 1, resumedBy: null, resumedStartedAt: null };
}

function isBackgroundTaskCompletionRow(row: MessagesTimelineRow): boolean {
  return row.kind === "work" && row.groupedEntries.some(wakesAgent);
}

function wakesAgent(entry: WorkLogEntry): boolean {
  return Boolean(
    entry.backgroundTaskCompletion ||
    (entry.monitorNotification && !entry.monitorNotification.midTurn),
  );
}

function findTailTerminalAssistantMessageId(
  rows: ReadonlyArray<MessagesTimelineRow>,
  terminalAssistantMessageIds: ReadonlySet<string>,
): string | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    if (isBackgroundTaskCompletionRow(row)) return null;
    if (row.kind !== "message") {
      continue;
    }
    return row.message.role === "assistant" && terminalAssistantMessageIds.has(row.message.id)
      ? row.message.id
      : null;
  }
  return null;
}

const collectWorkItems = (entries: ReadonlyArray<WorkLogEntry>, into: CollapsedTurnItem[]) => {
  for (const entry of entries) {
    into.push({ kind: "work", id: entry.id, entry });
  }
};

function collapseSettledTurns(
  rows: MessagesTimelineRow[],
  options: {
    terminalAssistantMessageIds: ReadonlySet<string>;
    collapseWork: boolean;
    activeTurnInProgress: boolean;
    activeTurnId: TurnId | null;
    activeResponseStartedAt: string | null;
    turnTimingByTurnId: ReadonlyMap<TurnId, TurnTiming> | undefined;
    fromIndex?: number;
  },
): void {
  const { terminalAssistantMessageIds, activeTurnInProgress, activeTurnId, turnTimingByTurnId } =
    options;
  const fromIndex = options.fromIndex ?? 0;
  const lastTerminalAssistantMessageId = activeTurnInProgress
    ? findTailTerminalAssistantMessageId(rows, terminalAssistantMessageIds)
    : null;
  // Resolving a response boundary per terminal turn made this pass quadratic on long threads, so it is resolved once.
  const boundaryAtOrAfter = Array.from({ length: rows.length }, (): string | null => null);
  let nextBoundaryAt: string | null = null;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const candidate = rows[index]!;
    if (
      (candidate.kind === "work" && isBackgroundTaskCompletionRow(candidate)) ||
      (candidate.kind === "message" && candidate.message.role === "user")
    ) {
      nextBoundaryAt = candidate.createdAt;
    }
    boundaryAtOrAfter[index] = nextBoundaryAt;
  }
  // Folded rows leave the list once, after every fold: splicing inside the loop shifted the indices the pass walks.
  const foldedRowIndices = new Set<number>();

  for (let pass = rows.length - 1; pass >= fromIndex; pass -= 1) {
    if (foldedRowIndices.has(pass)) continue;
    const row = rows[pass]!;
    if (row.kind !== "message" || row.message.role !== "assistant") continue;
    const message = row.message;
    if (message.asyncUserInput) continue;
    if (!terminalAssistantMessageIds.has(message.id)) continue;
    if (message.streaming) continue;
    const turnId = message.turnId ?? null;
    const turnIsActive =
      activeTurnInProgress &&
      (!options.activeResponseStartedAt ||
        Date.parse(message.createdAt) >= Date.parse(options.activeResponseStartedAt)) &&
      (activeTurnId != null
        ? (turnId != null && turnId === activeTurnId) ||
          message.id === lastTerminalAssistantMessageId
        : message.id === lastTerminalAssistantMessageId);
    if (turnIsActive) continue;

    const foldIndices: number[] = [];
    const recapIndices: number[] = [];
    const connectorProposalIds: string[] = [];
    const swarmIds: string[] = [];
    let firstKeptVisual: Extract<MessagesTimelineRow, { kind: "inline-visual" }> | null = null;
    let wokenAt: string | null = null;
    let resumedBy: TurnResumedBy[] | null = null;
    let wakeEntries: WorkLogEntry[] = [];
    for (let scan = pass - 1; scan >= 0; scan -= 1) {
      const prev = rows[scan]!;
      if (isBackgroundTaskCompletionRow(prev)) {
        wokenAt = prev.kind === "work" ? prev.createdAt : null;
        resumedBy = collectResumedBy(rows, scan);
        wakeEntries = collectWakeEntries(rows, scan);
        break;
      }
      if (prev.kind === "work") {
        const connectorProposalId = prev.groupedEntries[0]?.connectorProposalId;
        if (connectorProposalId) {
          recapIndices.push(scan);
          connectorProposalIds.push(connectorProposalId);
          continue;
        }
        const swarmId = prev.groupedEntries[0]?.swarmId;
        if (swarmId) {
          recapIndices.push(scan);
          swarmIds.push(swarmId);
          continue;
        }
        if (
          !isSubagentRunWorkRow(prev.groupedEntries) &&
          prev.groupedEntries.some(isStandaloneWorkEntry)
        )
          continue;
        foldIndices.push(scan);
        continue;
      }
      if (prev.kind === "message" && prev.message.role === "assistant") {
        if (prev.message.asyncUserInput) break;
        foldIndices.push(scan);
        continue;
      }
      if (prev.kind === "message-segment" && !prev.message.streaming) {
        foldIndices.push(scan);
        continue;
      }
      if (
        prev.kind === "proposed-plan" ||
        prev.kind === "user-input" ||
        prev.kind === "inline-visual"
      ) {
        if (prev.kind === "inline-visual") firstKeptVisual = prev;
        continue;
      }
      break;
    }
    foldIndices.reverse();

    const collapsedItems: CollapsedTurnItem[] = [];
    let collapsedStart = row.durationStart;
    const foldedTurnIds = new Set<TurnId>(turnId ? [turnId] : []);
    const foldedSegmentMessageIds = new Set<string>();
    for (const index of foldIndices) {
      const folded = rows[index]!;
      if (
        (folded.kind === "message" || folded.kind === "message-segment") &&
        folded.message.turnId
      ) {
        foldedTurnIds.add(folded.message.turnId);
      }
      if (folded.kind === "work") {
        collapsedStart = earliestTimestamp(collapsedStart, folded.createdAt);
        if (isSubagentRunWorkRow(folded.groupedEntries)) {
          const merged = mergeSubagentRunEntries(folded.groupedEntries);
          collapsedItems.push({ kind: "work", id: merged.id, entry: merged });
        } else {
          collectWorkItems(folded.groupedEntries, collapsedItems);
        }
      } else if (folded.kind === "message-segment") {
        collapsedStart = earliestTimestamp(collapsedStart, folded.createdAt);
        if (!foldedSegmentMessageIds.has(folded.message.id)) {
          foldedSegmentMessageIds.add(folded.message.id);
          collapsedItems.push({
            kind: "narration",
            id: folded.message.id,
            message: folded.message,
          });
        }
      } else if (folded.kind === "message" && folded.message.role === "assistant") {
        collapsedStart = earliestTimestamp(collapsedStart, folded.durationStart);
        if (folded.assistantTurnDiffSummary) {
          row.assistantTurnDiffSummary = mergeTurnDiffSummaries(
            folded.assistantTurnDiffSummary,
            row.assistantTurnDiffSummary ?? folded.assistantTurnDiffSummary,
          );
        }
        if (folded.leadingWorkEntries) collectWorkItems(folded.leadingWorkEntries, collapsedItems);
        if (folded.collapsedTurnItems) collapsedItems.push(...folded.collapsedTurnItems);
        collapsedItems.push({ kind: "narration", id: folded.message.id, message: folded.message });
        if (folded.inlineWorkEntries) collectWorkItems(folded.inlineWorkEntries, collapsedItems);
      }
    }
    if (row.leadingWorkEntries) collectWorkItems(row.leadingWorkEntries, collapsedItems);
    if (row.inlineWorkEntries) collectWorkItems(row.inlineWorkEntries, collapsedItems);

    const nextResponseBoundaryAt = boundaryAtOrAfter[pass + 1] ?? null;
    const timingForThisResponse = (id: TurnId) => {
      const timing = turnTimingByTurnId?.get(id);
      if (
        nextResponseBoundaryAt &&
        ((timing?.startedAt &&
          Date.parse(timing.startedAt) >= Date.parse(nextResponseBoundaryAt)) ||
          (timing?.completedAt &&
            Date.parse(timing.completedAt) >= Date.parse(nextResponseBoundaryAt)))
      )
        return undefined;
      return timing;
    };
    const turnTiming = turnId ? timingForThisResponse(turnId) : undefined;
    let turnStart: string | null = null;
    for (const foldedTurnId of foldedTurnIds) {
      const startedAt = timingForThisResponse(foldedTurnId)?.startedAt ?? null;
      if (startedAt !== null) {
        turnStart = turnStart === null ? startedAt : earliestTimestamp(turnStart, startedAt);
      }
    }
    if (wokenAt !== null) {
      turnStart = wakeEntries.reduce(
        (start, entry) => earliestTimestamp(start, entry.createdAt),
        wokenAt,
      );
    }
    const responseTiming =
      wokenAt !== null &&
      (!turnTiming?.completedAt || Date.parse(turnTiming.completedAt) < Date.parse(wokenAt))
        ? undefined
        : turnTiming;
    const responseEnd = responseTiming?.completedAt ?? message.completedAt;
    const elapsed = formatElapsed(turnStart ?? collapsedStart, responseEnd);
    const header: TurnHeader = {
      elapsed: elapsed ?? null,
      endedAt: responseEnd ?? message.createdAt,
      outcome: responseTiming?.failed
        ? "interrupted"
        : responseTiming?.stoppedByUser
          ? "stopped"
          : responseTiming?.interrupted
            ? "interrupted"
            : "completed",
      reason: responseTiming?.failureReason ?? null,
      resumedBy,
    };

    if (
      header.outcome === "completed" &&
      !turnTiming?.failed &&
      !turnTiming?.stoppedByUser &&
      !turnTiming?.interrupted &&
      wokenAt !== null &&
      responseEnd &&
      Date.parse(responseEnd) >= Date.parse(wokenAt)
    ) {
      const consumedWakeEntries = wakeEntries.filter((entry) => {
        const completion = entry.backgroundTaskCompletion;
        return completion !== undefined && (completion.outcome ?? "finished") === "finished";
      });
      if (options.collapseWork) {
        collapsedItems.unshift(
          ...consumedWakeEntries.map((entry) => ({ kind: "work" as const, id: entry.id, entry })),
        );
      }
    }

    if (connectorProposalIds.length > 0) {
      row.connectorProposalIds = [...new Set(connectorProposalIds.toReversed())];
    }
    if (swarmIds.length > 0) row.swarmIds = [...new Set(swarmIds.toReversed())];

    if (!options.collapseWork) {
      const firstAssistant = foldIndices
        .map((index) => rows[index]!)
        .find(
          (candidate) => candidate.kind === "message" && candidate.message.role === "assistant",
        );
      if (firstAssistant?.kind === "message") firstAssistant.turnHeader = header;
      else row.turnHeader = header;
    } else {
      row.turnHeader = header;
      if (firstKeptVisual) {
        row.turnHeaderRowId = firstKeptVisual.id;
        firstKeptVisual.turnHeaderSource = row;
      }
      if (collapsedItems.length > 0) {
        row.collapsedTurnItems = collapsedItems;
        delete row.leadingWorkEntries;
        delete row.leadingWorkGroupId;
        delete row.inlineWorkEntries;
        delete row.inlineWorkGroupId;
        recapIndices.push(...foldIndices);
      }
    }

    for (const index of recapIndices) foldedRowIndices.add(index);
  }

  if (foldedRowIndices.size > 0) {
    let writeIndex = 0;
    for (let readIndex = 0; readIndex < rows.length; readIndex += 1) {
      if (foldedRowIndices.has(readIndex)) continue;
      rows[writeIndex] = rows[readIndex]!;
      writeIndex += 1;
    }
    rows.length = writeIndex;
  }
}

function collectWakeEntries(
  rows: ReadonlyArray<MessagesTimelineRow>,
  index: number,
): WorkLogEntry[] {
  const entries: WorkLogEntry[] = [];
  for (let scan = index; scan >= 0; scan -= 1) {
    const row = rows[scan]!;
    if (!isBackgroundTaskCompletionRow(row) || row.kind !== "work") break;
    entries.unshift(...row.groupedEntries.filter(wakesAgent));
  }
  return entries;
}

function collectResumedBy(
  rows: ReadonlyArray<MessagesTimelineRow>,
  index: number,
): TurnResumedBy[] | null {
  const resumedBy = collectWakeEntries(rows, index).map((entry): TurnResumedBy => {
    const completion = entry.backgroundTaskCompletion;
    const monitor = entry.monitorNotification;
    return {
      description: completion?.description ?? monitor?.name ?? null,
      outcome:
        completion?.outcome ??
        (monitor?.outcome === "completed" ? "finished" : monitor?.outcome) ??
        "finished",
    };
  });
  return resumedBy.length > 0 ? resumedBy : null;
}
