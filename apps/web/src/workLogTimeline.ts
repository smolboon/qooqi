import { suppressCoordinatorCheckinMessages } from "@qooqi/shared/coordinatorCheckin";

import { stripProposedPlanBlocksFromText } from "./proposedPlan";
import type { ChatMessage, ProposedPlan } from "./types";
import {
  compareCodeUnits,
  isMatesReportMessageId,
  type TimelineEntry,
  type WorkLogEntry,
} from "./workLogTypes";

// Time first: messages carry no sequence, and sequence-first let one late low-sequence row lead the work list.
function compareTimelineEntries(left: TimelineEntry, right: TimelineEntry): number {
  const createdAtComparison = compareCodeUnits(left.createdAt, right.createdAt);
  if (createdAtComparison !== 0) {
    return createdAtComparison;
  }
  if (
    "sequence" in left &&
    "sequence" in right &&
    left.sequence !== undefined &&
    right.sequence !== undefined
  ) {
    return left.sequence - right.sequence;
  }
  return 0;
}

type TimelineComparator = (left: TimelineEntry, right: TimelineEntry) => number;

function areTimelineEntriesOrdered(
  entries: ReadonlyArray<TimelineEntry>,
  compare: TimelineComparator,
): boolean {
  for (let index = 1; index < entries.length; index += 1) {
    if (compare(entries[index - 1]!, entries[index]!) > 0) {
      return false;
    }
  }
  return true;
}

function sortedTimelineEntries(
  entries: TimelineEntry[],
  compare: TimelineComparator,
): TimelineEntry[] {
  return areTimelineEntriesOrdered(entries, compare) ? entries : entries.toSorted(compare);
}

function mergeTimelineEntries(
  left: ReadonlyArray<TimelineEntry>,
  right: ReadonlyArray<TimelineEntry>,
  compare: TimelineComparator,
): TimelineEntry[] {
  if (left.length === 0) {
    return [...right];
  }
  if (right.length === 0) {
    return [...left];
  }

  const merged: TimelineEntry[] = [];
  let leftIndex = 0;
  let rightIndex = 0;
  while (leftIndex < left.length && rightIndex < right.length) {
    const leftEntry = left[leftIndex]!;
    const rightEntry = right[rightIndex]!;
    if (compare(leftEntry, rightEntry) <= 0) {
      merged.push(leftEntry);
      leftIndex += 1;
    } else {
      merged.push(rightEntry);
      rightIndex += 1;
    }
  }
  while (leftIndex < left.length) {
    merged.push(left[leftIndex]!);
    leftIndex += 1;
  }
  while (rightIndex < right.length) {
    merged.push(right[rightIndex]!);
    rightIndex += 1;
  }
  return merged;
}

const coalescedMessageCache = new WeakMap<
  ChatMessage,
  { readonly signature: string; readonly displayMessage: ChatMessage }
>();

function coalesceAdjacentMessageSegments(entries: TimelineEntry[]): TimelineEntry[] {
  if (
    !entries.some((entry, index) => {
      const previous = entries[index - 1];
      return (
        entry.kind === "message-segment" &&
        previous?.kind === "message-segment" &&
        entry.message === previous.message &&
        entry.segmentIndex === previous.segmentIndex + 1
      );
    })
  ) {
    return entries;
  }
  type SegmentEntry = Extract<TimelineEntry, { kind: "message-segment" }>;
  const groupsByMessage = new Map<ChatMessage, SegmentEntry[][]>();
  const runs: Array<TimelineEntry | SegmentEntry[]> = [];
  for (const entry of entries) {
    const previous = runs.at(-1);
    if (entry.kind !== "message-segment") {
      runs.push(entry);
    } else if (
      Array.isArray(previous) &&
      previous[0]!.message === entry.message &&
      previous.at(-1)!.segmentIndex + 1 === entry.segmentIndex
    ) {
      previous.push(entry);
    } else {
      const group = [entry];
      runs.push(group);
      const groups = groupsByMessage.get(entry.message) ?? [];
      groups.push(group);
      groupsByMessage.set(entry.message, groups);
    }
  }

  const replacements = new Map<SegmentEntry[], TimelineEntry>();
  for (const [message, groups] of groupsByMessage) {
    if (!groups.some((group) => group.length > 1)) continue;
    const signature = groups
      .map((group) => `${group[0]!.segmentIndex}:${group.at(-1)!.segmentIndex}`)
      .join(",");
    const cached = coalescedMessageCache.get(message);
    let displayMessage = cached?.signature === signature ? cached.displayMessage : undefined;
    if (displayMessage === undefined) {
      const textSegments = groups.map((group) => {
        const first = message.textSegments![group[0]!.segmentIndex]!;
        const last = message.textSegments![group.at(-1)!.segmentIndex]!;
        return {
          ...first,
          endedAt: last.endedAt,
          text: group.map((entry) => message.textSegments![entry.segmentIndex]!.text).join(""),
        };
      });
      displayMessage =
        groups.length === 1 && textSegments[0]!.text === message.text
          ? message
          : { ...message, textSegments };
      coalescedMessageCache.set(message, { signature, displayMessage });
    }
    if (displayMessage === message) {
      replacements.set(groups[0]!, {
        id: message.id,
        kind: "message",
        createdAt: groups[0]![0]!.createdAt,
        message,
      });
      continue;
    }
    const coalescedMessage = displayMessage;
    groups.forEach((group, segmentIndex) => {
      replacements.set(group, { ...group[0]!, message: coalescedMessage, segmentIndex });
    });
  }
  return runs.map((run) => (Array.isArray(run) ? (replacements.get(run) ?? run[0]!) : run));
}

export function startsNewUserTurn(message: ChatMessage): boolean {
  return (
    message.role === "user" &&
    (message.startsNewTurn ??
      (message.dispatchMode !== "steer" ||
        (message.turnId !== null && message.turnId !== undefined)))
  );
}

function isSequenced(row: TimelineEntry): boolean {
  return row.kind === "work" && row.sequence !== undefined;
}

// The SDK and transcript can report one Monitor termination twice; coalesce only adjacent matching notices.
function coalesceMonitorTerminalNotices(entries: TimelineEntry[]): TimelineEntry[] {
  let result: TimelineEntry[] | undefined;
  for (let index = 1; index < entries.length; index += 1) {
    const previous = result?.at(-1) ?? entries[index - 1]!;
    const current = entries[index]!;
    if (previous.kind === "work" && current.kind === "work") {
      const monitorRow = previous.entry.monitorNotification ? previous : current;
      const completionRow = previous.entry.backgroundTaskCompletion ? previous : current;
      const monitor = monitorRow.entry.monitorNotification;
      const completion = completionRow.entry.backgroundTaskCompletion;
      if (
        monitorRow !== completionRow &&
        monitor &&
        completion &&
        monitor.outcome !== "updated" &&
        monitor.taskId === completion.taskId &&
        monitor.outcome ===
          (completion.outcome === "finished" ? "completed" : completion.outcome) &&
        (!previous.entry.turnId ||
          !current.entry.turnId ||
          previous.entry.turnId === current.entry.turnId)
      ) {
        result ??= entries.slice(0, index);
        result[result.length - 1] = { ...monitorRow, createdAt: previous.createdAt };
        continue;
      }
    }
    result?.push(current);
  }
  return result ?? entries;
}

interface CachedTimelineDerivation {
  readonly proposedPlans: ProposedPlan[];
  readonly workEntries: WorkLogEntry[];
  readonly suppressCoordinatorCheckins: boolean;
  readonly result: TimelineEntry[];
}

const timelineDerivationCache = new WeakMap<ChatMessage[], CachedTimelineDerivation>();

export function deriveTimelineEntries(
  messages: ChatMessage[],
  proposedPlans: ProposedPlan[],
  workEntries: WorkLogEntry[],
  options?: { readonly suppressCoordinatorCheckins?: boolean },
): TimelineEntry[] {
  const suppressCoordinatorCheckins = options?.suppressCoordinatorCheckins === true;
  const cached = timelineDerivationCache.get(messages);
  if (
    cached &&
    cached.proposedPlans === proposedPlans &&
    cached.workEntries === workEntries &&
    cached.suppressCoordinatorCheckins === suppressCoordinatorCheckins
  ) {
    return cached.result;
  }
  const checkinSuppression = suppressCoordinatorCheckins
    ? suppressCoordinatorCheckinMessages(messages)
    : null;
  const visibleMessages = (checkinSuppression ? checkinSuppression.messages : messages).filter(
    (message) => !isMatesReportMessageId(message.id),
  );
  const checkinTurnIds = checkinSuppression?.checkinTurnIds;
  const visibleProposedPlans = checkinTurnIds
    ? proposedPlans.filter((plan) => plan.turnId == null || !checkinTurnIds.has(plan.turnId))
    : proposedPlans;
  const visibleWorkEntries = checkinTurnIds
    ? workEntries.filter(
        (entry) =>
          entry.turnId == null ||
          !checkinTurnIds.has(entry.turnId) ||
          entry.turnFailure !== undefined,
      )
    : workEntries;
  const proposedPlanTurnIds = new Set(
    visibleProposedPlans.flatMap((proposedPlan) =>
      proposedPlan.turnId ? [proposedPlan.turnId] : [],
    ),
  );
  const messageRows: TimelineEntry[] = visibleMessages.flatMap((message): TimelineEntry[] => {
    const displayMessage =
      message.role === "assistant" && message.turnId && proposedPlanTurnIds.has(message.turnId)
        ? { ...message, text: stripProposedPlanBlocksFromText(message.text) }
        : message;
    if (
      displayMessage.role === "assistant" &&
      displayMessage.text.length === 0 &&
      displayMessage.turnId &&
      proposedPlanTurnIds.has(displayMessage.turnId)
    ) {
      return [];
    }
    const textSegments = displayMessage.textSegments;
    if (
      displayMessage.role === "assistant" &&
      !displayMessage.streaming &&
      textSegments !== undefined &&
      textSegments.length > 1
    ) {
      return textSegments.map((segment, segmentIndex) => ({
        id: `${displayMessage.id}#seg:${segmentIndex}`,
        kind: "message-segment" as const,
        createdAt: segment.startedAt,
        sequence: segment.sequence,
        message: displayMessage,
        segmentIndex,
      }));
    }
    return [
      {
        id: displayMessage.id,
        kind: "message",
        createdAt: displayMessage.createdAt,
        message: displayMessage,
      },
    ];
  });
  const proposedPlanRows: TimelineEntry[] = visibleProposedPlans.map((proposedPlan) => ({
    id: proposedPlan.id,
    kind: "proposed-plan",
    createdAt: proposedPlan.createdAt,
    proposedPlan,
  }));
  const workRows: TimelineEntry[] = visibleWorkEntries.map((entry) =>
    entry.sequence !== undefined
      ? {
          id: entry.id,
          kind: "work",
          createdAt: entry.createdAt,
          sequence: entry.sequence,
          entry,
        }
      : {
          id: entry.id,
          kind: "work",
          createdAt: entry.createdAt,
          entry,
        },
  );

  // Late tool replay timestamps must not move an earlier turn's work below a new user request.
  const userStarts: string[] = [];
  const messageOrder = new Map<string, number>();
  const turnOrder = new Map<string, number>();
  const messagesOrdered = visibleMessages.every(
    (message, index) =>
      index === 0 ||
      compareCodeUnits(visibleMessages[index - 1]!.createdAt, message.createdAt) <= 0,
  );
  const orderedMessages = messagesOrdered
    ? visibleMessages
    : visibleMessages.toSorted((a, b) => compareCodeUnits(a.createdAt, b.createdAt));
  // A user message sent while an earlier turn runs owns its own block, so the earlier answer stays under its request.
  let userTurnCount = 0;
  for (const message of orderedMessages) {
    if (!startsNewUserTurn(message)) continue;
    userTurnCount += 1;
    if (message.turnId && !turnOrder.has(message.turnId)) {
      turnOrder.set(message.turnId, userTurnCount);
    }
  }
  for (const message of orderedMessages) {
    if (startsNewUserTurn(message)) {
      userStarts.push(message.createdAt);
    }
    const order =
      message.role !== "user" && message.turnId
        ? (turnOrder.get(message.turnId) ?? userStarts.length)
        : userStarts.length;
    messageOrder.set(message.id, order);
    if (message.turnId && !turnOrder.has(message.turnId)) turnOrder.set(message.turnId, order);
  }
  const chronologicalOrder = (createdAt: string): number => {
    let low = 0;
    let high = userStarts.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (compareCodeUnits(userStarts[mid]!, createdAt) <= 0) low = mid + 1;
      else high = mid;
    }
    return low;
  };
  const orderByEntry = new Map<TimelineEntry, number>();
  const assignEntryOrder = (entry: TimelineEntry): void => {
    if (entry.kind === "message" || entry.kind === "message-segment") {
      orderByEntry.set(
        entry,
        messageOrder.get(entry.message.id) ?? chronologicalOrder(entry.createdAt),
      );
      return;
    }
    // A late replay can carry an old turnId with a fresh timestamp and a merged row a newer turnId than its anchor; anchor at the earlier.
    const turnId =
      (entry.kind === "work" ? entry.entry.turnId : entry.proposedPlan.turnId) ?? undefined;
    const turnBlock = turnId === undefined ? undefined : turnOrder.get(turnId);
    const chronological = chronologicalOrder(entry.createdAt);
    orderByEntry.set(
      entry,
      turnBlock === undefined ? chronological : Math.min(turnBlock, chronological),
    );
  };
  for (let index = 0; index < messageRows.length; index += 1) {
    assignEntryOrder(messageRows[index]!);
  }
  for (let index = 0; index < proposedPlanRows.length; index += 1) {
    assignEntryOrder(proposedPlanRows[index]!);
  }
  for (let index = 0; index < workRows.length; index += 1) {
    assignEntryOrder(workRows[index]!);
  }
  const compare: TimelineComparator = (left, right) =>
    orderByEntry.get(left)! - orderByEntry.get(right)! || compareTimelineEntries(left, right);

  // Keep provider-sequenced work separate from server rows so unrelated counters never break ties against each other.
  const sequencedWorkRows: TimelineEntry[] = [];
  const timedWorkRows: TimelineEntry[] = [];
  for (let index = 0; index < workRows.length; index += 1) {
    const row = workRows[index]!;
    if (isSequenced(row)) {
      sequencedWorkRows.push(row);
    } else {
      timedWorkRows.push(row);
    }
  }
  const result = coalesceMonitorTerminalNotices(
    coalesceAdjacentMessageSegments(
      mergeTimelineEntries(
        mergeTimelineEntries(
          mergeTimelineEntries(
            sortedTimelineEntries(messageRows, compare),
            sortedTimelineEntries(proposedPlanRows, compare),
            compare,
          ),
          sortedTimelineEntries(timedWorkRows, compare),
          compare,
        ),
        sortedTimelineEntries(
          sequencedWorkRows.length === workRows.length ? workRows : sequencedWorkRows,
          compare,
        ),
        compare,
      ),
    ),
  );
  timelineDerivationCache.set(messages, {
    proposedPlans,
    workEntries,
    suppressCoordinatorCheckins,
    result,
  });
  return result;
}
