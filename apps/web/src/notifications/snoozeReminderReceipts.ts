import type { ThreadId } from "@qooqi/contracts";

type ReminderStorage = Pick<Storage, "getItem" | "setItem">;

/** Each thread owns its own key so tabs cannot overwrite other threads' receipts with a stale whole-map write. */
export function claimSnoozeReminder(
  threadId: ThreadId,
  reminderAt: string,
  storage: ReminderStorage | undefined,
): boolean {
  if (!storage) return true;
  const key = `qooqi:snooze-reminder:v1:${threadId}`;
  try {
    const deliveredAt = storage.getItem(key);
    if (
      deliveredAt === reminderAt ||
      (deliveredAt !== null && Date.parse(deliveredAt) >= Date.parse(reminderAt))
    )
      return false;
    storage.setItem(key, reminderAt);
  } catch {}
  return true;
}
