import { t } from "~/i18n";
import { type WorkLogEntry } from "../../session-logic";
import { isCodexRuntimeWarningType, isFileChangeWorkLogEntry } from "../../workLog";
import { isCodexActivityStatusWorkEntry } from "./agentActivity.logic";
import { mergeSubagentRunEntries } from "./SubagentRunCard.logic";
import {
  isSummarizableToolCallEntry,
  MIN_COLLAPSIBLE_TOOL_GROUP_SIZE,
  summarizeToolCallGroup,
  workEntryRowCount,
} from "./toolCallGroup.logic";
import {
  type CappedWorkEntryRenderPlan,
  type CollapsedTurnChunk,
  type CollapsedTurnItem,
  type CollapsedTurnLine,
  type LiveToolCallDisplay,
  type LiveToolCallTarget,
  type MessagesTimelineRow,
  type TurnHeader,
  type WorkEntryChunk,
  type WorkEntryRenderPlanChunk,
  type WorkLine,
} from "./timelineRowTypes.logic";

export const MAX_VISIBLE_WORK_LOG_ENTRIES = 6;

const MAX_VISIBLE_INLINE_TOOL_ENTRIES = 4;

export const MIN_HIDDEN_ROWS_TO_COLLAPSE = 3;

export function collapsibleHiddenRowCount(total: number, maxVisible: number): number {
  const hidden = Math.max(0, total - Math.max(0, maxVisible));
  return hidden >= MIN_HIDDEN_ROWS_TO_COLLAPSE ? hidden : 0;
}

export function chunkCollapsedTurnItems(
  items: ReadonlyArray<CollapsedTurnItem>,
): CollapsedTurnChunk[] {
  const chunks: CollapsedTurnChunk[] = [];
  let pendingRun: Extract<CollapsedTurnItem, { kind: "work" }>[] = [];

  const flushPendingRun = () => {
    if (pendingRun.length === 0) return;
    const pendingRowCount = pendingRun.reduce(
      (total, item) => total + (item.entry.codexReasoning ? 0 : workEntryRowCount(item.entry)),
      0,
    );
    if (pendingRowCount >= MIN_COLLAPSIBLE_TOOL_GROUP_SIZE) {
      chunks.push({
        kind: "tool-group",
        id: pendingRun[0]!.id,
        entries: pendingRun.map((item) => item.entry),
      });
    } else {
      for (const item of pendingRun) {
        chunks.push({ kind: "item", item });
      }
    }
    pendingRun = [];
  };

  for (const item of items) {
    if (
      item.kind === "work" &&
      (item.entry.codexReasoning || isSummarizableToolCallEntry(item.entry))
    ) {
      pendingRun.push(item);
      continue;
    }
    flushPendingRun();
    chunks.push({ kind: "item", item });
  }
  flushPendingRun();
  return chunks;
}

export function collapsedTurnLines(
  items: ReadonlyArray<CollapsedTurnItem>,
  translate: typeof t = t,
): CollapsedTurnLine[] {
  return chunkCollapsedTurnItems(items).flatMap((chunk): CollapsedTurnLine[] => {
    if (chunk.kind === "item") return [chunk];
    const summary = summarizeToolCallGroup(chunk.entries, translate);
    return summary
      ? [{ kind: "group", id: chunk.id, entries: chunk.entries, summary }]
      : chunk.entries.map((entry) => ({
          kind: "item",
          item: { kind: "work", id: entry.id, entry },
        }));
  });
}

export function chunkWorkEntries(entries: ReadonlyArray<WorkLogEntry>): WorkEntryChunk[] {
  return chunkCollapsedTurnItems(
    entries.map((entry) => ({ kind: "work" as const, id: entry.id, entry })),
  ).map((chunk) => {
    if (chunk.kind === "tool-group") return chunk;
    if (chunk.item.kind !== "work") {
      throw new Error("Work-entry chunking produced an unexpected narration item.");
    }
    return { kind: "item", id: chunk.item.id, entry: chunk.item.entry };
  });
}

export function planWorkEntryRenderChunks(
  entries: ReadonlyArray<WorkLogEntry>,
): WorkEntryRenderPlanChunk[] {
  return chunkWorkEntries(entries).map((chunk) =>
    chunk.kind === "item"
      ? { id: chunk.id, entries: [chunk.entry], summary: null }
      : { id: chunk.id, entries: chunk.entries, summary: summarizeToolCallGroup(chunk.entries) },
  );
}

export function isFoldedWorkEntryChunk(chunk: WorkEntryRenderPlanChunk): boolean {
  return chunk.summary !== null;
}

export function capOpenWorkEntryRenderChunks(
  chunks: ReadonlyArray<WorkEntryRenderPlanChunk>,
  options: {
    expanded: boolean;
    maxVisibleEntries: number;
    keep: "first" | "last";
    shouldCapEntry?: (entry: WorkLogEntry) => boolean;
  },
): CappedWorkEntryRenderPlan {
  const shouldCapEntry = options.shouldCapEntry ?? (() => true);
  const openEntries = chunks.flatMap((chunk) =>
    isFoldedWorkEntryChunk(chunk) ? [] : chunk.entries.filter(shouldCapEntry),
  );
  const maxVisibleEntries = Math.max(0, options.maxVisibleEntries);
  const hiddenEntryCount = collapsibleHiddenRowCount(openEntries.length, maxVisibleEntries);
  const hasOverflow = hiddenEntryCount > 0;

  if (!hasOverflow || options.expanded) {
    return { chunks: [...chunks], hasOverflow, hiddenEntryCount: 0 };
  }

  const visibleEntries =
    maxVisibleEntries === 0
      ? []
      : options.keep === "last"
        ? openEntries.slice(-maxVisibleEntries)
        : openEntries.slice(0, maxVisibleEntries);
  const visibleEntrySet = new Set(visibleEntries);

  return {
    chunks: chunks.map((chunk) => {
      if (isFoldedWorkEntryChunk(chunk)) return chunk;
      return {
        ...chunk,
        entries: chunk.entries.filter(
          (entry) => !shouldCapEntry(entry) || visibleEntrySet.has(entry),
        ),
      };
    }),
    hasOverflow,
    hiddenEntryCount,
  };
}

export function qooqiThreadCreationsOf(
  entries: ReadonlyArray<WorkLogEntry>,
): NonNullable<WorkLogEntry["qooqiThreadCreation"]>[] {
  return [
    ...new Map(
      entries.flatMap((entry) =>
        entry.qooqiThreadCreation
          ? [[entry.qooqiThreadCreation.operationId, entry.qooqiThreadCreation] as const]
          : [],
      ),
    ).values(),
  ];
}

export function standaloneWorkGroupListEntries(
  entries: ReadonlyArray<WorkLogEntry>,
): WorkLogEntry[] {
  return entries.filter(
    (entry) =>
      !entry.qooqiThreadCreation &&
      !entry.canvasTurn &&
      !entry.providerHandoff &&
      !entry.turnFailure,
  );
}

function isGenericFileChangeEntry(entry: WorkLogEntry): boolean {
  return isFileChangeWorkLogEntry(entry) && (entry.changedFiles?.length ?? 0) === 0;
}

function inlineDisplayEntries(entries: ReadonlyArray<WorkLogEntry>): WorkLogEntry[] {
  return entries.filter((entry) => !entry.qooqiThreadCreation && !entry.canvasTurn);
}

export function hasGenericFileChangeEntry(entries: ReadonlyArray<WorkLogEntry>): boolean {
  return inlineDisplayEntries(entries).some(
    (entry) => entry.tone === "tool" && isGenericFileChangeEntry(entry),
  );
}

export function inlineWorkGroupListEntries(entries: ReadonlyArray<WorkLogEntry>): WorkLogEntry[] {
  const displayEntries = inlineDisplayEntries(entries);
  return hasGenericFileChangeEntry(entries)
    ? displayEntries.filter((entry) => !isGenericFileChangeEntry(entry))
    : displayEntries;
}

const entryLine = (entry: WorkLogEntry): WorkLine => ({ kind: "entry", entry });

const isTool = (entry: WorkLogEntry) => entry.tone === "tool";

function renderPlanLines(
  plan: CappedWorkEntryRenderPlan,
  showsEntry: (entry: WorkLogEntry) => boolean = () => true,
): WorkLine[] {
  const lines = plan.chunks.flatMap((chunk): WorkLine[] =>
    chunk.summary
      ? [{ kind: "group", id: chunk.id, entries: chunk.entries, summary: chunk.summary }]
      : chunk.entries.filter(showsEntry).map(entryLine),
  );
  return plan.hasOverflow
    ? [...lines, { kind: "overflow", hiddenCount: plan.hiddenEntryCount }]
    : lines;
}

export function standaloneWorkLines(
  entries: ReadonlyArray<WorkLogEntry>,
  expanded: boolean,
): WorkLine[] {
  if (entries.length === 0) return [];
  if (entries.every((entry) => entry.subagentRun)) {
    return [entryLine(mergeSubagentRunEntries(entries))];
  }
  const plan = capOpenWorkEntryRenderChunks(planWorkEntryRenderChunks(entries), {
    expanded,
    maxVisibleEntries: MAX_VISIBLE_WORK_LOG_ENTRIES,
    keep: "last",
    shouldCapEntry: (entry) =>
      !entry.computerControlDenied && !entry.computerSetupRequired && !entry.subagentRun,
  });
  if (plan.chunks.some(isFoldedWorkEntryChunk)) return renderPlanLines(plan);
  const hiddenCount = collapsibleHiddenRowCount(entries.length, MAX_VISIBLE_WORK_LOG_ENTRIES);
  if (hiddenCount === 0) return entries.map(entryLine);
  return [
    ...(expanded ? entries : entries.slice(-MAX_VISIBLE_WORK_LOG_ENTRIES)).map(entryLine),
    { kind: "overflow", hiddenCount: expanded ? 0 : hiddenCount },
  ];
}

export function inlineWorkLines(
  entries: ReadonlyArray<WorkLogEntry>,
  options: { expanded: boolean; keep: "first" | "last" },
): WorkLine[] {
  const listEntries = inlineWorkGroupListEntries(entries);
  const listed = new Set(listEntries);
  const displayEntries = inlineDisplayEntries(entries);
  const toolEntries = displayEntries.filter(isTool);
  const statusLines = displayEntries.filter((entry) => !isTool(entry)).map(entryLine);
  const plan = capOpenWorkEntryRenderChunks(planWorkEntryRenderChunks(listEntries), {
    ...options,
    maxVisibleEntries: MAX_VISIBLE_INLINE_TOOL_ENTRIES,
    shouldCapEntry: isTool,
  });
  if (plan.chunks.some(isFoldedWorkEntryChunk)) {
    return listEntries.some(isTool)
      ? [...renderPlanLines(plan, isTool), ...statusLines]
      : statusLines;
  }
  const hiddenCount = collapsibleHiddenRowCount(
    toolEntries.length,
    MAX_VISIBLE_INLINE_TOOL_ENTRIES,
  );
  const capped = hiddenCount > 0 && !options.expanded;
  const visibleToolLines = (
    !capped
      ? toolEntries
      : options.keep === "last"
        ? toolEntries.slice(-MAX_VISIBLE_INLINE_TOOL_ENTRIES)
        : toolEntries.slice(0, MAX_VISIBLE_INLINE_TOOL_ENTRIES)
  )
    .filter((entry) => listed.has(entry))
    .map(entryLine);
  return visibleToolLines.length > 0 && hiddenCount > 0
    ? [
        ...visibleToolLines,
        { kind: "overflow", hiddenCount: capped ? hiddenCount : 0 },
        ...statusLines,
      ]
    : [...visibleToolLines, ...statusLines];
}

export function foldedTurnItems(
  items: ReadonlyArray<CollapsedTurnItem> | undefined,
  liveSubagentRunEntryIds: ReadonlySet<string> | undefined,
): CollapsedTurnItem[] {
  return (items ?? []).filter(
    (item) =>
      item.kind !== "work" ||
      !(
        item.entry.qooqiThreadCreation ||
        item.entry.canvasTurn ||
        item.entry.computerSetupRequired ||
        item.entry.computerControlDenied ||
        isPinnedSubagentRunEntry(item.entry, liveSubagentRunEntryIds)
      ),
  );
}

export function turnHeaderShowsWithoutWork(header: TurnHeader | undefined): boolean {
  return (
    header !== undefined && (header.outcome !== "completed" || (header.resumedBy?.length ?? 0) > 0)
  );
}

export function pickLiveToolCallDisplay(
  entries: ReadonlyArray<WorkLogEntry>,
): LiveToolCallDisplay | null {
  const running = entries.findLast((entry) => entry.toolStatus === "running");
  if (running) return { entry: running, tone: "running" };
  const newest = entries.at(-1);
  if (!newest) return null;
  if (newest.toolStatus === "failed") return { entry: newest, tone: "failed" };
  if (isCodexActivityStatusWorkEntry(newest)) return { entry: newest, tone: "status" };
  return null;
}

function trailingToolRunTarget(
  groupId: string,
  entries: ReadonlyArray<WorkLogEntry>,
): LiveToolCallTarget | null {
  const latest = entries.at(-1);
  if (latest?.grantedCommandApproval) {
    const requestIndex = latest.activityKind === "approval.resolved" ? -2 : -1;
    const request = entries.at(requestIndex);
    const command = entries.at(requestIndex - 1);
    const requestedCommand = request?.rawCommand ?? request?.command;
    return request?.activityKind === "approval.requested" &&
      request.grantedCommandApproval &&
      command?.itemType === "command_execution" &&
      command.toolStatus === "running" &&
      requestedCommand &&
      (command.rawCommand ?? command.command) === requestedCommand
      ? {
          groupId,
          chunkId: command.id,
          entryOnly: true,
          display: { entry: command, tone: "running" },
        }
      : null;
  }

  let start = entries.length;
  while (start > 0) {
    const entry = entries[start - 1]!;
    if (!entry.codexReasoning && !isSummarizableToolCallEntry(entry)) break;
    start -= 1;
  }
  if (start === entries.length) return null;
  const display = pickLiveToolCallDisplay(entries.slice(start));
  return display ? { groupId, chunkId: display.entry.id, entryOnly: true, display } : null;
}

export function findLiveToolCallTarget(
  rows: ReadonlyArray<MessagesTimelineRow>,
): LiveToolCallTarget | null {
  let hasWorkingRow = false;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    if (row.kind === "working") {
      hasWorkingRow = true;
      continue;
    }
    if (row.kind === "worktree-setup") continue;
    if (!hasWorkingRow) return null;
    if (row.kind === "work") {
      const entries = standaloneWorkGroupListEntries(row.groupedEntries);
      if (entries.every((entry) => entry.subagentRun)) return null;
      return trailingToolRunTarget(row.id, entries);
    }
    if (row.kind === "message" && row.message.role === "assistant" && row.inlineWorkGroupId) {
      return trailingToolRunTarget(
        row.inlineWorkGroupId,
        inlineWorkGroupListEntries(row.inlineWorkEntries ?? []),
      );
    }
    return null;
  }
  return null;
}

export function withoutLiveToolCallRun(
  entries: WorkLogEntry[],
  chunkId: string | null,
  entryOnly = false,
): WorkLogEntry[] {
  if (chunkId === null) return entries;
  const runStart = entries.findIndex((entry) => entry.id === chunkId);
  if (runStart < 0) return entries;
  return entryOnly ? entries.toSpliced(runStart, 1) : entries.slice(0, runStart);
}

export function resolveLiveTailClaim(
  rows: ReadonlyArray<MessagesTimelineRow>,
  indicatorReadsThinking: boolean,
): LiveToolCallTarget | null {
  if (!indicatorReadsThinking) return null;
  const lastRow = rows.at(-1);
  return lastRow?.kind === "working" ? (lastRow.liveToolCall ?? null) : null;
}

export function isWorkRowYieldedToLiveToolCall(
  row: MessagesTimelineRow,
  liveToolCall: Pick<LiveToolCallTarget, "groupId" | "chunkId" | "entryOnly"> | null,
): boolean {
  return (
    row.kind === "work" &&
    liveToolCall !== null &&
    row.id === liveToolCall.groupId &&
    row.groupedEntries.every(
      (entry) => !entry.providerHandoff && !entry.turnFailure && !entry.qooqiThreadCreation,
    ) &&
    withoutLiveToolCallRun(
      standaloneWorkGroupListEntries(row.groupedEntries),
      liveToolCall.chunkId,
      liveToolCall.entryOnly,
    ).length === 0
  );
}

export function isPinnedSubagentRunEntry(
  entry: WorkLogEntry,
  liveEntryIds: ReadonlySet<string> | undefined,
): boolean {
  const run = entry.subagentRun;
  if (!run || !liveEntryIds || liveEntryIds.size === 0) return false;
  return liveEntryIds.has(entry.id) || (run.entryIds ?? []).some((id) => liveEntryIds.has(id));
}

export function isStandaloneWorkEntry(
  entry: Pick<
    WorkLogEntry,
    | "connectorProposalId"
    | "swarmId"
    | "secretRequest"
    | "qooqiWorkerNotice"
    | "matesNotice"
    | "providerHandoff"
    | "turnFailure"
    | "subagentRun"
    | "activityKind"
    | "nativeEventType"
    | "turnId"
  >,
): boolean {
  return Boolean(
    entry.connectorProposalId ||
    entry.swarmId ||
    entry.secretRequest ||
    entry.qooqiWorkerNotice ||
    entry.matesNotice ||
    entry.providerHandoff ||
    entry.turnFailure ||
    entry.subagentRun ||
    (entry.activityKind === "runtime.warning" &&
      entry.turnId == null &&
      isCodexRuntimeWarningType(entry.nativeEventType)),
  );
}
