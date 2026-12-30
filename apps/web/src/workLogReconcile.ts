import {
  MateCardOutcome,
  type OrchestrationLatestTurnState,
  type OrchestrationThreadActivity,
  type TurnId,
  type UserInputQuestion,
} from "@qooqi/contracts";
import { pendingRequestInstanceKey } from "@qooqi/shared/threadSummary";
import { Option, Schema } from "effect";

import { mergeWorkLogToolDetails } from "./lib/toolCallDetails";
import {
  isGenericToolTitle,
  normalizeCompactToolLabel,
  normalizeToolTextForComparison,
} from "./lib/toolCallLabel";
import { parseUserInputQuestions } from "./workLogExtractors";
import { extractWorkLogRequestKind } from "./workLogToolExtractors";
import {
  asRecord,
  asTrimmedString,
  isContextCompactionProgressLabel,
  isInProgressLiveActivityState,
  isRenderableToolLifecycleActivity,
  type DerivedWorkLogEntry,
  type MatesCardAnswer,
  type WorkLogEntry,
  type WorkLogLiveActivity,
  type WorkLogLiveActivityState,
  type WorkLogMatesNotice,
} from "./workLogTypes";

const decodeCardOutcome = Schema.decodeUnknownOption(MateCardOutcome);

export function foldMatesCardResolutions<T extends { matesNotice?: WorkLogMatesNotice }>(
  entries: T[],
): T[] {
  const resolutions = new Map<string, MatesCardAnswer>();
  for (const entry of entries) {
    const notice = entry.matesNotice;
    if (notice?.kind !== "mates.card.resolved") continue;
    const payload = asRecord(notice.payload);
    const cardId = asTrimmedString(payload?.cardId);
    const optionId = asTrimmedString(payload?.optionId);
    if (cardId && optionId) {
      const outcome = Option.getOrUndefined(decodeCardOutcome(payload?.outcome));
      resolutions.set(cardId, {
        optionId,
        label: asTrimmedString(payload?.label) ?? optionId,
        ...(outcome ? { outcome } : {}),
      });
    }
  }
  if (resolutions.size === 0) {
    return entries.filter((entry) => entry.matesNotice?.kind !== "mates.card.resolved");
  }
  return entries.flatMap((entry) => {
    const notice = entry.matesNotice;
    if (notice?.kind === "mates.card.resolved") return [];
    if (notice?.kind !== "mates.card") return [entry];
    const cardId = asTrimmedString(asRecord(notice.payload)?.id);
    const resolution = cardId ? resolutions.get(cardId) : undefined;
    return [resolution ? { ...entry, matesNotice: { ...notice, resolution } } : entry];
  });
}

export function grantedCommandApprovalActivityIds(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  activeTurnId: TurnId | null | undefined,
): ReadonlySet<string> | undefined {
  if (!activeTurnId) return undefined;
  const openRequests = new Map<string, string>();
  const granted = new Set<string>();
  for (const activity of activities) {
    if (
      activity.turnId !== activeTurnId ||
      (activity.kind !== "approval.requested" && activity.kind !== "approval.resolved")
    ) {
      continue;
    }
    const payload = asRecord(activity.payload);
    const requestId = asTrimmedString(payload?.requestId);
    if (!requestId || extractWorkLogRequestKind(payload) !== "command") continue;
    const key = pendingRequestInstanceKey(
      requestId,
      asTrimmedString(payload?.lifecycleGeneration) ?? undefined,
    );
    if (activity.kind === "approval.requested") {
      openRequests.set(key, activity.id);
      continue;
    }
    const requestedId = openRequests.get(key);
    openRequests.delete(key);
    if (
      requestedId &&
      activity.tone !== "error" &&
      (payload?.decision === "accept" || payload?.decision === "acceptForSession")
    ) {
      granted.add(requestedId);
      granted.add(activity.id);
    }
  }
  return granted;
}

function declinedToolCallKey(turnId: string | null | undefined, toolCallId: string): string {
  return `${turnId ?? ""}\u001f${toolCallId}`;
}

export function declinedApprovalToolCallKeys(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): ReadonlySet<string> | undefined {
  const requestedToolCallIds = new Map<string, string>();
  let declined: Set<string> | undefined;
  for (const activity of activities) {
    if (activity.kind !== "approval.requested" && activity.kind !== "approval.resolved") {
      continue;
    }
    const payload = asRecord(activity.payload);
    const requestId = asTrimmedString(payload?.requestId);
    const key = requestId
      ? pendingRequestInstanceKey(
          requestId,
          asTrimmedString(payload?.lifecycleGeneration) ?? undefined,
        )
      : null;
    const ownToolCallId = asTrimmedString(payload?.toolCallId);
    if (activity.kind === "approval.requested") {
      if (key && ownToolCallId) requestedToolCallIds.set(key, ownToolCallId);
      continue;
    }
    const toolCallId = ownToolCallId ?? (key ? requestedToolCallIds.get(key) : undefined);
    if (!toolCallId || activity.tone === "error" || payload?.decision !== "decline") continue;
    declined ??= new Set();
    declined.add(declinedToolCallKey(activity.turnId, toolCallId));
  }
  return declined;
}

// ACP agents report a declined call as failed though it never ran, so show Declined rather than Ran, Failed.
export function withDeclinedApprovalOutcome(
  entry: WorkLogEntry,
  declinedToolCalls: ReadonlySet<string>,
): WorkLogEntry {
  if (
    !entry.toolCallId ||
    (entry.toolStatus !== "failed" && entry.toolStatus !== "cancelled") ||
    !declinedToolCalls.has(declinedToolCallKey(entry.turnId, entry.toolCallId))
  ) {
    return entry;
  }
  return {
    ...entry,
    toolStatus: "cancelled",
    toolDeclined: true,
    ...(entry.liveActivity?.state === "failed"
      ? { liveActivity: { ...entry.liveActivity, state: "cancelled" as const } }
      : {}),
  };
}

function formatUserInputAnswer(
  answers: Record<string, unknown> | null,
  question: UserInputQuestion,
): string | null {
  const value = answers?.[question.id] ?? answers?.[question.question];
  if (value == null && question.customAnswerId) {
    const custom = answers?.[question.customAnswerId];
    if (typeof custom === "string") return custom.trim() || null;
  }
  const parts =
    typeof value === "string"
      ? [value]
      : Array.isArray(value)
        ? value
        : Array.isArray(asRecord(value)?.answers)
          ? (asRecord(value)!.answers as unknown[])
          : [];
  const text = parts
    .filter((part): part is string => typeof part === "string")
    .map((part) => (question.options.find((option) => option.value === part)?.label ?? part).trim())
    .filter((part) => part.length > 0)
    .join(", ");
  return text.length > 0 ? text : null;
}

const userInputExchangeEntryCache = new WeakMap<
  DerivedWorkLogEntry,
  { request: OrchestrationThreadActivity; entry: DerivedWorkLogEntry }
>();

// Replay requests in order so a reused id cannot pair an old answer with a newer question.
export function withUserInputExchanges(
  entries: DerivedWorkLogEntry[],
  ordered: ReadonlyArray<OrchestrationThreadActivity>,
): DerivedWorkLogEntry[] {
  if (!entries.some((entry) => entry.activityKind === "user-input.resolved")) return entries;
  const openRequests = new Map<
    string,
    { request: OrchestrationThreadActivity; questions: ReadonlyArray<UserInputQuestion> }
  >();
  const pairsByResolvedId = new Map<
    string,
    {
      request: OrchestrationThreadActivity;
      questions: ReadonlyArray<UserInputQuestion>;
      answers: Record<string, unknown> | null;
    }
  >();
  for (const activity of ordered) {
    if (activity.kind !== "user-input.requested" && activity.kind !== "user-input.resolved") {
      continue;
    }
    const payload = asRecord(activity.payload);
    const requestId = typeof payload?.requestId === "string" ? payload.requestId : null;
    if (!requestId) continue;
    const generation =
      typeof payload?.lifecycleGeneration === "string" && payload.lifecycleGeneration.length > 0
        ? payload.lifecycleGeneration
        : undefined;
    const key = pendingRequestInstanceKey(requestId, generation);
    if (activity.kind === "user-input.requested") {
      const questions = parseUserInputQuestions(payload);
      openRequests.delete(key);
      if (questions) openRequests.set(key, { request: activity, questions });
    } else {
      const pending = openRequests.get(key);
      if (pending) {
        pairsByResolvedId.set(activity.id, { ...pending, answers: asRecord(payload?.answers) });
        openRequests.delete(key);
      }
    }
  }
  const answeredActivityIds = new Set<string>();
  const withExchanges = entries.map((entry) => {
    if (entry.activityKind !== "user-input.resolved") return entry;
    const pair = pairsByResolvedId.get(entry.id);
    if (!pair) return entry;
    answeredActivityIds.add(pair.request.id);
    const cached = userInputExchangeEntryCache.get(entry);
    if (cached?.request === pair.request) return cached.entry;
    const exchangeEntry: DerivedWorkLogEntry = {
      ...entry,
      userInputExchange: pair.questions.map((question) => ({
        id: question.id,
        header: question.header,
        question: question.question,
        options: question.options.map((option) => option.label),
        answer: formatUserInputAnswer(pair.answers, question),
      })),
    };
    userInputExchangeEntryCache.set(entry, { request: pair.request, entry: exchangeEntry });
    return exchangeEntry;
  });
  return withExchanges.filter((entry) => !answeredActivityIds.has(entry.id));
}

export function collapseDerivedWorkLogEntries(
  entries: ReadonlyArray<DerivedWorkLogEntry>,
): DerivedWorkLogEntry[] {
  const collapsed: DerivedWorkLogEntry[] = [];
  const stableToolIndexByKey = new Map<string, number>();
  // Older servers put the observation sequence in recovery ids and persisted one repair repeatedly; hide only exact repeats.
  const seenRuntimeReconciliationKeys = new Set<string>();
  const snapshotIndexByKey = new Map<string, number>();
  for (const entry of entries) {
    const runtimeReconciliationKey = entry.collapseKey?.startsWith("provider-runtime-reconcile:")
      ? entry.collapseKey
      : undefined;
    if (runtimeReconciliationKey !== undefined) {
      if (seenRuntimeReconciliationKeys.has(runtimeReconciliationKey)) {
        continue;
      }
      seenRuntimeReconciliationKeys.add(runtimeReconciliationKey);
    }
    const snapshotKey =
      entry.collapseKey?.startsWith("taskList:") || entry.collapseKey?.startsWith("auth:")
        ? entry.collapseKey
        : undefined;
    if (snapshotKey !== undefined) {
      const existingIndex = snapshotIndexByKey.get(snapshotKey);
      if (existingIndex !== undefined) {
        collapsed[existingIndex] = mergeSnapshotEntries(collapsed[existingIndex]!, entry);
        continue;
      }
      snapshotIndexByKey.set(snapshotKey, collapsed.length);
      collapsed.push(entry);
      continue;
    }
    const previous = collapsed.at(-1);
    if (previous && shouldCollapseRuntimeWarningEntries(previous, entry)) {
      collapsed[collapsed.length - 1] = mergeRuntimeWarningEntries(previous, entry);
      continue;
    }
    if (previous && shouldCollapseContextCompactionEntries(previous, entry)) {
      collapsed[collapsed.length - 1] = mergeDerivedWorkLogEntries(previous, entry);
      continue;
    }
    const stableToolKey =
      entry.collapseKey?.startsWith("tool:") &&
      isRenderableToolLifecycleActivity(entry.activityKind)
        ? entry.collapseKey
        : undefined;
    if (stableToolKey !== undefined) {
      const existingIndex = stableToolIndexByKey.get(stableToolKey);
      if (existingIndex !== undefined) {
        collapsed[existingIndex] = mergeDerivedWorkLogEntries(collapsed[existingIndex]!, entry);
        continue;
      }
    }
    if (previous && shouldCollapseToolLifecycleEntries(previous, entry)) {
      collapsed[collapsed.length - 1] = mergeDerivedWorkLogEntries(previous, entry);
      if (stableToolKey !== undefined) {
        stableToolIndexByKey.set(stableToolKey, collapsed.length - 1);
      }
      continue;
    }
    collapsed.push(entry);
    if (stableToolKey !== undefined) {
      stableToolIndexByKey.set(stableToolKey, collapsed.length - 1);
    }
  }
  return collapsed;
}

function shouldCollapseRuntimeWarningEntries(
  previous: DerivedWorkLogEntry,
  next: DerivedWorkLogEntry,
): boolean {
  if (previous.activityKind !== "runtime.warning" || next.activityKind !== "runtime.warning") {
    return false;
  }
  if (previous.turnId !== next.turnId) {
    return false;
  }
  return (
    normalizeToolTextForComparison(previous.label) === normalizeToolTextForComparison(next.label) &&
    normalizeToolTextForComparison(
      previous.runtimeWarningMessage ?? previous.detail ?? previous.preview ?? "",
    ) ===
      normalizeToolTextForComparison(
        next.runtimeWarningMessage ?? next.detail ?? next.preview ?? "",
      )
  );
}

function mergeRuntimeWarningEntries(
  previous: DerivedWorkLogEntry,
  next: DerivedWorkLogEntry,
): DerivedWorkLogEntry {
  const repeatCount = (previous.runtimeWarningRepeatCount ?? 1) + 1;
  const runtimeWarningMessage =
    next.runtimeWarningMessage ??
    previous.runtimeWarningMessage ??
    next.detail ??
    next.preview ??
    previous.detail ??
    previous.preview;
  const repeatPreview = runtimeWarningMessage
    ? `${repeatCount} notices - ${runtimeWarningMessage}`
    : `${repeatCount} notices`;
  return {
    ...previous,
    ...next,
    id: previous.id,
    createdAt: previous.createdAt,
    ...(previous.sequence !== undefined ? { sequence: previous.sequence } : {}),
    runtimeWarningRepeatCount: repeatCount,
    ...(runtimeWarningMessage ? { runtimeWarningMessage } : {}),
    detail: repeatPreview,
    preview: repeatPreview,
  };
}

// Keep the first row's id and createdAt for stable React rows; a snapshot without readable tasks must not overwrite progress.
function mergeSnapshotEntries(
  previous: DerivedWorkLogEntry,
  next: DerivedWorkLogEntry,
): DerivedWorkLogEntry {
  if (previous.taskListHasTasks && !next.taskListHasTasks) {
    return previous;
  }
  return {
    ...next,
    id: previous.id,
    createdAt: previous.createdAt,
    ...(previous.sequence !== undefined ? { sequence: previous.sequence } : {}),
  };
}

function shouldCollapseContextCompactionEntries(
  previous: DerivedWorkLogEntry,
  next: DerivedWorkLogEntry,
): boolean {
  if (
    previous.activityKind !== "context-compaction" ||
    next.activityKind !== "context-compaction"
  ) {
    return false;
  }
  if (previous.turnId !== next.turnId) {
    return false;
  }
  return isContextCompactionProgressLabel(previous.label);
}

function shouldCollapseToolLifecycleEntries(
  previous: DerivedWorkLogEntry,
  next: DerivedWorkLogEntry,
): boolean {
  if (!isRenderableToolLifecycleActivity(previous.activityKind)) {
    return false;
  }
  if (!isRenderableToolLifecycleActivity(next.activityKind)) {
    return false;
  }
  if (previous.activityKind === "tool.completed") {
    return false;
  }
  if (previous.suppressStandaloneCommandStart && next.toolCallId === undefined) {
    return false;
  }
  if (previous.collapseKey !== undefined && previous.collapseKey === next.collapseKey) {
    if (previous.collapseKey.startsWith("tool:")) {
      return true;
    }
    if (!areToolLifecycleChangedFilesCompatible(previous.changedFiles, next.changedFiles)) {
      return false;
    }
    return areToolLifecycleCommandsCompatible(previous.collapseCommand, next.collapseCommand);
  }
  return (
    previous.toolCallId !== undefined &&
    next.toolCallId === undefined &&
    previous.itemType === next.itemType &&
    normalizeCompactToolLabel(previous.toolTitle ?? previous.label) ===
      normalizeCompactToolLabel(next.toolTitle ?? next.label) &&
    areToolLifecycleChangedFilesCompatible(previous.changedFiles, next.changedFiles) &&
    areToolLifecycleCommandsCompatible(previous.collapseCommand, next.collapseCommand)
  );
}

function mergeDerivedWorkLogEntries(
  previous: DerivedWorkLogEntry,
  next: DerivedWorkLogEntry,
): DerivedWorkLogEntry {
  const changedFiles = mergeChangedFiles(previous.changedFiles, next.changedFiles);
  const detail = next.detail ?? previous.detail;
  const command = next.command ?? previous.command;
  const rawCommand = next.rawCommand ?? previous.rawCommand;
  const preview = next.preview ?? previous.preview;
  // A progress update projected as a generic MCP call must not replace what the row says it is doing.
  const preservePreviousToolSemantics =
    next.activityKind === "tool.updated" &&
    next.itemType === "mcp_tool_call" &&
    previous.itemType !== undefined &&
    previous.itemType !== "mcp_tool_call";
  const toolTitle = preservePreviousToolSemantics
    ? (previous.toolTitle ?? next.toolTitle)
    : mergeWorkLogToolTitle(previous, next);
  const itemType = preservePreviousToolSemantics
    ? previous.itemType
    : (next.itemType ?? previous.itemType);
  const requestKind = preservePreviousToolSemantics
    ? previous.requestKind
    : (next.requestKind ?? previous.requestKind);
  const subagents = next.subagents ?? previous.subagents;
  const subagentAction = next.subagentAction ?? previous.subagentAction;
  const qooqiThreadCreation = next.qooqiThreadCreation ?? previous.qooqiThreadCreation;
  const canvasTurn = next.canvasTurn ?? previous.canvasTurn;
  const collapseKey = next.collapseKey ?? previous.collapseKey;
  const toolName = next.toolName ?? previous.toolName;
  const mcpServer = next.mcpServer ?? previous.mcpServer;
  const nestedToolCalls = next.nestedToolCalls ?? previous.nestedToolCalls;
  const toolCallId = next.toolCallId ?? previous.toolCallId;
  const preservePreviousTerminalState =
    previous.liveActivity !== undefined &&
    !isInProgressLiveActivityState(previous.liveActivity.state) &&
    next.liveActivity !== undefined &&
    isInProgressLiveActivityState(next.liveActivity.state);
  const toolStatus = preservePreviousTerminalState
    ? previous.toolStatus
    : (next.toolStatus ?? previous.toolStatus);
  const liveActivity = mergeWorkLogLiveActivity(previous.liveActivity, next.liveActivity);
  const toolDetails = mergeWorkLogToolDetails(previous.toolDetails, next.toolDetails);
  // Let the latest known turn own lifecycle settlement when a background tool spans turns.
  const turnId = next.turnId ?? previous.turnId;
  return {
    ...previous,
    ...next,
    label: preservePreviousToolSemantics ? previous.label : next.label,
    labelTranslation: preservePreviousToolSemantics
      ? previous.labelTranslation
      : next.labelTranslation,
    toolTitlePresentation:
      toolTitle === next.toolTitle ? next.toolTitlePresentation : previous.toolTitlePresentation,
    id: previous.id,
    createdAt: previous.createdAt,
    ...(previous.sequence !== undefined ? { sequence: previous.sequence } : {}),
    ...(turnId !== undefined ? { turnId } : {}),
    ...(detail ? { detail } : {}),
    ...(command ? { command } : {}),
    ...(rawCommand ? { rawCommand } : {}),
    ...(preview ? { preview } : {}),
    ...(changedFiles.length > 0 ? { changedFiles } : {}),
    ...(toolTitle ? { toolTitle } : {}),
    ...(itemType ? { itemType } : {}),
    ...(requestKind ? { requestKind } : {}),
    ...(subagents ? { subagents } : {}),
    ...(subagentAction ? { subagentAction } : {}),
    ...(qooqiThreadCreation ? { qooqiThreadCreation } : {}),
    ...(canvasTurn ? { canvasTurn } : {}),
    ...(collapseKey ? { collapseKey } : {}),
    ...(toolName ? { toolName } : {}),
    ...(mcpServer ? { mcpServer } : {}),
    ...(nestedToolCalls ? { nestedToolCalls } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    ...(toolStatus ? { toolStatus } : {}),
    ...(liveActivity ? { liveActivity } : {}),
    ...(toolDetails ? { toolDetails } : {}),
  };
}

function mergeWorkLogLiveActivity(
  previous: WorkLogLiveActivity | undefined,
  next: WorkLogLiveActivity | undefined,
): WorkLogLiveActivity | undefined {
  if (!previous) return next;
  if (!next) return previous;
  if (!isInProgressLiveActivityState(previous.state) && isInProgressLiveActivityState(next.state)) {
    return {
      ...previous,
      ...(next.detail || previous.detail ? { detail: next.detail ?? previous.detail } : {}),
      ...(next.progress !== undefined || previous.progress !== undefined
        ? { progress: next.progress ?? previous.progress }
        : {}),
    };
  }
  const startedAt = previous.startedAt ?? next.startedAt;
  const lifecycleElapsedSeconds = startedAt
    ? (Date.parse(next.lastActivityAt) - Date.parse(startedAt)) / 1_000
    : undefined;
  const activityDeltaSeconds =
    (Date.parse(next.lastActivityAt) - Date.parse(previous.lastActivityAt)) / 1_000;
  const carriedElapsedSeconds =
    next.elapsedSeconds === undefined &&
    previous.elapsedSeconds !== undefined &&
    Number.isFinite(activityDeltaSeconds)
      ? previous.elapsedSeconds + Math.max(0, activityDeltaSeconds)
      : previous.elapsedSeconds;
  const elapsedCandidates = [
    lifecycleElapsedSeconds,
    next.elapsedSeconds,
    carriedElapsedSeconds,
  ].filter((value): value is number => value !== undefined && Number.isFinite(value));
  const terminalElapsedSeconds =
    next.state === "completed" || next.state === "failed" || next.state === "cancelled"
      ? elapsedCandidates.length > 0
        ? Math.max(0, ...elapsedCandidates)
        : undefined
      : undefined;
  return {
    state: next.state,
    label: next.label || previous.label,
    ...(next.inspection || previous.inspection
      ? { inspection: next.inspection ?? previous.inspection }
      : {}),
    lastActivityAt: next.lastActivityAt,
    ...(startedAt ? { startedAt } : {}),
    ...(next.detail || previous.detail ? { detail: next.detail ?? previous.detail } : {}),
    ...(next.progress !== undefined || previous.progress !== undefined
      ? { progress: next.progress ?? previous.progress }
      : {}),
    ...(terminalElapsedSeconds !== undefined
      ? { elapsedSeconds: terminalElapsedSeconds }
      : next.elapsedSeconds !== undefined || carriedElapsedSeconds !== undefined
        ? { elapsedSeconds: next.elapsedSeconds ?? carriedElapsedSeconds }
        : {}),
  };
}

export function reconcileSettledLiveActivities(
  entries: ReadonlyArray<DerivedWorkLogEntry>,
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  latestTurnId: TurnId | undefined,
  options: {
    activeTurnId?: TurnId | null;
    activeTurnStartedAt?: string | null;
    latestTurnState?: OrchestrationLatestTurnState | null;
    latestTurnCompletedAt?: string | null;
  },
): DerivedWorkLogEntry[] {
  const terminalByTurnId = new Map<
    TurnId | string,
    {
      state: Extract<WorkLogLiveActivityState, "completed" | "failed" | "cancelled">;
      settledAt: string;
    }
  >();
  for (const activity of activities) {
    if (activity.turnId === null) {
      continue;
    }
    if (activity.kind === "turn.aborted") {
      terminalByTurnId.set(activity.turnId, {
        state: "cancelled",
        settledAt: activity.createdAt,
      });
    } else if (activity.kind === "turn.completed") {
      terminalByTurnId.set(activity.turnId, {
        state: activity.tone === "error" ? "failed" : "completed",
        settledAt: activity.createdAt,
      });
    }
  }

  const latestTerminalState =
    options.latestTurnState === "completed"
      ? "completed"
      : options.latestTurnState === "error"
        ? "failed"
        : options.latestTurnState === "interrupted"
          ? "cancelled"
          : null;
  if (
    latestTurnId &&
    latestTerminalState &&
    options.latestTurnCompletedAt &&
    options.activeTurnId !== latestTurnId &&
    !terminalByTurnId.has(latestTurnId)
  ) {
    terminalByTurnId.set(latestTurnId, {
      state: latestTerminalState,
      settledAt: options.latestTurnCompletedAt,
    });
  }

  const hasActiveTurnContext = options.activeTurnId !== undefined;
  const activeTurnStartedAtMs = options.activeTurnStartedAt
    ? Date.parse(options.activeTurnStartedAt)
    : Number.NaN;
  return entries.map((entry) => {
    const liveActivity = entry.liveActivity;
    if (!liveActivity || !isInProgressLiveActivityState(liveActivity.state)) {
      return entry;
    }

    const terminal = entry.turnId ? terminalByTurnId.get(entry.turnId) : undefined;
    if (terminal) {
      return {
        ...entry,
        toolStatus:
          terminal.state === "failed"
            ? "failed"
            : terminal.state === "cancelled"
              ? "cancelled"
              : "completed",
        liveActivity: settleWorkLogLiveActivity(liveActivity, terminal.state, terminal.settledAt),
      };
    }

    if (!hasActiveTurnContext) {
      return entry;
    }
    const entryLastActivityAtMs = Date.parse(liveActivity.lastActivityAt);
    const turnlessEntryBelongsToActiveTurn =
      (entry.turnId === undefined || entry.turnId === null) &&
      Number.isFinite(activeTurnStartedAtMs) &&
      Number.isFinite(entryLastActivityAtMs) &&
      entryLastActivityAtMs >= activeTurnStartedAtMs;
    if (
      options.activeTurnId !== null &&
      (entry.turnId === options.activeTurnId || turnlessEntryBelongsToActiveTurn)
    ) {
      return entry;
    }

    const settledState =
      latestTurnId && entry.turnId === latestTurnId && latestTerminalState
        ? latestTerminalState
        : "cancelled";
    return {
      ...entry,
      toolStatus:
        settledState === "failed"
          ? "failed"
          : settledState === "cancelled"
            ? "cancelled"
            : "completed",
      liveActivity: settleWorkLogLiveActivity(
        liveActivity,
        settledState,
        latestTurnId && entry.turnId === latestTurnId && options.latestTurnCompletedAt
          ? options.latestTurnCompletedAt
          : liveActivity.lastActivityAt,
      ),
    };
  });
}

function settleWorkLogLiveActivity(
  activity: WorkLogLiveActivity,
  state: Extract<WorkLogLiveActivityState, "completed" | "failed" | "cancelled">,
  settledAt: string,
): WorkLogLiveActivity {
  const activityAtMs = Date.parse(activity.lastActivityAt);
  const settledAtMs = Date.parse(settledAt);
  const lastActivityAt =
    Number.isFinite(activityAtMs) && Number.isFinite(settledAtMs) && settledAtMs >= activityAtMs
      ? settledAt
      : activity.lastActivityAt;
  return (
    mergeWorkLogLiveActivity(activity, {
      state,
      label: activity.label,
      lastActivityAt,
    }) ?? activity
  );
}

function mergeWorkLogToolTitle(
  previous: DerivedWorkLogEntry,
  next: DerivedWorkLogEntry,
): string | undefined {
  const previousTitle = previous.toolTitle;
  const nextTitle = next.toolTitle;
  if (!previousTitle || !nextTitle) {
    return nextTitle ?? previousTitle;
  }
  const isAgentTask =
    previous.itemType === "collab_agent_tool_call" || next.itemType === "collab_agent_tool_call";
  if (isAgentTask && !isGenericToolTitle(previousTitle) && isGenericToolTitle(nextTitle)) {
    return previousTitle;
  }
  return nextTitle;
}

function mergeChangedFiles(
  previous: ReadonlyArray<string> | undefined,
  next: ReadonlyArray<string> | undefined,
): string[] {
  const merged = [...(previous ?? []), ...(next ?? [])];
  if (merged.length === 0) {
    return [];
  }
  return [...new Set(merged)];
}

function areToolLifecycleCommandsCompatible(
  previous: string | undefined,
  next: string | undefined,
): boolean {
  if (!previous || !next) {
    return true;
  }
  return previous === next || previous.startsWith(next) || next.startsWith(previous);
}

function areToolLifecycleChangedFilesCompatible(
  previous: ReadonlyArray<string> | undefined,
  next: ReadonlyArray<string> | undefined,
): boolean {
  if (!previous?.length || !next?.length) {
    return true;
  }
  const nextSet = new Set(next);
  return previous.some((path) => nextSet.has(path));
}
