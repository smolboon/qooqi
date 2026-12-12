// FILE: threadUnread.ts
// Purpose: Unread predicates for a finished turn and a snooze return.
//          A leaf so visit persistence can use them without importing the sidebar.
// Exports: hasUnseenCompletion, hasUnseenSnoozeReturn

import type { Thread } from "./types";

export function hasUnseenCompletion(thread: Pick<Thread, "latestTurn" | "lastVisitedAt">): boolean {
  if (!thread.latestTurn?.completedAt) return false;
  const completedAt = Date.parse(thread.latestTurn.completedAt);
  if (Number.isNaN(completedAt)) return false;
  if (!thread.lastVisitedAt) return true;

  const lastVisitedAt = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAt)) return true;
  return completedAt > lastVisitedAt;
}

/** A chat that came back from snooze stays unread until it is opened after the reminder. */
export function hasUnseenSnoozeReturn(thread: {
  snoozedUntil?: string | null | undefined;
  snoozeReminderAt?: string | null | undefined;
  lastVisitedAt?: string | undefined;
}): boolean {
  if (thread.snoozedUntil != null || thread.snoozeReminderAt == null) return false;
  const reminderAt = Date.parse(thread.snoozeReminderAt);
  if (Number.isNaN(reminderAt)) return false;
  if (!thread.lastVisitedAt) return true;
  const lastVisitedAt = Date.parse(thread.lastVisitedAt);
  return Number.isNaN(lastVisitedAt) || reminderAt > lastVisitedAt;
}
