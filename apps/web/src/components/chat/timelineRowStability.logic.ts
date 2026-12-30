import { type WorkLogEntry } from "../../session-logic";
import {
  type CollapsedTurnItem,
  type MessagesTimelineRow,
  type StableMessagesTimelineRowsState,
  type TurnEndMarker,
  type TurnHeader,
  type TurnResumedBy,
} from "./timelineRowTypes.logic";

export function computeStableMessagesTimelineRows(
  rows: MessagesTimelineRow[],
  previous: StableMessagesTimelineRowsState,
): StableMessagesTimelineRowsState {
  const next = new Map<string, MessagesTimelineRow>();
  let anyChanged = rows.length !== previous.byId.size;

  const result = rows.map((row, index) => {
    const prevRow = previous.byId.get(row.id);
    const nextRow = prevRow && isRowUnchanged(prevRow, row) ? prevRow : row;
    next.set(row.id, nextRow);
    if (!anyChanged && previous.result[index] !== nextRow) {
      anyChanged = true;
    }
    return nextRow;
  });

  return anyChanged ? { byId: next, result } : previous;
}

function stringArraysEqual(
  left: ReadonlyArray<string> | undefined,
  right: ReadonlyArray<string> | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

function workLogSubagentActionsEqual(
  a: WorkLogEntry["subagentAction"],
  b: WorkLogEntry["subagentAction"],
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.tool === b.tool &&
    a.status === b.status &&
    a.summaryText === b.summaryText &&
    a.model === b.model &&
    a.prompt === b.prompt
  );
}

function workLogSubagentsEqual(
  left: WorkLogEntry["subagents"],
  right: WorkLogEntry["subagents"],
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.length !== right.length) return false;
  return left.every((a, index) => {
    const b = right[index];
    return (
      b !== undefined &&
      a.threadId === b.threadId &&
      a.providerThreadId === b.providerThreadId &&
      a.resolvedThreadId === b.resolvedThreadId &&
      a.agentId === b.agentId &&
      a.nickname === b.nickname &&
      a.role === b.role &&
      a.model === b.model &&
      a.prompt === b.prompt &&
      a.rawStatus === b.rawStatus &&
      a.latestUpdate === b.latestUpdate &&
      a.title === b.title &&
      a.statusLabel === b.statusLabel &&
      a.isActive === b.isActive
    );
  });
}

function workLogSubagentRunsEqual(a: WorkLogEntry["subagentRun"], b: WorkLogEntry["subagentRun"]) {
  if (a === b) return true;
  if (!a || !b || a.members.length !== b.members.length) return false;
  return a.members.every((member, index) => {
    const other = b.members[index];
    return (
      other !== undefined &&
      member.key === other.key &&
      member.launchedAt === other.launchedAt &&
      member.latestStep === other.latestStep &&
      member.outcome === other.outcome &&
      member.failure === other.failure &&
      member.settledAt === other.settledAt &&
      member.nextLaunchedAt === other.nextLaunchedAt
    );
  });
}

function workLogAutomationsEqual(a: WorkLogEntry["automation"], b: WorkLogEntry["automation"]) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.cadenceLabel === b.cadenceLabel &&
    a.proposalState === b.proposalState
  );
}

function workLogQooqiThreadCreationsEqual(
  a: WorkLogEntry["qooqiThreadCreation"],
  b: WorkLogEntry["qooqiThreadCreation"],
) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.operationId !== b.operationId ||
    a.requestedCount !== b.requestedCount ||
    a.createdCount !== b.createdCount ||
    a.environmentId !== b.environmentId ||
    a.hostName !== b.hostName ||
    a.threads.length !== b.threads.length
  ) {
    return false;
  }
  return a.threads.every((thread, index) => {
    const other = b.threads[index];
    return (
      other !== undefined &&
      thread.threadId === other.threadId &&
      thread.title === other.title &&
      thread.provider === other.provider &&
      thread.model === other.model &&
      thread.environment === other.environment &&
      thread.status === other.status
    );
  });
}

function workLogToolOutputsEqual(
  a: NonNullable<WorkLogEntry["toolDetails"]>["output"],
  b: NonNullable<WorkLogEntry["toolDetails"]>["output"],
) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.output === b.output &&
    a.stdout === b.stdout &&
    a.stderr === b.stderr &&
    a.exitCode === b.exitCode &&
    a.truncated === b.truncated
  );
}

function workLogToolEditsEqual(
  left: NonNullable<WorkLogEntry["toolDetails"]>["edits"],
  right: NonNullable<WorkLogEntry["toolDetails"]>["edits"],
) {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.length !== right.length) return false;
  return left.every((edit, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      edit.path === other.path &&
      edit.oldText === other.oldText &&
      edit.newText === other.newText
    );
  });
}

function workLogToolDetailsEqual(a: WorkLogEntry["toolDetails"], b: WorkLogEntry["toolDetails"]) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.kind === b.kind &&
    a.title === b.title &&
    a.command === b.command &&
    a.diff === b.diff &&
    a.diffUnavailable === b.diffUnavailable &&
    a.content === b.content &&
    stringArraysEqual(a.files, b.files) &&
    workLogToolOutputsEqual(a.output, b.output) &&
    workLogToolEditsEqual(a.edits, b.edits)
  );
}

function workLogLiveActivitiesEqual(
  a: WorkLogEntry["liveActivity"],
  b: WorkLogEntry["liveActivity"],
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.state === b.state &&
    a.label === b.label &&
    a.startedAt === b.startedAt &&
    a.lastActivityAt === b.lastActivityAt &&
    a.detail === b.detail &&
    a.progress === b.progress &&
    a.elapsedSeconds === b.elapsedSeconds
  );
}

function workLogNestedToolCallsEqual(
  a: WorkLogEntry["nestedToolCalls"],
  b: WorkLogEntry["nestedToolCalls"],
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((call, index) => {
    const other = b[index]!;
    return (
      call.tool === other.tool &&
      call.status === other.status &&
      (call.input === other.input || JSON.stringify(call.input) === JSON.stringify(other.input))
    );
  });
}

function workLogEntryContentEqual(a: WorkLogEntry, b: WorkLogEntry): boolean {
  return (
    a.id === b.id &&
    a.createdAt === b.createdAt &&
    a.turnId === b.turnId &&
    a.label === b.label &&
    a.detail === b.detail &&
    a.toolTitle === b.toolTitle &&
    a.command === b.command &&
    a.rawCommand === b.rawCommand &&
    a.preview === b.preview &&
    a.tone === b.tone &&
    a.itemType === b.itemType &&
    a.requestKind === b.requestKind &&
    a.grantedCommandApproval === b.grantedCommandApproval &&
    a.activityKind === b.activityKind &&
    a.codexReasoning === b.codexReasoning &&
    a.toolName === b.toolName &&
    a.toolCallId === b.toolCallId &&
    a.toolStatus === b.toolStatus &&
    a.mcpServer === b.mcpServer &&
    workLogNestedToolCallsEqual(a.nestedToolCalls, b.nestedToolCalls) &&
    stringArraysEqual(a.changedFiles, b.changedFiles) &&
    workLogSubagentActionsEqual(a.subagentAction, b.subagentAction) &&
    workLogSubagentsEqual(a.subagents, b.subagents) &&
    workLogSubagentRunsEqual(a.subagentRun, b.subagentRun) &&
    workLogAutomationsEqual(a.automation, b.automation) &&
    a.connectorProposalId === b.connectorProposalId &&
    a.swarmId === b.swarmId &&
    a.secretRequest?.requestId === b.secretRequest?.requestId &&
    a.secretRequest?.status === b.secretRequest?.status &&
    workLogQooqiThreadCreationsEqual(a.qooqiThreadCreation, b.qooqiThreadCreation) &&
    workLogLiveActivitiesEqual(a.liveActivity, b.liveActivity) &&
    workLogToolDetailsEqual(a.toolDetails, b.toolDetails) &&
    workLogBackgroundTasksEqual(a.backgroundTask, b.backgroundTask) &&
    a.userInputExchange === b.userInputExchange
  );
}

function workLogEntryArraysEqual(
  left: ReadonlyArray<WorkLogEntry> | undefined,
  right: ReadonlyArray<WorkLogEntry> | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.length !== right.length) return false;
  return left.every((entry, index) => workLogEntryContentEqual(entry, right[index]!));
}

function collapsedTurnItemsEqual(
  left: ReadonlyArray<CollapsedTurnItem> | undefined,
  right: ReadonlyArray<CollapsedTurnItem> | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.length !== right.length) return false;
  return left.every((item, index) => {
    const other = right[index]!;
    if (item.kind !== other.kind || item.id !== other.id) return false;
    if (item.kind === "work" && other.kind === "work") {
      return workLogEntryContentEqual(item.entry, other.entry);
    }
    if (item.kind === "narration" && other.kind === "narration") {
      return item.message === other.message;
    }
    return false;
  });
}

function resumedByEqual(
  left: ReadonlyArray<TurnResumedBy> | null,
  right: ReadonlyArray<TurnResumedBy> | null,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every(
    (item, index) =>
      item.description === right[index]!.description && item.outcome === right[index]!.outcome,
  );
}

function turnHeadersEqual(left: TurnHeader | undefined, right: TurnHeader | undefined): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.elapsed === right.elapsed &&
    left.endedAt === right.endedAt &&
    left.outcome === right.outcome &&
    left.reason === right.reason &&
    resumedByEqual(left.resumedBy, right.resumedBy)
  );
}

function turnEndMarkersEqual(
  left: TurnEndMarker | undefined,
  right: TurnEndMarker | undefined,
): boolean {
  return (
    left === right ||
    Boolean(
      left &&
      right &&
      left.elapsed === right.elapsed &&
      left.outcome === right.outcome &&
      left.reason === right.reason,
    )
  );
}

function workLogBackgroundTasksEqual(
  a: WorkLogEntry["backgroundTask"],
  b: WorkLogEntry["backgroundTask"],
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.taskId === b.taskId &&
    a.status === b.status &&
    a.command === b.command &&
    a.description === b.description &&
    a.startedAt === b.startedAt &&
    a.completedAt === b.completedAt &&
    a.completionActivityId === b.completionActivityId &&
    a.exitCode === b.exitCode
  );
}

function isRowUnchanged(a: MessagesTimelineRow, b: MessagesTimelineRow): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind || a.id !== b.id) return false;

  switch (a.kind) {
    case "working": {
      const bw = b as typeof a;
      const aDisplay = a.liveToolCall?.display ?? null;
      const bDisplay = bw.liveToolCall?.display ?? null;
      return (
        a.createdAt === bw.createdAt &&
        a.liveToolCall?.groupId === bw.liveToolCall?.groupId &&
        a.liveToolCall?.chunkId === bw.liveToolCall?.chunkId &&
        a.liveToolCall?.entryOnly === bw.liveToolCall?.entryOnly &&
        aDisplay?.tone === bDisplay?.tone &&
        (aDisplay === bDisplay ||
          (aDisplay !== null &&
            bDisplay !== null &&
            workLogEntryContentEqual(aDisplay.entry, bDisplay.entry)))
      );
    }

    case "working-header": {
      const bh = b as typeof a;
      return (
        a.createdAt === bh.createdAt && resumedByEqual(a.resumedBy ?? null, bh.resumedBy ?? null)
      );
    }

    case "worktree-setup": {
      const bw = b as typeof a;
      return (
        a.open === bw.open &&
        a.steps.length === bw.steps.length &&
        a.steps.every((step, index) => {
          const other = bw.steps[index]!;
          return step.id === other.id && step.status === other.status && step.label === other.label;
        })
      );
    }

    case "proposed-plan":
      return a.proposedPlan === (b as typeof a).proposedPlan;

    case "user-input":
      return a.entry.userInputExchange === (b as typeof a).entry.userInputExchange;

    case "inline-visual": {
      const bv = b as typeof a;
      return (
        a.visual === bv.visual &&
        turnEndMarkersEqual(a.turnEndMarker, bv.turnEndMarker) &&
        (a.turnHeaderSource === undefined || bv.turnHeaderSource === undefined
          ? a.turnHeaderSource === bv.turnHeaderSource
          : isRowUnchanged(a.turnHeaderSource, bv.turnHeaderSource))
      );
    }

    case "work":
      return (
        a.createdAt === (b as typeof a).createdAt &&
        turnEndMarkersEqual(a.turnEndMarker, (b as typeof a).turnEndMarker) &&
        workLogEntryArraysEqual(a.groupedEntries, (b as typeof a).groupedEntries)
      );

    case "message": {
      const bm = b as typeof a;
      return (
        a.message === bm.message &&
        workLogEntryArraysEqual(a.leadingWorkEntries, bm.leadingWorkEntries) &&
        a.leadingWorkGroupId === bm.leadingWorkGroupId &&
        workLogEntryArraysEqual(a.inlineWorkEntries, bm.inlineWorkEntries) &&
        a.inlineWorkGroupId === bm.inlineWorkGroupId &&
        collapsedTurnItemsEqual(a.collapsedTurnItems, bm.collapsedTurnItems) &&
        stringArraysEqual(a.connectorProposalIds, bm.connectorProposalIds) &&
        stringArraysEqual(a.swarmIds, bm.swarmIds) &&
        turnHeadersEqual(a.turnHeader, bm.turnHeader) &&
        a.turnHeaderRowId === bm.turnHeaderRowId &&
        turnEndMarkersEqual(a.turnEndMarker, bm.turnEndMarker) &&
        a.durationStart === bm.durationStart &&
        a.showAssistantCopyButton === bm.showAssistantCopyButton &&
        a.assistantResponseContinues === bm.assistantResponseContinues &&
        a.assistantReplyCopyText === bm.assistantReplyCopyText &&
        a.assistantCopyStreaming === bm.assistantCopyStreaming &&
        a.assistantTurnInProgress === bm.assistantTurnInProgress &&
        a.assistantTurnDiffSummary === bm.assistantTurnDiffSummary &&
        a.revertTurnCount === bm.revertTurnCount
      );
    }

    case "message-segment": {
      const bm = b as typeof a;
      return a.message === bm.message && a.segmentIndex === bm.segmentIndex;
    }
  }
}
