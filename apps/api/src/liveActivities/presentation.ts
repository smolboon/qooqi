import type { LiveActivityHostSnapshot } from "@qooqi/contracts";

type HostTurn = LiveActivityHostSnapshot["turns"][number];
export type LiveActivityConversation = {
  id: string;
  state: HostTurn["state"];
  startedAt?: number;
  usageLimitResetAt?: number;
};
const swiftEpoch = 978307200;
const ongoingStates = new Set<HostTurn["state"]>([
  "running",
  "needsApproval",
  "needsInput",
  "usageLimit",
  "resuming",
]);

const STATE_LABELS: Record<HostTurn["state"], string> = {
  running: "Running",
  needsApproval: "Approval needed",
  needsInput: "Reply needed",
  ready: "Ready",
  failed: "Failed",
  stopped: "Out of date",
  usageLimit: "Usage limit",
  resuming: "Resuming on computer",
};

function widgetConversation(item: LiveActivityConversation) {
  const waiting = item.state === "usageLimit" || item.state === "resuming";
  return {
    id: item.id,
    title: "Qooqi task",
    detail: "Qooqi",
    state: STATE_LABELS[item.state],
    ...(!waiting && item.startedAt !== undefined
      ? { runningStartedAt: Math.max(0, item.startedAt - swiftEpoch) }
      : {}),
    ...(item.state === "usageLimit" && item.usageLimitResetAt !== undefined
      ? { usageLimitResetAt: Math.max(0, item.usageLimitResetAt - swiftEpoch) }
      : {}),
  };
}

// ActivityKit decodes Swift Date values relative to 2001, unlike host Unix timestamps.
export function liveActivityContent(conversations: readonly LiveActivityConversation[]) {
  const running: LiveActivityConversation[] = [];
  const completed: LiveActivityConversation[] = [];
  const failed: LiveActivityConversation[] = [];
  let runningCount = 0;
  let completedCount = 0;

  for (const item of conversations) {
    if (ongoingStates.has(item.state)) {
      runningCount += 1;
      if (running.length < 3) running.push(item);
    } else if (item.state === "ready") {
      completedCount += 1;
      if (completed.length < 3) completed.push(item);
    } else if (item.state === "failed") {
      if (failed.length < 3) failed.push(item);
    }
  }

  const completedLimit = Math.max(0, 3 - runningCount);
  const failedLimit = Math.max(0, 3 - runningCount - completedCount);
  if (completed.length > completedLimit) completed.length = completedLimit;
  if (failed.length > failedLimit) failed.length = failedLimit;

  return {
    ongoing: runningCount > 0,
    content: {
      runningConversations: running.map(widgetConversation),
      completedConversations: completed.map(widgetConversation),
      failedConversations: failed.map(widgetConversation),
    },
  };
}
