// FILE: delegationSettle.ts
// Purpose: Decides where a delegation stands from the target mate's turns and Hub work: still
//          sent, working, waiting on the user, or settled (completed / failed). Pure, so the
//          reactor can re-run it on every event and after restarts without bookkeeping.
// Layer: Pure domain logic (no I/O)
// Exports: evaluateDelegationSettlement, DELEGATION_SETTLE_GRACE_MS, ACTIVE_ITEM_STATES

import type { HubWorkState } from "@qooqi/contracts";

/**
 * After the target mate's tasks finish, its Hub wakes it once to roll them up. Waiting this long
 * after the last activity lets that wake start before the delegation is reported.
 */
export const DELEGATION_SETTLE_GRACE_MS = 60_000;

export interface SettleTurn {
  readonly turnId: string | null;
  readonly pendingMessageId: string | null;
  readonly state: "pending" | "running" | "interrupted" | "completed" | "error";
  readonly requestedAt: string;
  readonly completedAt: string | null;
  readonly assistantMessageId: string | null;
}

export interface SettleItem {
  readonly id: string;
  readonly state: HubWorkState;
  readonly delegationTurnId: string | null;
  readonly updatedAt: string;
}

/** A delegation the target mate handed on from its own thread. */
export interface SettleOnward {
  /** The target's turn that handed it on. */
  readonly fromTurnId: string | null;
  /** The report message that wakes the target with its result, once one was sent. */
  readonly reportMessageId: string | null;
  /** When it was reported back, or stopped by the user (then without a report message). */
  readonly reportedAt: string | null;
}

export interface SettleResult {
  readonly state: "sent" | "working" | "waiting" | "settled";
  readonly outcome: "completed" | "failed" | null;
  readonly turnIds: readonly string[];
  readonly itemIds: readonly string[];
  readonly lastAssistantMessageId: string | null;
}

/** Hub work states of a task that is still running (or about to). */
export const ACTIVE_ITEM_STATES: ReadonlySet<HubWorkState> = new Set([
  "queued",
  "starting",
  "working",
]);
const FAILED_ITEM_STATES: ReadonlySet<HubWorkState> = new Set(["failed", "cancelled"]);

const time = (iso: string | null) => (iso ? Date.parse(iso) || 0 : 0);

export function evaluateDelegationSettlement(input: {
  /** The delegation's own message in the target mate's thread. */
  readonly messageId: string;
  readonly turns: readonly SettleTurn[];
  /** Pending messages of later turns that belong to the delegation (the Hub's own wakes). */
  readonly attributableMessageIds: ReadonlySet<string>;
  readonly items: readonly SettleItem[];
  /**
   * Delegations the target handed on from its thread. Work handed on during the delegation is
   * part of it: the delegation stays open until each such hand-off is reported back and the
   * turn its report wakes has answered, so the asker hears the end of the chain, not its middle.
   */
  readonly onward?: readonly SettleOnward[];
  readonly sessionActiveTurnId: string | null;
  readonly nowMs: number;
  readonly graceMs?: number;
}): SettleResult {
  const graceMs = input.graceMs ?? DELEGATION_SETTLE_GRACE_MS;
  const turnCount = input.turns.length;
  const requestedMs = new Float64Array(turnCount);
  const turnsByPendingMsg = new Map<string, number[]>();
  let startedAt = Number.POSITIVE_INFINITY;
  let targetBusy = false;

  for (let i = 0; i < turnCount; i += 1) {
    const turn = input.turns[i]!;
    const reqMs = time(turn.requestedAt);
    requestedMs[i] = reqMs;
    if (
      !targetBusy &&
      input.sessionActiveTurnId !== null &&
      turn.turnId === input.sessionActiveTurnId &&
      (turn.state === "running" || turn.state === "pending")
    ) {
      targetBusy = true;
    }
    if (turn.pendingMessageId !== null) {
      let indices = turnsByPendingMsg.get(turn.pendingMessageId);
      if (!indices) {
        indices = [];
        turnsByPendingMsg.set(turn.pendingMessageId, indices);
      }
      indices.push(i);
      if (turn.pendingMessageId === input.messageId && reqMs < startedAt) {
        startedAt = reqMs;
      }
    }
  }

  if (startedAt === Number.POSITIVE_INFINITY) {
    return { state: "sent", outcome: null, turnIds: [], itemIds: [], lastAssistantMessageId: null };
  }

  const onwardByFromTurn = new Map<string, SettleOnward[]>();
  if (input.onward) {
    for (let i = 0; i < input.onward.length; i += 1) {
      const child = input.onward[i]!;
      if (child.fromTurnId === null) continue;
      let list = onwardByFromTurn.get(child.fromTurnId);
      if (!list) {
        list = [];
        onwardByFromTurn.set(child.fromTurnId, list);
      }
      list.push(child);
    }
  }

  // BFS fixpoint over delegated turns and onward report wakeups in O(T + O).
  const delegatedFlags = new Uint8Array(turnCount);
  const reportIds = new Set<string>();
  const seenTurnIds = new Set<string>();
  const turnQueue: string[] = [];

  const markTurnDelegated = (index: number) => {
    if (delegatedFlags[index] === 1) return;
    delegatedFlags[index] = 1;
    const tid = input.turns[index]!.turnId;
    if (tid !== null && !seenTurnIds.has(tid)) {
      seenTurnIds.add(tid);
      turnQueue.push(tid);
    }
  };

  for (let i = 0; i < turnCount; i += 1) {
    const turn = input.turns[i]!;
    if (
      turn.pendingMessageId === input.messageId ||
      (turn.pendingMessageId !== null &&
        input.attributableMessageIds.has(turn.pendingMessageId) &&
        requestedMs[i]! >= startedAt)
    ) {
      markTurnDelegated(i);
    }
  }

  const onward: SettleOnward[] = [];
  for (let head = 0; head < turnQueue.length; head += 1) {
    const children = onwardByFromTurn.get(turnQueue[head]!);
    if (!children) continue;
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i]!;
      onward.push(child);
      if (child.reportMessageId !== null && !reportIds.has(child.reportMessageId)) {
        reportIds.add(child.reportMessageId);
        const wokenIndices = turnsByPendingMsg.get(child.reportMessageId);
        if (wokenIndices) {
          for (let j = 0; j < wokenIndices.length; j += 1) {
            const turnIdx = wokenIndices[j]!;
            if (requestedMs[turnIdx]! >= startedAt) {
              markTurnDelegated(turnIdx);
            }
          }
        }
      }
    }
  }

  // Preserve original input.turns ordering for turnIds and tie-breaking.
  const delegated: Array<{
    readonly turn: SettleTurn;
    readonly requestedMs: number;
    readonly completedMs: number;
  }> = [];
  const turnIdSet = new Set<string>();
  const woken = new Set<string | null>();
  let running = false;
  let lastAssistantMessageId: string | null = null;
  let bestAssistantCompletedMs = Number.NEGATIVE_INFINITY;
  let maxDelegatedCompletedMs = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < turnCount; i += 1) {
    if (delegatedFlags[i] !== 1) continue;
    const turn = input.turns[i]!;
    const completedMs = time(turn.completedAt);
    delegated.push({ turn, requestedMs: requestedMs[i]!, completedMs });
    if (turn.turnId !== null) turnIdSet.add(turn.turnId);
    woken.add(turn.pendingMessageId);
    if (turn.state === "pending" || turn.state === "running") running = true;
    if (turn.assistantMessageId !== null && completedMs >= bestAssistantCompletedMs) {
      bestAssistantCompletedMs = completedMs;
      lastAssistantMessageId = turn.assistantMessageId;
    }
    if (completedMs > maxDelegatedCompletedMs) {
      maxDelegatedCompletedMs = completedMs;
    }
  }
  if (!running && input.sessionActiveTurnId !== null && turnIdSet.has(input.sessionActiveTurnId)) {
    running = true;
  }
  const turnIds = [...turnIdSet];

  // Still owed: not reported yet, or reported while the turn its report wakes has not shown up
  // (a report queued behind another running turn keeps holding until that turn finishes; once
  // idle, a report that never wakes anyone stops holding the delegation after the grace window).
  let onwardOpen = false;
  for (let i = 0; i < onward.length; i += 1) {
    const child = onward[i]!;
    if (
      child.reportedAt === null ||
      (child.reportMessageId !== null &&
        !woken.has(child.reportMessageId) &&
        (targetBusy || input.nowMs - time(child.reportedAt) < graceMs))
    ) {
      onwardOpen = true;
      break;
    }
  }

  const items: SettleItem[] = [];
  const itemIds: string[] = [];
  let hasActiveItem = false;
  let hasWaitingItem = false;
  let lastItemUpdatedAt = Number.NEGATIVE_INFINITY;
  let allItemsFailed = true;

  for (let i = 0; i < input.items.length; i += 1) {
    const item = input.items[i]!;
    if (item.delegationTurnId === null || !turnIdSet.has(item.delegationTurnId)) continue;
    items.push(item);
    itemIds.push(item.id);
    if (ACTIVE_ITEM_STATES.has(item.state)) hasActiveItem = true;
    if (item.state === "waiting") hasWaitingItem = true;
    if (!FAILED_ITEM_STATES.has(item.state)) allItemsFailed = false;
    const updatedMs = time(item.updatedAt);
    if (updatedMs > lastItemUpdatedAt) lastItemUpdatedAt = updatedMs;
  }

  const base = { turnIds, itemIds, lastAssistantMessageId };
  if (running || onwardOpen || hasActiveItem) {
    return { state: "working", outcome: null, ...base };
  }
  if (hasWaitingItem) {
    return { state: "waiting", outcome: null, ...base };
  }
  if (items.length > 0) {
    // Once a Hub wake turn has already rolled up the finished tasks, settle without waiting
    // out the full 60s grace window. Only the Hub's own wakes roll tasks up; a turn woken by an
    // onward report is not one.
    let rolledUpAfterTasks = false;
    for (let i = 0; i < delegated.length; i += 1) {
      const entry = delegated[i]!;
      const { turn } = entry;
      if (
        turn.pendingMessageId !== null &&
        input.attributableMessageIds.has(turn.pendingMessageId) &&
        !reportIds.has(turn.pendingMessageId) &&
        turn.state === "completed" &&
        entry.completedMs >= lastItemUpdatedAt
      ) {
        rolledUpAfterTasks = true;
        break;
      }
    }
    if (!rolledUpAfterTasks) {
      const lastActivity = Math.max(lastItemUpdatedAt, maxDelegatedCompletedMs);
      if (input.nowMs - lastActivity < graceMs) {
        return { state: "working", outcome: null, ...base };
      }
    }
  }

  let latestOnwardWake: { readonly turn: SettleTurn; readonly requestedMs: number } | undefined;
  let allTurnsFailed = true;
  for (let i = 0; i < delegated.length; i += 1) {
    const entry = delegated[i]!;
    if (entry.turn.state !== "error" && entry.turn.state !== "interrupted") {
      allTurnsFailed = false;
    }
    if (
      entry.turn.pendingMessageId !== null &&
      reportIds.has(entry.turn.pendingMessageId) &&
      (latestOnwardWake === undefined || entry.requestedMs >= latestOnwardWake.requestedMs)
    ) {
      latestOnwardWake = entry;
    }
  }

  // A failed report wake fails the delegation unless a later turn of it went on and completed.
  let onwardWakeFailed = false;
  if (
    latestOnwardWake !== undefined &&
    (latestOnwardWake.turn.state === "error" || latestOnwardWake.turn.state === "interrupted")
  ) {
    onwardWakeFailed = true;
    for (let i = 0; i < delegated.length; i += 1) {
      const entry = delegated[i]!;
      if (entry.turn.state === "completed" && entry.requestedMs > latestOnwardWake.requestedMs) {
        onwardWakeFailed = false;
        break;
      }
    }
  }

  const turnsFailed = (allTurnsFailed && items.length === 0) || onwardWakeFailed;
  const itemsFailed = items.length > 0 && allItemsFailed;
  return {
    state: "settled",
    outcome: turnsFailed || itemsFailed ? "failed" : "completed",
    ...base,
  };
}
