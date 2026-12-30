import {
  CHECKPOINT_REVERT_FAILED_ACTIVITY_KIND,
  COMPUTER_CONTROL_DENIED_ACTIVITY_KIND,
  COMPUTER_SETUP_REQUIRED_ACTIVITY_KIND,
  INLINE_VISUAL_ACTIVITY_KIND,
  MATE_REPORT_ACTIVITY_KIND,
  MATE_RULE_ALLOWED_ACTIVITY_KIND,
  PROVIDER_CONTEXT_LIFECYCLE_ACTIVITY_KIND,
  PROVIDER_HANDOFF_ACTIVITY_KIND,
  PROVIDER_HANDOFF_FAILED_ACTIVITY_KIND,
  SECRET_RESOLVED_ACTIVITY_KIND,
  STUDIO_OUTPUTS_ACTIVITY_KIND,
  SWARM_PROPOSED_ACTIVITY_KIND,
  type OrchestrationLatestTurnState,
  type OrchestrationThreadActivity,
  type SecretRequestStatus,
  type TurnId,
} from "@qooqi/contracts";
import { classifyCodexStderr, CODEX_STDERR_NATIVE_EVENT_TYPE } from "@qooqi/shared/codexStderr";
import { decodeSubagentAgentStates } from "@qooqi/shared/subagents";
import { t } from "~/i18n";

import { computerToolName } from "./lib/computerToolPresentation";
import {
  FAST_MODE_STATE_ACTIVITY_KIND,
  fastModeNoticeFromActivity,
  type FastModeNotice,
} from "./lib/fastModeState";
import { toolArgumentSummaryToolName } from "./lib/toolArgumentSummary";
import { toDerivedWorkLogEntry, toPublicWorkLogEntry } from "./workLogExtractors";
import {
  collapseDerivedWorkLogEntries,
  declinedApprovalToolCallKeys,
  foldMatesCardResolutions,
  grantedCommandApprovalActivityIds,
  reconcileSettledLiveActivities,
  withDeclinedApprovalOutcome,
  withUserInputExchanges,
} from "./workLogReconcile";
import {
  extractToolCallId,
  extractToolCommand,
  extractToolName,
  extractWorkLogItemType,
} from "./workLogToolExtractors";
import {
  asRecord,
  asTrimmedString,
  collabPayloadItem,
  compareCodeUnits,
  isCodexRuntimeWarningType,
  isContextCompactionProgressLabel,
  isMissingCheckpointBaselineActivity,
  stringSetsEqual,
  withProviderSequence,
  type DerivedWorkLogEntry,
  type ProviderHandoffInfo,
  type SubagentTaskEnd,
  type WorkLogBackgroundTask,
  type WorkLogBackgroundTaskOutcome,
  type WorkLogEntry,
  type WorkLogSubagentProgress,
} from "./workLogTypes";

const orderedActivitiesCache = new WeakMap<
  ReadonlyArray<OrchestrationThreadActivity>,
  ReadonlyArray<OrchestrationThreadActivity>
>();

function isActivityOrderStable(activities: ReadonlyArray<OrchestrationThreadActivity>): boolean {
  for (let index = 1; index < activities.length; index += 1) {
    if (compareActivitiesByOrder(activities[index - 1]!, activities[index]!) > 0) {
      return false;
    }
  }
  return true;
}

// Activity arrays are immutable store values; cache the order so chat startup does not sort the same array repeatedly.
export function orderedActivities(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): ReadonlyArray<OrchestrationThreadActivity> {
  const cached = orderedActivitiesCache.get(activities);
  if (cached) {
    return cached;
  }

  const ordered = isActivityOrderStable(activities)
    ? activities
    : activities.toSorted(compareActivitiesByOrder);
  orderedActivitiesCache.set(activities, ordered);
  return ordered;
}

function compareActivitiesByOrder(
  left: OrchestrationThreadActivity,
  right: OrchestrationThreadActivity,
): number {
  if (left.sequence !== undefined && right.sequence !== undefined) {
    if (left.sequence !== right.sequence) {
      return left.sequence - right.sequence;
    }
  } else if (left.sequence !== undefined) {
    return 1;
  } else if (right.sequence !== undefined) {
    return -1;
  }

  const createdAtComparison = compareCodeUnits(left.createdAt, right.createdAt);
  if (createdAtComparison !== 0) {
    return createdAtComparison;
  }

  const lifecycleRankComparison =
    compareActivityLifecycleRank(left.kind) - compareActivityLifecycleRank(right.kind);
  if (lifecycleRankComparison !== 0) {
    return lifecycleRankComparison;
  }

  // Compaction progress and terminal rows can share a millisecond and event ids are random, so rank the progress row first.
  if (left.kind === "context-compaction" && right.kind === "context-compaction") {
    const compactionRankComparison =
      contextCompactionOrderRank(left.summary) - contextCompactionOrderRank(right.summary);
    if (compactionRankComparison !== 0) {
      return compactionRankComparison;
    }
  }

  return left.id.localeCompare(right.id);
}

function contextCompactionOrderRank(summary: string): number {
  return isContextCompactionProgressLabel(summary) ? 0 : 1;
}

function compareActivityLifecycleRank(kind: string): number {
  if (kind.endsWith(".started") || kind === "tool.started") {
    return 0;
  }
  if (kind.endsWith(".progress") || kind.endsWith(".updated")) {
    return 1;
  }
  if (kind.endsWith(".completed") || kind.endsWith(".resolved")) {
    return 2;
  }
  return 1;
}

const PI_UNSUPPORTED_UI_WARNING = /^Pi extension UI API '[^']+' is not supported in Qooqi yet\.$/;
function isLogOnlyPiWarning(activity: OrchestrationThreadActivity): boolean {
  if (activity.kind !== "runtime.warning") return false;
  return PI_UNSUPPORTED_UI_WARNING.test(asTrimmedString(asRecord(activity.payload)?.message) ?? "");
}

interface CachedWorkLogDerivation {
  readonly latestTurnId: TurnId | undefined;
  readonly visibleTurnIds: ReadonlySet<TurnId | string> | undefined;
  readonly activeTurnId: TurnId | null | undefined;
  readonly activeTurnStartedAt: string | null | undefined;
  readonly latestTurnState: OrchestrationLatestTurnState | null | undefined;
  readonly latestTurnCompletedAt: string | null | undefined;
  readonly translate: typeof t;
  readonly keepMissingCheckpointNotices: boolean | undefined;
  readonly result: WorkLogEntry[];
}

const workLogDerivationCache = new WeakMap<
  ReadonlyArray<OrchestrationThreadActivity>,
  CachedWorkLogDerivation
>();

export function deriveWorkLogEntries(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  latestTurnId: TurnId | undefined,
  options: {
    visibleTurnIds?: ReadonlySet<TurnId | string>;
    activeTurnId?: TurnId | null;
    activeTurnStartedAt?: string | null;
    latestTurnState?: OrchestrationLatestTurnState | null;
    latestTurnCompletedAt?: string | null;
    translate?: typeof t;
    keepMissingCheckpointNotices?: boolean;
  } = {},
): WorkLogEntry[] {
  const translate = options.translate ?? t;
  const visibleTurnIds = options.visibleTurnIds;
  const cached = workLogDerivationCache.get(activities);
  if (
    cached &&
    cached.latestTurnId === latestTurnId &&
    cached.activeTurnId === options.activeTurnId &&
    cached.activeTurnStartedAt === options.activeTurnStartedAt &&
    cached.latestTurnState === options.latestTurnState &&
    cached.latestTurnCompletedAt === options.latestTurnCompletedAt &&
    cached.translate === translate &&
    cached.keepMissingCheckpointNotices === options.keepMissingCheckpointNotices &&
    stringSetsEqual(cached.visibleTurnIds, visibleTurnIds)
  ) {
    return cached.result;
  }
  const ordered = orderedActivities(activities);
  const keepMissingCheckpointNotices = options.keepMissingCheckpointNotices;
  const mappedEntries: DerivedWorkLogEntry[] = [];
  for (let index = 0; index < ordered.length; index += 1) {
    const activity = ordered[index]!;
    if (isLogOnlyPiWarning(activity)) continue;
    if (activity.kind === "runtime.warning") {
      const payload = asRecord(activity.payload);
      const message = asTrimmedString(payload?.message);
      if (payload?.nativeEventType === CODEX_STDERR_NATIVE_EVENT_TYPE) continue;
      const startup = asRecord(payload?.data);
      const server = asTrimmedString(startup?.name);
      if (
        startup?.status === "failed" &&
        server &&
        message?.startsWith(`MCP server "${server}" failed to start`)
      ) {
        continue;
      }
      if (
        activity.tone !== "error" &&
        payload?.willRetry !== true &&
        startup?.willRetry !== true &&
        payload?.nativeEventType !== "monitor_event" &&
        payload?.nativeEventType !== "background_tasks_changed" &&
        message
      ) {
        const diagnostic = classifyCodexStderr(message);
        if (!(diagnostic?.kind === "notice" && !diagnostic.mcpSubscriptionError)) {
          continue;
        }
      }
    }
    if (
      isLogOnlyClaudeWarning(activity) ||
      isTurnFailureActivity(activity) ||
      !shouldKeepActivityForWorkLog(activity, latestTurnId, visibleTurnIds) ||
      activity.kind === "task.started" ||
      activity.kind === "task.updated" ||
      activity.kind === "task.completed" ||
      isQuietTurnLifecycleActivity(activity) ||
      isQuietApprovalResolutionActivity(activity) ||
      activity.kind === "account.rate-limits.updated" ||
      (!keepMissingCheckpointNotices && isMissingCheckpointBaselineActivity(activity)) ||
      (activity.kind === "account.rate-limited" &&
        asRecord(activity.payload)?.status === "allowed_warning") ||
      activity.kind === "context-window.updated" ||
      activity.kind === "context-window.configured" ||
      activity.kind === FAST_MODE_STATE_ACTIVITY_KIND ||
      activity.kind === SECRET_RESOLVED_ACTIVITY_KIND ||
      activity.summary === "Checkpoint captured" ||
      activity.kind === STUDIO_OUTPUTS_ACTIVITY_KIND ||
      isPlanBoundaryToolActivity(activity)
    ) {
      continue;
    }
    mappedEntries.push(toDerivedWorkLogEntry(activity));
  }
  const entries = foldMatesCardResolutions(mappedEntries).filter(
    (entry) =>
      entry.activityKind !== INLINE_VISUAL_ACTIVITY_KIND || entry.inlineVisual !== undefined,
  );
  const userInputExchangeEntries = withUserInputExchanges(entries, ordered);
  // toolName and activityKind stay because the timeline picks icons from them; stripping toolName made those checks dead code.
  const grantedApprovals = grantedCommandApprovalActivityIds(ordered, options.activeTurnId);
  const declinedToolCalls = declinedApprovalToolCallKeys(ordered);
  const derived = reconcileSettledLiveActivities(
    collapseDerivedWorkLogEntries(userInputExchangeEntries),
    ordered,
    latestTurnId,
    options,
  )
    .filter((entry) => !isUninformativeCommandStartEntry(entry))
    .map((entry) => {
      const workEntry = toPublicWorkLogEntry(entry, translate);
      const linkedEntry = grantedApprovals?.has(entry.id)
        ? Object.assign({}, workEntry, { grantedCommandApproval: true as const })
        : workEntry;
      return declinedToolCalls
        ? withDeclinedApprovalOutcome(linkedEntry, declinedToolCalls)
        : linkedEntry;
    });
  const handoffFastModeNotices = deriveHandoffFastModeNotices(ordered, translate);
  if (handoffFastModeNotices.size > 0) {
    for (const [index, entry] of derived.entries()) {
      const notices = handoffFastModeNotices.get(entry.id);
      if (!entry.providerHandoff || !notices) continue;
      derived[index] = { ...entry, providerHandoff: { ...entry.providerHandoff, ...notices } };
    }
  }
  const secretStatuses = deriveSecretRequestStatuses(ordered);
  if (secretStatuses.size > 0) {
    for (const [index, entry] of derived.entries()) {
      const status = entry.secretRequest && secretStatuses.get(entry.secretRequest.requestId);
      if (!status) continue;
      derived[index] = { ...entry, secretRequest: { ...entry.secretRequest!, status } };
    }
  }
  const midTurnNotificationIds = deriveMidTurnNotificationIds(ordered);
  if (midTurnNotificationIds.size > 0) {
    for (const [index, entry] of derived.entries()) {
      if (!entry.monitorNotification || !midTurnNotificationIds.has(entry.id)) continue;
      derived[index] = {
        ...entry,
        monitorNotification: { ...entry.monitorNotification, midTurn: true },
      };
    }
  }
  const completions = deriveBackgroundTaskCompletionEntries(
    ordered,
    latestTurnId,
    visibleTurnIds,
    midTurnNotificationIds,
    translate,
  );
  const result = [
    ...withBackgroundTaskRows(withSubagentProgressOutcomes(derived, ordered), ordered, translate),
    ...completions,
    ...deriveTurnFailureEntries(ordered, translate),
  ];
  workLogDerivationCache.set(activities, {
    latestTurnId,
    visibleTurnIds,
    activeTurnId: options.activeTurnId,
    activeTurnStartedAt: options.activeTurnStartedAt,
    latestTurnState: options.latestTurnState,
    latestTurnCompletedAt: options.latestTurnCompletedAt,
    translate,
    keepMissingCheckpointNotices: options.keepMissingCheckpointNotices,
    result,
  });
  return result;
}

const SECRET_REQUEST_STATUSES: ReadonlySet<string> = new Set<SecretRequestStatus>([
  "saved",
  "declined",
  "cancelled",
  "timed_out",
]);

function deriveSecretRequestStatuses(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): Map<string, SecretRequestStatus> {
  const statuses = new Map<string, SecretRequestStatus>();
  for (const activity of activities) {
    if (activity.kind !== SECRET_RESOLVED_ACTIVITY_KIND) continue;
    const payload = asRecord(activity.payload);
    const requestId = asTrimmedString(payload?.requestId);
    const status = payload?.status;
    if (requestId && typeof status === "string" && SECRET_REQUEST_STATUSES.has(status)) {
      statuses.set(requestId, status as SecretRequestStatus);
    }
  }
  return statuses;
}

interface BackgroundTaskState extends WorkLogBackgroundTask {
  toolUseId: string | null;
  noticeActivityId: string | null;
}

function backgroundTaskOutcome(status: unknown): WorkLogBackgroundTaskOutcome | null {
  switch (typeof status === "string" ? status.trim().toLowerCase() : null) {
    case "completed":
      return "finished";
    case "failed":
    case "error":
      return "failed";
    case "stopped":
    case "killed":
    case "cancelled":
    case "interrupted":
      return "stopped";
    default:
      return null;
  }
}

function parseBackgroundTaskExitCode(detail: string | null): number | null {
  const match = detail ? /exit code (\d+)/i.exec(detail) : null;
  return match ? Number.parseInt(match[1]!, 10) : null;
}

function deriveBackgroundTaskStates(ordered: ReadonlyArray<OrchestrationThreadActivity>): {
  tasks: Map<string, BackgroundTaskState>;
  noticesAnnouncingSubagents: Set<string>;
} {
  const tasks = new Map<string, BackgroundTaskState>();
  const noticesAnnouncingSubagents = new Set<string>();
  const seenTaskIds = new Set<string>();
  const started = new Map<
    string,
    {
      toolUseId: string | null;
      taskType: string | null;
      description: string | null;
      startedAt: string;
    }
  >();
  const admit = (
    taskId: string,
    activity: OrchestrationThreadActivity,
    info: { taskType: string | null; description: string | null; noticeActivityId: string | null },
  ) => {
    const launch = started.get(taskId);
    const taskType = info.taskType ?? launch?.taskType ?? null;
    if (taskType === "monitor") return;
    if (taskType === "local_agent") {
      const provisional = tasks.get(taskId);
      if (provisional) {
        tasks.delete(taskId);
        seenTaskIds.delete(taskId);
      }
      const noticeActivityId = provisional?.noticeActivityId ?? info.noticeActivityId;
      if (noticeActivityId && !seenTaskIds.has(taskId)) {
        noticesAnnouncingSubagents.add(noticeActivityId);
        seenTaskIds.add(taskId);
      }
      return;
    }
    if (seenTaskIds.has(taskId)) return;
    seenTaskIds.add(taskId);
    tasks.set(taskId, {
      taskId,
      taskType,
      description: info.description ?? launch?.description ?? null,
      command: null,
      status: "running",
      startedAt: launch?.startedAt ?? activity.createdAt,
      completedAt: null,
      exitCode: null,
      toolUseId: launch?.toolUseId ?? null,
      noticeActivityId: info.noticeActivityId,
    });
  };
  for (const activity of ordered) {
    const payload = asRecord(activity.payload);
    if (
      activity.kind === "runtime.warning" &&
      payload?.nativeEventType === "background_tasks_changed"
    ) {
      const announced = asRecord(payload.data)?.tasks;
      if (!Array.isArray(announced)) continue;
      for (const task of announced) {
        const record = asRecord(task);
        const taskId = asTrimmedString(record?.task_id);
        if (!taskId) continue;
        admit(taskId, activity, {
          taskType: asTrimmedString(record?.task_type),
          description: asTrimmedString(record?.description),
          noticeActivityId: activity.id,
        });
      }
      continue;
    }
    const taskId = asTrimmedString(payload?.taskId);
    if (!taskId) continue;
    if (activity.kind === "task.started") {
      const launch = {
        toolUseId: asTrimmedString(payload?.toolUseId),
        taskType: asTrimmedString(payload?.taskType),
        description: asTrimmedString(payload?.detail),
        startedAt: activity.createdAt,
      };
      started.set(taskId, launch);
      const task = tasks.get(taskId);
      if (task) {
        if (launch.taskType === "local_agent") {
          admit(taskId, activity, {
            taskType: launch.taskType,
            description: null,
            noticeActivityId: null,
          });
          continue;
        }
        task.toolUseId ??= launch.toolUseId;
        task.description ??= asTrimmedString(payload?.detail);
      }
      continue;
    }
    if (activity.kind === "task.updated" && payload?.isBackgrounded === true) {
      admit(taskId, activity, {
        taskType: asTrimmedString(payload?.taskType),
        description: asTrimmedString(payload?.detail),
        noticeActivityId: null,
      });
    }
    const task = tasks.get(taskId);
    const reconcilesStop = payload?.reconcilesStop === true && task?.status === "stopped";
    const outcome = backgroundTaskOutcome(payload?.status);
    if (task && reconcilesStop && outcome && task.status !== outcome) {
      delete task.completionActivityId;
    }
    if (
      task &&
      activity.kind === "task.completed" &&
      outcome &&
      (task.status === "running" || task.status === outcome || reconcilesStop)
    ) {
      task.completionActivityId ??= activity.id;
    }
    if (!task || (task.status !== "running" && !reconcilesStop)) continue;
    if (reconcilesStop && activity.kind === "task.updated" && payload?.status === "running") {
      task.status = "running";
      task.completedAt = null;
      delete task.completionActivityId;
      task.exitCode = null;
      continue;
    }
    if (activity.kind === "task.updated" || activity.kind === "task.completed") {
      if (!outcome) continue;
      const detail = asTrimmedString(payload?.detail);
      task.status = outcome;
      task.completedAt = activity.createdAt;
      task.exitCode = parseBackgroundTaskExitCode(detail);
    }
  }
  return { tasks, noticesAnnouncingSubagents };
}

function hasBackgroundTaskActivity(ordered: ReadonlyArray<OrchestrationThreadActivity>): boolean {
  return ordered.some(
    (activity) =>
      (activity.kind === "runtime.warning" &&
        asRecord(activity.payload)?.nativeEventType === "background_tasks_changed") ||
      (activity.kind === "task.updated" && asRecord(activity.payload)?.isBackgrounded === true),
  );
}

export function deriveThreadBackgroundTasks(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): WorkLogBackgroundTask[] {
  const ordered = orderedActivities(activities);
  if (!hasBackgroundTaskActivity(ordered)) {
    return [];
  }
  const { tasks } = deriveBackgroundTaskStates(ordered);
  const launchToolUseIds = new Set<string>();
  for (const task of tasks.values()) {
    if (task.toolUseId) launchToolUseIds.add(task.toolUseId);
  }
  const commandByToolUseId = new Map<string, string>();
  if (launchToolUseIds.size > 0) {
    for (const activity of ordered) {
      const payload = asRecord(activity.payload);
      const toolCallId = extractToolCallId(payload);
      if (!toolCallId || !launchToolUseIds.has(toolCallId)) continue;
      const { command, rawCommand } = extractToolCommand(payload);
      const launchCommand = rawCommand ?? command;
      if (launchCommand) commandByToolUseId.set(toolCallId, launchCommand);
    }
  }
  return [...tasks.values()].map(({ toolUseId, noticeActivityId: _noticeActivityId, ...task }) => {
    task.command = (toolUseId ? commandByToolUseId.get(toolUseId) : undefined) ?? null;
    return task;
  });
}

function withBackgroundTaskRows<Entry extends WorkLogEntry>(
  entries: ReadonlyArray<Entry>,
  ordered: ReadonlyArray<OrchestrationThreadActivity>,
  translate: typeof t,
): ReadonlyArray<WorkLogEntry> {
  if (!hasBackgroundTaskActivity(ordered)) {
    return entries;
  }
  const { tasks, noticesAnnouncingSubagents } = deriveBackgroundTaskStates(ordered);
  if (tasks.size === 0) {
    return entries;
  }
  const launchEntryByToolUseId = new Map<string, Entry>();
  for (const entry of entries) {
    if (entry.toolCallId) launchEntryByToolUseId.set(entry.toolCallId, entry);
  }
  const taskByToolUseId = new Map<string, BackgroundTaskState>();
  const tasksByNoticeId = new Map<string, BackgroundTaskState[]>();
  for (const task of tasks.values()) {
    const launchEntry = task.toolUseId ? launchEntryByToolUseId.get(task.toolUseId) : undefined;
    if (launchEntry && task.toolUseId) {
      task.command = launchEntry.rawCommand ?? launchEntry.command ?? null;
      taskByToolUseId.set(task.toolUseId, task);
    } else if (task.noticeActivityId) {
      const noticeTasks = tasksByNoticeId.get(task.noticeActivityId) ?? [];
      noticeTasks.push(task);
      tasksByNoticeId.set(task.noticeActivityId, noticeTasks);
    }
  }
  const rowFor = (task: BackgroundTaskState, anchor: WorkLogEntry, id: string): WorkLogEntry => {
    const { toolUseId: _toolUseId, noticeActivityId: _noticeActivityId, ...backgroundTask } = task;
    return {
      id,
      createdAt: anchor.createdAt,
      ...(anchor.sequence !== undefined ? { sequence: anchor.sequence } : {}),
      ...(anchor.turnId ? { turnId: anchor.turnId } : {}),
      label: translate("chat:backgroundTask"),
      tone: "tool",
      ...(anchor.activityKind ? { activityKind: anchor.activityKind } : {}),
      backgroundTask,
    };
  };
  const rows: WorkLogEntry[] = [];
  for (const entry of entries) {
    const launchedTask = entry.toolCallId ? taskByToolUseId.get(entry.toolCallId) : undefined;
    if (launchedTask) {
      rows.push(rowFor(launchedTask, entry, entry.id));
      continue;
    }
    if (entry.nativeEventType === "background_tasks_changed") {
      for (const task of tasksByNoticeId.get(entry.id) ?? []) {
        rows.push(rowFor(task, entry, `${entry.id}:${task.taskId}`));
      }
      if (noticesAnnouncingSubagents.has(entry.id)) {
        rows.push(entry);
      }
      continue;
    }
    rows.push(entry);
  }
  return rows;
}

function subagentOutcomeFromStatus(
  status: string | null | undefined,
): "completed" | "failed" | "stopped" | undefined {
  switch (status?.trim().toLowerCase()) {
    case "completed":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "stopped":
    case "interrupted":
    case "cancelled":
    case "killed":
      return "stopped";
    default:
      return undefined;
  }
}

// Older hosts stored Claude warnings the adapter now only logs; history follows the live policy.
function isLogOnlyClaudeWarning(activity: OrchestrationThreadActivity): boolean {
  if (activity.kind !== "runtime.warning" || activity.tone === "error") return false;
  const payload = asRecord(activity.payload);
  const message = asTrimmedString(payload?.message) ?? "";
  if (message.startsWith("Unhandled Claude ")) {
    return !/^Unhandled Claude system message subtype '(mirror_error|instruction_size_warning|session_writes_lost|file_attachments_missing)'\.$/.test(
      message,
    );
  }
  if (message.startsWith("Claude reported ") && message.includes("outside cache in one request")) {
    return true;
  }
  const detail = asRecord(payload?.data) ?? asRecord(payload?.detail);
  if (detail?.subtype !== "api_retry" || detail.type !== "system") return false;
  const attempt = typeof detail.attempt === "number" ? detail.attempt : 0;
  const maxRetries = typeof detail.max_retries === "number" ? detail.max_retries : 0;
  return detail.error !== "rate_limit" && attempt < Math.min(3, maxRetries);
}

/** A background subagent's thread ends its first turn at launch, so the parent's task completions are its only reliable end. */
export function deriveSubagentTaskEnds(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): ReadonlyMap<string, SubagentTaskEnd> {
  const ends = new Map<string, SubagentTaskEnd>();
  const resumed = new Set<string>();
  const openToolUseIdByTaskId = new Map<string, string>();
  for (const activity of activities) {
    const payload = asRecord(activity.payload);
    const taskId = asTrimmedString(payload?.taskId);
    const ownToolUseId = asTrimmedString(payload?.toolUseId);
    if (activity.kind === "task.started" && taskId) {
      if (ownToolUseId) openToolUseIdByTaskId.set(taskId, ownToolUseId);
      else openToolUseIdByTaskId.delete(taskId);
    }
    if (activity.kind === "task.started" && ownToolUseId && ends.has(ownToolUseId)) {
      resumed.add(ownToolUseId);
    }
    if (
      activity.kind === "task.updated" &&
      payload?.reconcilesStop === true &&
      payload.status === "running" &&
      ownToolUseId
    ) {
      const stopped = ends.get(ownToolUseId);
      if (stopped?.outcome === "stopped") {
        // Explicit native replay retracts only the provisional stop, keeping earlier invocations and the eventual completion's correlation.
        if (stopped.previous) ends.set(ownToolUseId, stopped.previous);
        else ends.delete(ownToolUseId);
        resumed.add(ownToolUseId);
        if (taskId) openToolUseIdByTaskId.set(taskId, ownToolUseId);
      }
    }
    if (activity.kind !== "task.completed") continue;
    const toolUseId = ownToolUseId ?? (taskId ? openToolUseIdByTaskId.get(taskId) : undefined);
    if (taskId) openToolUseIdByTaskId.delete(taskId);
    const outcome = subagentOutcomeFromStatus(asTrimmedString(payload?.status));
    if (toolUseId && outcome) {
      const previous = resumed.has(toolUseId) ? ends.get(toolUseId) : ends.get(toolUseId)?.previous;
      ends.set(toolUseId, {
        outcome,
        endedAt: activity.createdAt,
        ...(previous ? { previous } : {}),
      });
      resumed.delete(toolUseId);
    }
  }
  return ends;
}

// A resumed task reuses its tool id but a task.started after settlement opens a new scope; background progress can span turns.
function withSubagentProgressOutcomes<Entry extends WorkLogEntry>(
  entries: ReadonlyArray<Entry>,
  ordered: ReadonlyArray<OrchestrationThreadActivity>,
): ReadonlyArray<Entry> {
  if (!entries.some((entry) => entry.subagentProgress !== undefined)) {
    return entries;
  }
  type Invocation = { id?: string; outcome?: WorkLogSubagentProgress["outcome"] };
  const invocationByToolUseId = new Map<string, Invocation>();
  const invocationByProgressId = new Map<string, Invocation>();
  const currentInvocation = (toolUseId: string): Invocation => {
    let invocation = invocationByToolUseId.get(toolUseId);
    if (!invocation) {
      invocation = {};
      invocationByToolUseId.set(toolUseId, invocation);
    }
    return invocation;
  };
  for (const activity of ordered) {
    const payload = asRecord(activity.payload);
    if (activity.kind === "task.started") {
      const toolUseId = asTrimmedString(payload?.toolUseId);
      if (toolUseId && invocationByToolUseId.get(toolUseId)?.outcome !== undefined) {
        invocationByToolUseId.set(toolUseId, {});
      }
      continue;
    }
    if (activity.kind === "task.progress") {
      const toolUseId = asTrimmedString(payload?.toolUseId);
      if (toolUseId) {
        const invocation = currentInvocation(toolUseId);
        invocation.id ??= activity.id;
        invocationByProgressId.set(activity.id, invocation);
      }
      continue;
    }
    if (activity.kind === "task.completed") {
      const toolUseId = asTrimmedString(payload?.toolUseId);
      const outcome = subagentOutcomeFromStatus(asTrimmedString(payload?.status));
      if (toolUseId && outcome) currentInvocation(toolUseId).outcome = outcome;
      continue;
    }
    if (
      (activity.kind === "tool.updated" || activity.kind === "tool.completed") &&
      extractWorkLogItemType(payload) === "collab_agent_tool_call"
    ) {
      for (const [threadId, state] of Object.entries(
        decodeSubagentAgentStates(collabPayloadItem(payload)),
      )) {
        const outcome = subagentOutcomeFromStatus(state.status);
        if (outcome) currentInvocation(threadId).outcome = outcome;
      }
    }
  }
  return entries.map((entry) => {
    const invocation = entry.subagentProgress ? invocationByProgressId.get(entry.id) : undefined;
    return invocation && entry.subagentProgress
      ? {
          ...entry,
          subagentProgress: {
            ...entry.subagentProgress,
            invocationId: invocation.id ?? entry.id,
            ...(invocation.outcome ? { outcome: invocation.outcome } : {}),
          },
        }
      : entry;
  });
}

function deriveHandoffFastModeNotices(
  ordered: ReadonlyArray<OrchestrationThreadActivity>,
  translate: typeof t,
): ReadonlyMap<string, Pick<ProviderHandoffInfo, "sourceFastModeNotice" | "targetFastModeNotice">> {
  const notices = new Map<
    string,
    Pick<ProviderHandoffInfo, "sourceFastModeNotice" | "targetFastModeNotice">
  >();
  let sessionNotice: FastModeNotice | null = null;
  let openHandoffId: string | null = null;
  for (const activity of ordered) {
    if (activity.kind === FAST_MODE_STATE_ACTIVITY_KIND) {
      sessionNotice = fastModeNoticeFromActivity(activity, translate);
      if (openHandoffId !== null) {
        notices.set(openHandoffId, {
          ...notices.get(openHandoffId),
          targetFastModeNotice: sessionNotice,
        });
      }
      continue;
    }
    if (activity.kind === PROVIDER_HANDOFF_FAILED_ACTIVITY_KIND) {
      if (sessionNotice) notices.set(activity.id, { sourceFastModeNotice: sessionNotice });
      continue;
    }
    if (activity.kind === PROVIDER_HANDOFF_ACTIVITY_KIND) {
      if (sessionNotice) notices.set(activity.id, { sourceFastModeNotice: sessionNotice });
      openHandoffId = activity.id;
      sessionNotice = null;
    }
  }
  return notices;
}

function isTurnFailureActivity(activity: OrchestrationThreadActivity): boolean {
  return (
    activity.turnId !== null &&
    (activity.kind === "runtime.error" ||
      (activity.kind === "turn.completed" &&
        (asRecord(activity.payload)?.state === "failed" || activity.tone === "error")))
  );
}

// Claude reports `rate_limit`; Codex reports its quota variants by name.
const USAGE_LIMIT_ERROR_CODES: ReadonlySet<string> = new Set([
  "rate_limit",
  "usageLimitExceeded",
  "rateLimitExceeded",
]);

function deriveTurnFailureEntries(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  translate: typeof t,
): WorkLogEntry[] {
  const terminalStates = new Map<string, unknown>();
  for (const activity of activities) {
    if (
      activity.turnId &&
      (activity.kind === "turn.completed" || activity.kind === "turn.aborted")
    ) {
      terminalStates.set(
        activity.turnId,
        activity.kind === "turn.aborted" ? "interrupted" : asRecord(activity.payload)?.state,
      );
    }
  }
  const failures = new Map<string, WorkLogEntry>();
  for (const activity of activities) {
    if (!isTurnFailureActivity(activity)) continue;
    const payload = asRecord(activity.payload);
    const terminalState = activity.turnId ? terminalStates.get(activity.turnId) : undefined;
    if (
      terminalState === "completed" ||
      terminalState === "cancelled" ||
      terminalState === "interrupted"
    )
      continue;
    const id = activity.turnId ? `turn-failure:${activity.turnId}` : activity.id;
    const previous = failures.get(id);
    const cause =
      asTrimmedString(payload?.errorMessage) ??
      asTrimmedString(payload?.message) ??
      previous?.turnFailure?.cause ??
      "The provider reported an error.";
    const errorCode = asTrimmedString(payload?.errorCode) ?? previous?.turnFailure?.errorCode;
    const provider = asTrimmedString(payload?.provider) ?? previous?.turnFailure?.provider;
    const overloaded =
      errorCode === "server_overloaded" || /selected model is at capacity/i.test(cause);
    const loginExpired = errorCode === "login_expired";
    const message = overloaded
      ? translate("chat:theTaskWasInterruptedBecauseTheModelIsAt")
      : loginExpired
        ? translate("chat:runClaudeAuthLoginThenRetry")
        : translate("chat:theTaskWasInterruptedByAProviderErrorWork", {
            value0:
              asTrimmedString(payload?.errorMessage) ??
              asTrimmedString(payload?.message) ??
              previous?.turnFailure?.cause ??
              translate("chat:theProviderReportedAnError"),
          });
    failures.set(id, {
      id,
      createdAt: previous?.createdAt ?? activity.createdAt,
      ...(previous?.sequence !== undefined
        ? { sequence: previous.sequence }
        : withProviderSequence(activity)),
      ...(activity.turnId ? { turnId: activity.turnId } : {}),
      tone: "error",
      label: translate(loginExpired ? "chat:claudeLoginExpired" : "chat:taskInterrupted"),
      activityKind: activity.kind,
      turnFailure: {
        cause,
        message,
        ...(errorCode ? { errorCode } : {}),
        ...(provider ? { provider } : {}),
        ...(errorCode && USAGE_LIMIT_ERROR_CODES.has(errorCode) ? { usageLimit: true } : {}),
        ...(loginExpired ? { loginExpired: true } : {}),
      },
    });
  }
  return [...failures.values()];
}

// A completion arriving while its turn is already working is a status update, not a wake-up that starts a new response.
function deriveMidTurnNotificationIds(
  ordered: ReadonlyArray<OrchestrationThreadActivity>,
): Set<string> {
  const workingTurnIds = new Set<string>();
  const taskLaunchCallIds = new Set<string>();
  const ids = new Set<string>();
  for (const activity of ordered) {
    const payload = asRecord(activity.payload);
    if (
      activity.kind === "task.started" ||
      activity.kind === "task.updated" ||
      activity.kind === "task.completed"
    ) {
      const launchCallId = asTrimmedString(payload?.toolUseId);
      if (launchCallId) taskLaunchCallIds.add(launchCallId);
    }
    const turnId = activity.turnId;
    if (!turnId) continue;
    if (activity.kind === "turn.completed" || activity.kind === "turn.aborted") {
      workingTurnIds.delete(turnId);
    } else if (activity.kind.startsWith("tool.")) {
      // The call that launched a task settles with the task, which can be long after its turn ended.
      const callId = extractToolCallId(payload);
      if (!callId || !taskLaunchCallIds.has(callId)) workingTurnIds.add(turnId);
    } else if (activity.kind.startsWith("approval.") || activity.kind === "task.started") {
      workingTurnIds.add(turnId);
    } else if (
      workingTurnIds.has(turnId) &&
      (activity.kind === "task.completed" ||
        (activity.kind === "runtime.warning" && payload?.nativeEventType === "monitor_event"))
    ) {
      ids.add(activity.id);
    }
  }
  return ids;
}

// Completions of announced tasks belong to the launching turn, since they can arrive after the user started another turn.
function deriveBackgroundTaskCompletionEntries(
  ordered: ReadonlyArray<OrchestrationThreadActivity>,
  latestTurnId: TurnId | undefined,
  visibleTurnIds: ReadonlySet<TurnId | string> | undefined,
  midTurnNotificationIds: ReadonlySet<string>,
  translate: typeof t,
): WorkLogEntry[] {
  const backgroundTasks = new Map<
    string,
    { taskType: string | null; description: string | null; turnId: TurnId | null }
  >();
  const completions: WorkLogEntry[] = [];
  for (const activity of ordered) {
    const payload = asRecord(activity.payload);
    if (
      activity.kind === "runtime.warning" &&
      payload?.nativeEventType === "background_tasks_changed"
    ) {
      if (!shouldKeepActivityForWorkLog(activity, latestTurnId, visibleTurnIds)) continue;
      const tasks = asRecord(payload.data)?.tasks;
      if (!Array.isArray(tasks)) continue;
      for (const task of tasks) {
        const record = asRecord(task);
        if (typeof record?.task_id !== "string") continue;
        backgroundTasks.set(record.task_id, {
          taskType: typeof record.task_type === "string" ? record.task_type : null,
          description: typeof record.description === "string" ? record.description : null,
          turnId: activity.turnId,
        });
      }
      continue;
    }
    if (activity.kind !== "task.completed" || typeof payload?.taskId !== "string") continue;
    const launched = backgroundTasks.get(payload.taskId);
    if (!launched) continue;
    backgroundTasks.delete(payload.taskId);
    if (midTurnNotificationIds.has(activity.id)) continue;
    const { turnId: launchTurnId, ...task } = launched;
    const turnId = launchTurnId ?? activity.turnId;
    const outcomeKeys =
      task.taskType === "local_agent"
        ? {
            finished: "common:subagentFinished",
            failed: "common:subagentFailed",
            stopped: "common:subagentStopped",
          }
        : {
            finished: "common:backgroundTaskFinished",
            failed: "common:backgroundTaskFailed",
            stopped: "common:backgroundTaskStopped",
          };
    const outcome =
      payload.status === "failed"
        ? "failed"
        : payload.status === "stopped"
          ? "stopped"
          : "finished";
    completions.push({
      id: activity.id,
      createdAt: activity.createdAt,
      ...withProviderSequence(activity),
      ...(turnId ? { turnId } : {}),
      label: task.description
        ? translate("common:symbol8", {
            value0: translate(outcomeKeys[outcome]),
            value1: task.description,
          })
        : translate(outcomeKeys[outcome]),
      tone: payload.status === "failed" ? "error" : "info",
      activityKind: activity.kind,
      backgroundTaskCompletion: { taskId: payload.taskId, ...task, outcome },
    });
  }
  return completions;
}

function shouldKeepActivityForWorkLog(
  activity: OrchestrationThreadActivity,
  latestTurnId: TurnId | undefined,
  visibleTurnIds: ReadonlySet<TurnId | string> | undefined,
): boolean {
  if (
    activity.kind === PROVIDER_CONTEXT_LIFECYCLE_ACTIVITY_KIND ||
    activity.kind === PROVIDER_HANDOFF_ACTIVITY_KIND ||
    activity.kind === PROVIDER_HANDOFF_FAILED_ACTIVITY_KIND
  ) {
    return true;
  }

  if (
    activity.kind === "pull-request.auto-fix.paused" ||
    activity.kind === "pull-request.auto-fix.stopped"
  )
    return true;

  // Authentication can start or finish outside a turn, so keep its latest state visible.
  if (activity.kind === "auth.status") return true;

  // A rejected child steer starts no provider turn, but its user message still needs delivery feedback.
  if (
    activity.kind === "provider.turn.start.failed" &&
    asTrimmedString(asRecord(activity.payload)?.messageId)
  ) {
    return true;
  }

  // Codex Guardian and hook warnings carry no provider turn id.
  if (
    activity.kind === "runtime.warning" &&
    activity.turnId === null &&
    isCodexRuntimeWarningType(asRecord(activity.payload)?.nativeEventType)
  )
    return true;

  if (activity.kind === "context-compaction" && activity.turnId === null) {
    return true;
  }

  // Automation milestones are thread-scoped with no turn id; keep them so the card survives turn-stamped messages.
  if (
    activity.kind === "automation.created" ||
    activity.kind === "mcp.connector.proposed" ||
    activity.kind === SWARM_PROPOSED_ACTIVITY_KIND
  ) {
    return true;
  }

  if (activity.kind === "subagent.materialization.capped") {
    return true;
  }

  if (
    activity.kind === CHECKPOINT_REVERT_FAILED_ACTIVITY_KIND ||
    activity.kind === "checkpoint.baseline.skipped"
  ) {
    return true;
  }

  // A computer-control denial is the only actionable feedback for a rejected desktop call; turn filtering must not hide it.
  if (activity.kind === COMPUTER_SETUP_REQUIRED_ACTIVITY_KIND) {
    return true;
  }
  if (activity.kind === COMPUTER_CONTROL_DENIED_ACTIVITY_KIND) {
    return true;
  }

  if (activity.kind === MATE_REPORT_ACTIVITY_KIND) return false;

  // QooMate cards are posted server-side with no turn id; a rule's approval line is the only trace of that answer.
  if (activity.kind.startsWith("mates.") || activity.kind === MATE_RULE_ALLOWED_ACTIVITY_KIND) {
    return true;
  }

  // Monitor rows are posted with no turn id and a coordinator conversation is all turns, so the filter would hide them.
  if (
    activity.kind === "qooqi.worker.settled" ||
    activity.kind === "qooqi.worker.stuck" ||
    activity.kind === "qooqi.worker.needs-you" ||
    activity.kind === "qooqi.workers.settled"
  ) {
    return true;
  }

  // With no turn-stamped assistant messages (providers without turn ids), fall back to the latest-turn filter.
  if (visibleTurnIds && visibleTurnIds.size > 0) {
    return activity.turnId !== null && visibleTurnIds.has(activity.turnId);
  }

  return latestTurnId ? activity.turnId === latestTurnId : true;
}

function isQuietTurnLifecycleActivity(activity: OrchestrationThreadActivity): boolean {
  if (activity.kind === "turn.started" || activity.kind === "turn.stop-requested") {
    return true;
  }
  if (activity.kind !== "turn.completed" && activity.kind !== "turn.aborted") {
    return false;
  }
  return activity.tone !== "error";
}

function isQuietApprovalResolutionActivity(activity: OrchestrationThreadActivity): boolean {
  if (activity.kind !== "approval.resolved" || activity.tone === "error") {
    return false;
  }
  // Computer and Device consent stays in the log, including clipboard consent, which has no task scope.
  const payload = asRecord(activity.payload);
  return (
    payload?.decision === "accept" &&
    payload.approvalScope === undefined &&
    computerToolName(extractToolName(payload)) === null
  );
}

function isUninformativeCommandStartEntry(entry: DerivedWorkLogEntry): boolean {
  return entry.activityKind === "tool.started" && entry.suppressStandaloneCommandStart === true;
}

function isPlanBoundaryToolActivity(activity: OrchestrationThreadActivity): boolean {
  if (activity.kind !== "tool.updated" && activity.kind !== "tool.completed") {
    return false;
  }

  const payload =
    activity.payload && typeof activity.payload === "object"
      ? (activity.payload as Record<string, unknown>)
      : null;
  return (
    typeof payload?.detail === "string" &&
    toolArgumentSummaryToolName(payload.detail) === "ExitPlanMode"
  );
}
