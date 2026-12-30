import {
  CANVAS_TURN_ACTIVITY_KIND,
  COMPUTER_CONTROL_DENIED_ACTIVITY_KIND,
  COMPUTER_SETUP_REQUIRED_ACTIVITY_KIND,
  INLINE_VISUAL_ACTIVITY_KIND,
  InlineVisualActivityPayload,
  MATE_RULE_ALLOWED_ACTIVITY_KIND,
  PROVIDER_CONTEXT_LIFECYCLE_ACTIVITY_KIND,
  PROVIDER_HANDOFF_ACTIVITY_KIND,
  PROVIDER_HANDOFF_BACKGROUND_TASKS_REASON,
  PROVIDER_HANDOFF_FAILED_ACTIVITY_KIND,
  SECRET_REQUESTED_ACTIVITY_KIND,
  SWARM_PROPOSED_ACTIVITY_KIND,
  type ModelSelection,
  type OrchestrationThreadActivity,
  type ProviderKind,
  type UserInputQuestion,
} from "@qooqi/contracts";
import { normalizeCodexUserVisibleErrorMessage } from "@qooqi/shared/codexStderr";
import { PROVIDER_DESCRIPTORS } from "@qooqi/shared/providerMetadata";
import { pluralize, stripTerminalControlSequences } from "@qooqi/shared/text";
import { Option, Schema } from "effect";
import { i18n, type t } from "~/i18n";

import { INLINE_VISUALS_ON } from "./betaFeatures";
import { deriveWorkLogToolDetails } from "./lib/toolCallDetails";
import {
  deriveQooqiMcpToolTitle,
  deriveReadableToolTitle,
  extractMcpServerName,
  normalizeCompactToolLabel,
  normalizeToolTextForComparison,
  parseMcpToolPair,
} from "./lib/toolCallLabel";
import {
  deriveCommandActionDisplay,
  deriveComputerToolDescription,
  deriveToolLifecycleStatus,
  deriveWorkLogLiveActivity,
  describeNestedToolCalls,
  extractChangedFiles,
  extractCollabAction,
  extractCollabActionTitle,
  extractCollabSubagents,
  extractCollabTaskOutputDetail,
  extractNestedToolCalls,
  extractPrimaryCommandAction,
  extractToolCallId,
  extractToolCommand,
  extractToolName,
  extractToolTitle,
  extractWorkLogItemType,
  extractWorkLogRequestKind,
  hasTurnScopedProviderToolCallId,
  isCodeModeGenericTitle,
  isCodeModeToolEntry,
  isDeclinedToolLifecyclePayload,
  summarizeSubagentAction,
  summarizeToolPayloadOutput,
} from "./workLogToolExtractors";
import {
  SESSION_CONTEXT_RECAP_PREVIEW_MAX_CHARS,
  asComputerBuildSignature,
  asComputerPermissions,
  asRecord,
  asTrimmedString,
  isRenderableToolLifecycleActivity,
  sourceTranslate,
  stripTrailingExitCode,
  withProviderSequence,
  type DerivedWorkLogEntry,
  type ProviderContextLifecycleInfo,
  type ProviderContextLifecycleReason,
  type ProviderHandoffInfo,
  type TaskListTaskSnapshot,
  type WorkLogAutomation,
  type WorkLogEntry,
  type WorkLogQooqiCreatedThread,
  type WorkLogQooqiThreadCreation,
  type WorkLogQooqiWorkerNotice,
  type WorkLogQooqiWorkerNoticeThread,
} from "./workLogTypes";

function extractWorkLogAutomation(
  payload: Record<string, unknown> | null,
): WorkLogAutomation | null {
  if (!payload) {
    return null;
  }
  const id = typeof payload.automationId === "string" ? payload.automationId : null;
  const name = typeof payload.automationName === "string" ? payload.automationName : null;
  if (!id || !name) {
    return null;
  }
  const cadenceLabel = typeof payload.cadenceLabel === "string" ? payload.cadenceLabel : "";
  const proposalState =
    payload.proposalState === "pending" ||
    payload.proposalState === "accepted" ||
    payload.proposalState === "dismissed"
      ? payload.proposalState
      : undefined;
  return {
    id,
    name,
    cadenceLabel,
    ...(proposalState ? { proposalState } : {}),
  };
}

function extractWorkLogQooqiThreadCreation(
  payload: Record<string, unknown> | null,
): WorkLogQooqiThreadCreation | null {
  if (!payload) {
    return null;
  }
  const operationId = asTrimmedString(payload.operationId);
  const rawThreads = Array.isArray(payload.threads) ? payload.threads : [];
  if (!operationId || rawThreads.length === 0) {
    return null;
  }
  const threads = rawThreads.flatMap((value): WorkLogQooqiCreatedThread[] => {
    const thread = asRecord(value);
    const threadId = asTrimmedString(thread?.threadId);
    const title = asTrimmedString(thread?.title);
    const provider = asTrimmedString(thread?.provider);
    const model = asTrimmedString(thread?.model);
    const environment = asTrimmedString(thread?.environment);
    const status = asTrimmedString(thread?.status) ?? "created";
    const providerKind = PROVIDER_DESCRIPTORS.find(
      (descriptor) => descriptor.kind === provider,
    )?.kind;
    if (
      !threadId ||
      !title ||
      !providerKind ||
      !model ||
      (environment !== "local" && environment !== "worktree")
    ) {
      return [];
    }
    return [{ threadId, title, provider: providerKind, model, environment, status }];
  });
  if (threads.length === 0) {
    return null;
  }
  const requestedCount =
    typeof payload.requestedCount === "number" && Number.isInteger(payload.requestedCount)
      ? payload.requestedCount
      : threads.length;
  const createdCount =
    typeof payload.createdCount === "number" && Number.isInteger(payload.createdCount)
      ? payload.createdCount
      : threads.length;
  const environmentId = asTrimmedString(payload.environmentId);
  const hostName = asTrimmedString(payload.hostName);
  return {
    operationId,
    requestedCount,
    createdCount,
    threads,
    ...(environmentId ? { environmentId, ...(hostName ? { hostName } : {}) } : {}),
  };
}

function extractWorkLogQooqiWorkerNotice(
  payload: Record<string, unknown> | null,
  activityKind: OrchestrationThreadActivity["kind"],
): WorkLogQooqiWorkerNotice | null {
  if (!payload || payload.source !== "worker_monitor") {
    return null;
  }
  const parseThreads = (values: unknown): WorkLogQooqiWorkerNoticeThread[] => {
    if (!Array.isArray(values)) {
      return [];
    }
    return values.flatMap((value): WorkLogQooqiWorkerNoticeThread[] => {
      const thread = asRecord(value);
      const threadId = asTrimmedString(thread?.threadId);
      const title = asTrimmedString(thread?.title);
      if (!threadId || !title) {
        return [];
      }
      return [
        {
          threadId,
          title,
          outcome: asTrimmedString(thread?.outcome) ?? null,
          result: asTrimmedString(thread?.result) ?? null,
          pr: asTrimmedString(thread?.pr) ?? null,
          projectId: asTrimmedString(thread?.projectId) ?? null,
        },
      ];
    });
  };
  if (activityKind === "qooqi.workers.settled") {
    const threads = parseThreads(payload.threads);
    return threads.length > 0 ? { kind: "rollup", marker: null, phrase: null, threads } : null;
  }
  if (
    activityKind === "qooqi.worker.settled" ||
    activityKind === "qooqi.worker.stuck" ||
    activityKind === "qooqi.worker.needs-you"
  ) {
    const threads = parseThreads([payload.thread]);
    if (threads.length === 0) {
      return null;
    }
    const actions = Array.isArray(payload.actions)
      ? payload.actions.flatMap(
          (action): Array<"retry" | "stop" | "open"> =>
            action === "retry" || action === "stop" || action === "open" ? [action] : [],
        )
      : undefined;
    return {
      kind:
        activityKind === "qooqi.worker.needs-you"
          ? "needs-you"
          : activityKind === "qooqi.worker.stuck"
            ? "stuck"
            : "settled",
      marker: asTrimmedString(payload.marker) ?? null,
      phrase: asTrimmedString(payload.phrase) ?? null,
      threads,
      ...(actions ? { actions } : {}),
    };
  }
  return null;
}

export function parseTaskListTasks(payload: unknown): TaskListTaskSnapshot[] | null {
  const record =
    payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  const rawTasks = record?.tasks;
  if (!Array.isArray(rawTasks)) {
    return null;
  }
  const tasks = rawTasks
    .map((entry): TaskListTaskSnapshot | null => {
      if (!entry || typeof entry !== "object") return null;
      const taskRecord = entry as Record<string, unknown>;
      if (typeof taskRecord.task !== "string") {
        return null;
      }
      const status =
        taskRecord.status === "completed" || taskRecord.status === "inProgress"
          ? taskRecord.status
          : "pending";
      return { task: taskRecord.task, status };
    })
    .filter((task): task is TaskListTaskSnapshot => task !== null);
  if (rawTasks.length > 0 && tasks.length === 0) {
    return null;
  }
  return tasks;
}

function isProviderContextLifecycleReason(value: unknown): value is ProviderContextLifecycleReason {
  return (
    value === "conversation-rebuilt" ||
    value === "fork-from-earlier-turn" ||
    value === "fresh-session" ||
    value === "interrupt-escalation" ||
    value === "native-history-unavailable" ||
    value === "native-resume-failed"
  );
}

function asProviderKind(value: unknown): ProviderKind | undefined {
  return PROVIDER_DESCRIPTORS.find((descriptor) => descriptor.kind === value)?.kind;
}

function asHandoffModelSelection(
  value: unknown,
  fallback: { provider: ProviderKind; model: string },
): ModelSelection {
  if (value && typeof value === "object") {
    const candidate = value as { provider?: unknown; model?: unknown };
    if (candidate.provider === fallback.provider && candidate.model === fallback.model) {
      return value as ModelSelection;
    }
  }
  return fallback as ModelSelection;
}

export function extractProviderHandoffInfo(
  payload: Record<string, unknown> | null,
  status: ProviderHandoffInfo["status"],
): ProviderHandoffInfo | null {
  const sourceProvider = asProviderKind(payload?.sourceProvider);
  const targetProvider = asProviderKind(payload?.targetProvider);
  const sourceModel = asTrimmedString(payload?.sourceModel);
  const targetModel = asTrimmedString(payload?.targetModel);
  if (!sourceProvider || !targetProvider || !sourceModel || !targetModel) {
    return null;
  }
  return {
    status,
    sourceProvider,
    sourceModel,
    targetProvider,
    targetModel,
    sourceModelSelection: asHandoffModelSelection(payload?.sourceModelSelection, {
      provider: sourceProvider,
      model: sourceModel,
    }),
    targetModelSelection: asHandoffModelSelection(payload?.targetModelSelection, {
      provider: targetProvider,
      model: targetModel,
    }),
    contextText: asTrimmedString(payload?.contextText),
    failureDetail: asTrimmedString(payload?.detail),
    ...(status === "failed" && payload?.reason === PROVIDER_HANDOFF_BACKGROUND_TASKS_REASON
      ? { blockedByBackgroundTasks: true }
      : {}),
  };
}

function extractProviderContextLifecycleInfo(
  payload: Record<string, unknown> | null,
): ProviderContextLifecycleInfo | null {
  const provider = PROVIDER_DESCRIPTORS.find(
    (descriptor) => descriptor.kind === payload?.provider,
  )?.kind;
  const nativeHistory = payload?.nativeHistory;
  const restartReason = payload?.restartReason;
  const sessionRestarted = payload?.sessionRestarted;
  const recapInjected = payload?.recapInjected;
  const recapCharacters = payload?.recapCharacters;
  const recapPreview = payload?.recapPreview;
  const recapPreviewTruncated = payload?.recapPreviewTruncated;
  if (
    !provider ||
    (nativeHistory !== "available" && nativeHistory !== "unavailable") ||
    !isProviderContextLifecycleReason(restartReason) ||
    typeof sessionRestarted !== "boolean" ||
    typeof recapInjected !== "boolean" ||
    typeof recapCharacters !== "number" ||
    !Number.isInteger(recapCharacters) ||
    recapCharacters < 0 ||
    (recapPreview !== null && typeof recapPreview !== "string") ||
    typeof recapPreviewTruncated !== "boolean"
  ) {
    return null;
  }
  const boundedPreview =
    typeof recapPreview === "string" &&
    recapPreview.length > SESSION_CONTEXT_RECAP_PREVIEW_MAX_CHARS
      ? `…${recapPreview.slice(-(SESSION_CONTEXT_RECAP_PREVIEW_MAX_CHARS - 1)).trimStart()}`
      : recapPreview;
  return {
    provider,
    nativeHistory,
    restartReason,
    sessionRestarted,
    recapInjected,
    recapCharacters,
    recapPreview: boundedPreview,
    recapPreviewTruncated:
      recapPreviewTruncated ||
      (typeof recapPreview === "string" && recapPreview.length > (boundedPreview?.length ?? 0)),
  };
}

export function parseUserInputQuestions(
  payload: Record<string, unknown> | null,
): ReadonlyArray<UserInputQuestion> | null {
  const questions = payload?.questions;
  if (!Array.isArray(questions)) {
    return null;
  }
  const parsed = questions
    .map<UserInputQuestion | null>((entry) => {
      if (!entry || typeof entry !== "object") return null;
      const question = entry as Record<string, unknown>;
      if (
        typeof question.id !== "string" ||
        typeof question.header !== "string" ||
        typeof question.question !== "string" ||
        !Array.isArray(question.options)
      ) {
        return null;
      }
      const options = question.options
        .map<UserInputQuestion["options"][number] | null>((option) => {
          if (!option || typeof option !== "object") return null;
          const optionRecord = option as Record<string, unknown>;
          if (
            typeof optionRecord.label !== "string" ||
            typeof optionRecord.description !== "string"
          ) {
            return null;
          }
          return typeof optionRecord.value === "string"
            ? {
                label: optionRecord.label,
                description: optionRecord.description,
                value: optionRecord.value,
              }
            : {
                label: optionRecord.label,
                description: optionRecord.description,
              };
        })
        .filter((option): option is UserInputQuestion["options"][number] => option !== null);
      const parsedQuestion: UserInputQuestion = {
        id: question.id,
        header: question.header,
        question: question.question,
        options,
      };
      if (typeof question.customAnswerId === "string" && question.customAnswerId.length > 0) {
        Object.assign(parsedQuestion, { customAnswerId: question.customAnswerId });
      }
      if (question.multiSelect === true) {
        Object.assign(parsedQuestion, { multiSelect: true });
      }
      return parsedQuestion;
    })
    .filter((question): question is UserInputQuestion => question !== null);
  return parsed.length > 0 ? parsed : null;
}

const publicWorkLogEntryCache = new WeakMap<
  DerivedWorkLogEntry,
  WeakMap<typeof t, { locale: string; entry: WorkLogEntry }>
>();

export function toPublicWorkLogEntry(
  derived: DerivedWorkLogEntry,
  translate: typeof t,
): WorkLogEntry {
  const locale = i18n.language;
  const translations = publicWorkLogEntryCache.get(derived);
  const cached = translations?.get(translate);
  if (cached?.locale === locale) return cached.entry;
  const {
    collapseCommand: _collapseCommand,
    collapseKey: _collapseKey,
    runtimeWarningMessage: _runtimeWarningMessage,
    runtimeWarningRepeatCount: _runtimeWarningRepeatCount,
    suppressStandaloneCommandStart: _suppressStandaloneCommandStart,
    taskListHasTasks: _taskListHasTasks,
    labelTranslation,
    taskListProgress,
    subagentActionCount,
    toolTitlePresentation,
    ...entry
  } = derived;
  if (toolTitlePresentation) {
    const displayTitle = toolTitlePresentation(translate);
    if (displayTitle !== entry.toolTitle) entry.displayToolTitle = displayTitle;
  }
  if (labelTranslation) entry.label = translate(labelTranslation.message, labelTranslation.values);
  else if (taskListProgress)
    entry.label = translate("chat:taskProgress", {
      completed: taskListProgress.completed,
      count: taskListProgress.total,
    });
  if (entry.subagentAction)
    entry.subagentAction = {
      ...entry.subagentAction,
      summaryText: summarizeSubagentAction(
        entry.subagentAction.tool,
        subagentActionCount ?? 0,
        translate,
      ),
    };
  const cache = translations ?? new WeakMap();
  cache.set(translate, { locale, entry });
  if (!translations) publicWorkLogEntryCache.set(derived, cache);
  return entry;
}

const decodeInlineVisualPayload = Schema.decodeUnknownOption(InlineVisualActivityPayload);
const derivedWorkLogEntryCache = new WeakMap<OrchestrationThreadActivity, DerivedWorkLogEntry>();

export function toDerivedWorkLogEntry(activity: OrchestrationThreadActivity): DerivedWorkLogEntry {
  const cached = derivedWorkLogEntryCache.get(activity);
  if (cached) {
    return cached;
  }
  const payload =
    activity.payload && typeof activity.payload === "object"
      ? (activity.payload as Record<string, unknown>)
      : null;
  const commandAction = extractPrimaryCommandAction(payload);
  const commandPreview = extractToolCommand(payload, commandAction);
  const changedFiles = extractChangedFiles(payload);
  const title = extractToolTitle(payload);
  const toolName = extractToolName(payload);
  const nestedToolCalls = extractNestedToolCalls(payload);
  const nestedMcpServer =
    nestedToolCalls.length > 0
      ? (parseMcpToolPair(nestedToolCalls[0]!.tool)?.server ?? null)
      : null;
  const mcpServer = extractMcpServerName(toolName, payload) ?? nestedMcpServer;
  const toolCallId = extractToolCallId(payload);
  const toolStatus = deriveToolLifecycleStatus(activity.kind, payload);
  const entry: DerivedWorkLogEntry = {
    id: activity.id,
    createdAt: activity.createdAt,
    ...withProviderSequence(activity),
    ...(activity.turnId !== null ? { turnId: activity.turnId } : {}),
    label: activity.summary,
    tone: activity.tone === "approval" ? "info" : activity.tone,
    activityKind: activity.kind,
    ...(toolName ? { toolName } : {}),
    ...(mcpServer ? { mcpServer } : {}),
    ...(nestedToolCalls.length > 0 ? { nestedToolCalls } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    ...(toolStatus ? { toolStatus } : {}),
    ...(toolStatus === "cancelled" && isDeclinedToolLifecyclePayload(payload)
      ? { toolDeclined: true as const }
      : {}),
  };
  const itemType = extractWorkLogItemType(payload);
  const requestKind = extractWorkLogRequestKind(payload);
  if (payload && typeof payload.detail === "string" && payload.detail.length > 0) {
    const detail = stripTrailingExitCode(stripTerminalControlSequences(payload.detail)).output;
    if (detail) {
      entry.detail = detail;
    }
  }
  const outputDetail =
    activity.kind === "provider.event.unmapped" ? null : summarizeToolPayloadOutput(payload);
  if (outputDetail && (!entry.detail || toolStatus === "failed")) {
    entry.detail = stripTerminalControlSequences(outputDetail);
  }
  const collabTaskOutputDetail = extractCollabTaskOutputDetail(payload);
  if (collabTaskOutputDetail) {
    entry.detail = stripTerminalControlSequences(collabTaskOutputDetail);
  }
  const nativeEventType =
    payload && typeof payload.nativeEventType === "string" && payload.nativeEventType.length > 0
      ? payload.nativeEventType
      : undefined;
  if (nativeEventType) {
    entry.nativeEventType = nativeEventType;
  }
  const runtimeWarningMessage =
    activity.kind === "runtime.warning" &&
    typeof payload?.message === "string" &&
    payload.message.trim().length > 0
      ? normalizeCodexUserVisibleErrorMessage(payload.message)
      : undefined;
  if (runtimeWarningMessage) {
    entry.detail = runtimeWarningMessage;
    entry.runtimeWarningMessage = runtimeWarningMessage;
    if (entry.label === "Runtime warning") entry.label = runtimeWarningMessage;
    if (payload?.willRetry === true || asRecord(payload?.data)?.willRetry === true) {
      entry.label = "Provider retrying";
      entry.labelTranslation = { message: "chat:providerRetrying" };
    }
  }
  if (activity.kind === "runtime.warning" && nativeEventType === "monitor_event") {
    const taskId = asTrimmedString(asRecord(payload?.data)?.task_id);
    const data = asRecord(payload?.data);
    const outcome =
      data?.outcome === "completed" || data?.outcome === "failed" || data?.outcome === "stopped"
        ? data.outcome
        : "updated";
    const name = asTrimmedString(data?.name) ?? "";
    entry.monitorNotification = {
      taskId: taskId ?? activity.id,
      name,
      output: asTrimmedString(data?.output) ?? runtimeWarningMessage ?? "",
      outcome,
    };
    entry.label = `Monitor${name ? ` · ${name}` : ""} ${outcome === "completed" ? "finished" : outcome}`;
    const message =
      outcome === "completed"
        ? "chat:monitorFinished"
        : outcome === "failed"
          ? "chat:monitorFailed"
          : outcome === "stopped"
            ? "chat:monitorStopped"
            : "chat:monitorUpdated";
    entry.labelTranslation = { message, values: { value0: name ? ` · ${name}` : "" } };
    if (outcome === "failed") entry.tone = "error";
  }
  if (activity.kind === "auth.status") {
    entry.collapseKey = `auth:${asTrimmedString(payload?.provider) ?? "provider"}`;
  }
  if (activity.kind === "task.progress") {
    const subagentToolUseId = asTrimmedString(payload?.toolUseId);
    if (subagentToolUseId) {
      entry.subagentProgress = {
        toolUseId: subagentToolUseId,
        title: asTrimmedString(payload?.subagentTitle),
      };
    }
  }
  if (activity.kind === "turn.tasks.updated") {
    const tasks = parseTaskListTasks(payload);
    if (tasks && tasks.length > 0) {
      entry.taskListHasTasks = true;
      const completedCount = tasks.filter((task) => task.status === "completed").length;
      entry.label = `${completedCount} out of ${tasks.length} ${pluralize(tasks.length, "task")} completed`;
      entry.taskListProgress = { completed: completedCount, total: tasks.length };
      entry.taskList = tasks;
      const inProgressTask = tasks.find((task) => task.status === "inProgress");
      if (inProgressTask) {
        entry.detail = inProgressTask.task;
      } else {
        delete entry.detail;
      }
    }
    // Without a turn id there is no safe boundary between turns, so keep those task snapshots independent.
    if (activity.turnId !== null) {
      entry.collapseKey = `taskList:${activity.turnId}`;
    }
  }
  if (commandPreview.command) {
    entry.command = commandPreview.command;
  }
  if (commandPreview.rawCommand) {
    entry.rawCommand = commandPreview.rawCommand;
  }
  const commandActionDisplay = deriveCommandActionDisplay(commandAction, activity.kind);
  if (commandActionDisplay?.preview) {
    entry.preview = commandActionDisplay.preview;
  }
  if (changedFiles.length > 0) {
    entry.changedFiles = changedFiles;
  }
  if (itemType) {
    entry.itemType = itemType;
  }
  if (requestKind) {
    entry.requestKind = requestKind;
  }
  if (
    activity.kind === "tool.started" &&
    itemType === "command_execution" &&
    !commandAction &&
    !commandPreview.command &&
    !toolName
  ) {
    entry.suppressStandaloneCommandStart = true;
  }
  const subagents = extractCollabSubagents(payload);
  if (subagents.length > 0) {
    entry.subagents = subagents;
  }
  const subagentAction = extractCollabAction(payload, subagents);
  if (subagentAction) {
    const { count, ...action } = subagentAction;
    entry.subagentAction = action;
    entry.subagentActionCount = count;
  }
  if (activity.kind === "automation.created") {
    const automation = extractWorkLogAutomation(payload);
    if (automation) {
      entry.automation = automation;
    }
  }
  if (activity.kind === "mcp.connector.proposed") {
    const proposalId = asTrimmedString(payload?.proposalId);
    if (proposalId) entry.connectorProposalId = proposalId;
  }
  if (activity.kind === SWARM_PROPOSED_ACTIVITY_KIND) {
    const swarmId = asTrimmedString(payload?.swarmId);
    if (swarmId) entry.swarmId = swarmId;
  }
  if (activity.kind === SECRET_REQUESTED_ACTIVITY_KIND) {
    const requestId = asTrimmedString(payload?.requestId);
    const label = asTrimmedString(payload?.label);
    const reason = asTrimmedString(payload?.reason);
    if (requestId && label && reason) {
      const url = asTrimmedString(payload?.url);
      const placeholder = asTrimmedString(payload?.placeholder);
      entry.secretRequest = {
        requestId,
        label,
        reason,
        ...(url ? { url } : {}),
        ...(placeholder ? { placeholder } : {}),
      };
    }
  }
  if (activity.kind === INLINE_VISUAL_ACTIVITY_KIND && INLINE_VISUALS_ON) {
    const inlineVisual = Option.getOrUndefined(decodeInlineVisualPayload(activity.payload));
    if (inlineVisual && !inlineVisual.converted) {
      entry.inlineVisual = inlineVisual;
    }
  }
  if (activity.kind === CANVAS_TURN_ACTIVITY_KIND) {
    const workId = asTrimmedString(payload?.workId);
    const pageId = asTrimmedString(payload?.pageId);
    if (workId && pageId)
      entry.canvasTurn = {
        workId,
        pageId,
        workTitle: asTrimmedString(payload?.workTitle) ?? "Canvas",
        turnId: activity.turnId ?? null,
      };
  }
  if (activity.kind === "qooqi.threads.created") {
    const qooqiThreadCreation = extractWorkLogQooqiThreadCreation(payload);
    if (qooqiThreadCreation) {
      entry.qooqiThreadCreation = qooqiThreadCreation;
    }
  }
  if (
    activity.kind === "qooqi.worker.settled" ||
    activity.kind === "qooqi.worker.stuck" ||
    activity.kind === "qooqi.worker.needs-you" ||
    activity.kind === "qooqi.workers.settled"
  ) {
    const notice = extractWorkLogQooqiWorkerNotice(payload, activity.kind);
    if (notice) {
      entry.qooqiWorkerNotice = notice;
    }
  }
  if (activity.kind.startsWith("mates.")) {
    entry.matesNotice = { kind: activity.kind, payload: activity.payload };
  }
  if (activity.kind === MATE_RULE_ALLOWED_ACTIVITY_KIND) {
    const command = asTrimmedString(payload?.command);
    if (command) entry.ruleAllowedCommand = command;
  }
  if (activity.kind === COMPUTER_SETUP_REQUIRED_ACTIVITY_KIND) {
    const buildSignature = asComputerBuildSignature(payload?.buildSignature);
    const bundleId = asTrimmedString(payload?.bundleId);
    entry.computerSetupRequired = {
      missing: asComputerPermissions(payload?.missing),
      ...(buildSignature ? { buildSignature } : {}),
      ...(bundleId ? { bundleId } : {}),
    };
  }
  if (activity.kind === COMPUTER_CONTROL_DENIED_ACTIVITY_KIND) {
    entry.computerControlDenied = { toolName: asTrimmedString(payload?.toolName) };
  }
  if (activity.kind === PROVIDER_CONTEXT_LIFECYCLE_ACTIVITY_KIND) {
    const providerContextLifecycle = extractProviderContextLifecycleInfo(payload);
    if (providerContextLifecycle) {
      entry.providerContextLifecycle = providerContextLifecycle;
    }
  }
  if (
    activity.kind === PROVIDER_HANDOFF_ACTIVITY_KIND ||
    activity.kind === PROVIDER_HANDOFF_FAILED_ACTIVITY_KIND
  ) {
    const providerHandoff = extractProviderHandoffInfo(
      payload,
      activity.kind === PROVIDER_HANDOFF_ACTIVITY_KIND ? "completed" : "failed",
    );
    if (providerHandoff) {
      entry.providerHandoff = providerHandoff;
    }
  }
  const computerToolInput = {
    activity,
    payload,
    toolName,
    title: commandActionDisplay?.title ?? title,
  };
  const qooqiToolTitleInput = {
    toolName,
    title: commandActionDisplay?.title ?? title,
    fallbackLabel: activity.summary,
    status: toolStatus,
  };
  const readableToolTitleInput = {
    title: commandActionDisplay?.title ?? title,
    fallbackLabel: activity.summary,
    itemType,
    requestKind,
    command: commandPreview.command,
    payload,
    isRunning: activity.kind !== "tool.completed",
  };
  const collabTitle = extractCollabActionTitle(payload);
  const nestedToolTitle =
    nestedToolCalls.length > 0 &&
    isCodeModeToolEntry(toolName, commandActionDisplay?.title ?? title) &&
    isCodeModeGenericTitle(commandActionDisplay?.title ?? title)
      ? describeNestedToolCalls(nestedToolCalls)
      : null;
  // Resolve from the source context so a language change does not treat an inferred English title as a provider override.
  const resolveToolTitle = (translate: typeof t) =>
    nestedToolTitle ??
    collabTitle ??
    deriveComputerToolDescription(computerToolInput, translate)?.summary ??
    deriveQooqiMcpToolTitle(qooqiToolTitleInput, translate) ??
    deriveReadableToolTitle(readableToolTitleInput, translate);
  const readableTitle = resolveToolTitle(sourceTranslate);
  // The generic summary "Tasks updated" would otherwise become toolTitle and override the progress label.
  if (readableTitle && activity.kind !== "turn.tasks.updated") {
    entry.toolTitle = readableTitle;
    entry.toolTitlePresentation = (translate) => resolveToolTitle(translate) ?? readableTitle;
  }
  const liveActivity = deriveWorkLogLiveActivity(activity, payload, entry);
  if (liveActivity) {
    entry.liveActivity = liveActivity;
  }
  if (
    entry.detail &&
    normalizeToolTextForComparison(entry.detail) ===
      normalizeToolTextForComparison(entry.toolTitle ?? entry.label)
  ) {
    delete entry.detail;
  }
  const toolDetails = deriveWorkLogToolDetails({
    payload,
    itemType,
    requestKind,
    command: entry.command,
    rawCommand: entry.rawCommand,
    detail: entry.detail,
    changedFiles: entry.changedFiles ?? changedFiles,
    label: entry.label,
    toolTitle: entry.toolTitle,
  });
  if (toolDetails) {
    entry.toolDetails = toolDetails;
  }
  const collapseKey =
    deriveProviderRuntimeReconciliationCollapseKey(activity, payload) ??
    deriveToolLifecycleCollapseKey(entry, hasTurnScopedProviderToolCallId(payload));
  if (collapseKey) {
    entry.collapseKey = collapseKey;
  }
  const collapseCommand = deriveToolLifecycleCollapseCommand(entry);
  if (collapseCommand) {
    entry.collapseCommand = collapseCommand;
  }
  derivedWorkLogEntryCache.set(activity, entry);
  return entry;
}

function deriveProviderRuntimeReconciliationCollapseKey(
  activity: OrchestrationThreadActivity,
  payload: Record<string, unknown> | null,
): string | undefined {
  if (activity.kind !== "provider.runtime.reconciled") {
    return undefined;
  }
  const provider = asTrimmedString(payload?.provider);
  const action = asTrimmedString(payload?.action);
  const projectedTurnId = asTrimmedString(payload?.projectedTurnId) ?? activity.turnId ?? undefined;
  const runtimeTurnId = asTrimmedString(payload?.runtimeTurnId);
  if (
    !provider ||
    !projectedTurnId ||
    (action !== "settle-interrupted" &&
      action !== "settle-terminal-projection" &&
      action !== "settle-error" &&
      action !== "align-running-turn") ||
    (action === "align-running-turn" && !runtimeTurnId)
  ) {
    return undefined;
  }
  // Session and turn projections converge independently; settlement actions refine one recovery, runtime realignment stays distinct.
  const operation = action === "align-running-turn" ? action : "settle-running-turn";
  return `provider-runtime-reconcile:${JSON.stringify([
    provider,
    operation,
    projectedTurnId,
    runtimeTurnId ?? null,
  ])}`;
}

// Globally unique ids merge across turns on purpose (a background command outlives its turn); per-turn ids identify a call within it.
function deriveToolLifecycleCollapseKey(
  entry: DerivedWorkLogEntry,
  turnScopedToolCallId = false,
): string | undefined {
  if (!isRenderableToolLifecycleActivity(entry.activityKind)) {
    return undefined;
  }
  if (entry.toolCallId) {
    return turnScopedToolCallId && entry.turnId
      ? `tool:${entry.turnId}\u001f${entry.toolCallId}`
      : `tool:${entry.toolCallId}`;
  }
  const normalizedLabel = normalizeCompactToolLabel(entry.toolTitle ?? entry.label);
  const itemType = entry.itemType ?? "";
  const requestKind = entry.requestKind ?? "";
  const toolName = entry.toolName ?? "";
  const command = normalizeCompactToolLabel(entry.command ?? "");
  const detailHint = normalizeCompactToolLabel(extractDetailCollapseHint(entry.detail));
  if (
    normalizedLabel.length === 0 &&
    itemType.length === 0 &&
    requestKind.length === 0 &&
    toolName.length === 0 &&
    detailHint.length === 0
  ) {
    return command.length > 0 ? `command-only${"\u001f"}${command}` : undefined;
  }
  return [itemType, normalizedLabel, requestKind, toolName, detailHint].join("\u001f");
}

function deriveToolLifecycleCollapseCommand(entry: DerivedWorkLogEntry): string | undefined {
  const command = normalizeCompactToolLabel(entry.command ?? "");
  return command.length > 0 ? command : undefined;
}

function extractDetailCollapseHint(detail: string | undefined): string {
  if (!detail) {
    return "";
  }
  const firstLine = detail.split("\n", 1)[0]?.trim() ?? "";
  if (firstLine.length === 0) {
    return "";
  }
  const colonIndex = firstLine.indexOf(":");
  if (colonIndex <= 0) {
    return firstLine;
  }
  return firstLine.slice(0, colonIndex);
}
