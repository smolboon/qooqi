import { isToolLifecycleItemType, type OrchestrationThreadActivity } from "@qooqi/contracts";
import {
  decodeSubagentAgentStates,
  decodeSubagentReceiverAgents,
  decodeSubagentReceiverThreadIds,
  extractSubagentIdentityHints,
} from "@qooqi/shared/subagents";
import { pluralize } from "@qooqi/shared/text";
import { approvalRequestKindFromRequestType } from "@qooqi/shared/threadSummary";
import { summarizeToolRawOutput } from "@qooqi/shared/toolOutputSummary";
import type { t } from "~/i18n";

import { computerToolName, describeComputerToolCall } from "./lib/computerToolPresentation";
import {
  humanizeMcpToolPair,
  isCodeModeToolName,
  isGenericToolTitle,
  normalizeCompactToolLabel,
  type QooqiMcpToolStatus,
} from "./lib/toolCallLabel";
import {
  asRecord,
  asTrimmedString,
  collabPayloadItem,
  firstFiniteNumber,
  isRenderableToolLifecycleActivity,
  normalizeCollabIdentifier,
  sourceTranslate,
  stripTrailingExitCode,
  type WorkLogEntry,
  type WorkLogLiveActivity,
  type WorkLogLiveActivityState,
  type WorkLogNestedToolCall,
  type WorkLogSubagent,
  type WorkLogSubagentAction,
} from "./workLogTypes";

export function deriveToolLifecycleStatus(
  activityKind: OrchestrationThreadActivity["kind"],
  payload: Record<string, unknown> | null,
): QooqiMcpToolStatus | undefined {
  if (!isRenderableToolLifecycleActivity(activityKind)) return undefined;
  if (isFailedToolLifecyclePayload(payload)) return "failed";
  if (isCancelledToolLifecyclePayload(payload)) return "cancelled";
  return activityKind === "tool.completed" ? "completed" : "running";
}

export function deriveWorkLogLiveActivity(
  activity: OrchestrationThreadActivity,
  payload: Record<string, unknown> | null,
  entry: WorkLogEntry,
): WorkLogLiveActivity | undefined {
  if (!isRenderableToolLifecycleActivity(activity.kind)) {
    return undefined;
  }

  const data = asRecord(payload?.data);
  const stateRecord = asRecord(data?.state);
  const rawOutput = asRecord(data?.rawOutput);
  const rawStatus = [payload?.status, data?.status, stateRecord?.status, rawOutput?.status].find(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
  const normalizedStatus = rawStatus?.trim().toLowerCase();
  const state: WorkLogLiveActivityState = isFailedToolLifecyclePayload(payload)
    ? "failed"
    : isCancelledToolLifecyclePayload(payload)
      ? "cancelled"
      : activity.kind === "tool.completed" ||
          (normalizedStatus &&
            ["completed", "complete", "success", "succeeded"].includes(normalizedStatus))
        ? "completed"
        : "running_tool";
  const detail =
    asTrimmedString(data?.summary) ??
    (activity.kind === "tool.updated"
      ? asTrimmedString(payload?.detail)
      : state === "failed" || state === "cancelled"
        ? (entry.detail ?? null)
        : null);
  const progress = deriveWorkLogLiveActivityProgress(payload, data);
  const elapsedSeconds = firstFiniteNumber(payload?.elapsedSeconds, data?.elapsedSeconds);
  const updatedAt = asTrimmedString(payload?.lastActivityAt);
  const lastActivityAt =
    updatedAt !== null && !Number.isNaN(Date.parse(updatedAt)) ? updatedAt : activity.createdAt;
  const inspection: WorkLogLiveActivity["inspection"] =
    data?.kind === "read"
      ? { kind: "read" }
      : data?.kind === "search"
        ? {
            kind: "search",
            pattern: asTrimmedString(asRecord(data.rawInput)?.pattern)?.slice(0, 120) ?? null,
          }
        : undefined;

  return {
    state,
    ...(inspection ? { inspection } : {}),
    label: entry.toolTitle ?? entry.label,
    lastActivityAt,
    ...(activity.kind === "tool.started" ? { startedAt: activity.createdAt } : {}),
    ...(detail ? { detail } : {}),
    ...(progress !== undefined ? { progress } : {}),
    ...(elapsedSeconds !== undefined ? { elapsedSeconds } : {}),
  };
}

function deriveWorkLogLiveActivityProgress(
  payload: Record<string, unknown> | null,
  data: Record<string, unknown> | null,
): number | undefined {
  const progress = firstFiniteNumber(payload?.progress, data?.progress);
  if (progress !== undefined) {
    return progress;
  }

  const percent = firstFiniteNumber(data?.percent);
  return percent === undefined ? undefined : percent / 100;
}

function isFailedToolLifecyclePayload(payload: Record<string, unknown> | null): boolean {
  const data = asRecord(payload?.data);
  const state = asRecord(data?.state);
  const rawOutput = asRecord(data?.rawOutput);
  const statuses = [payload?.status, data?.status, state?.status, rawOutput?.status];
  if (
    statuses.some(
      (status) =>
        typeof status === "string" && ["error", "failed", "failure"].includes(status.toLowerCase()),
    )
  ) {
    return true;
  }
  return [
    payload?.isError,
    payload?.is_error,
    data?.isError,
    data?.is_error,
    rawOutput?.isError,
    rawOutput?.is_error,
  ].some((flag) => flag === true || flag === 1 || flag === "true");
}

function isCancelledToolLifecyclePayload(payload: Record<string, unknown> | null): boolean {
  const data = asRecord(payload?.data);
  const state = asRecord(data?.state);
  const rawOutput = asRecord(data?.rawOutput);
  return [payload?.status, data?.status, state?.status, rawOutput?.status].some(
    (status) =>
      typeof status === "string" &&
      ["cancelled", "canceled", "declined", "interrupted", "killed", "stopped", "aborted"].includes(
        status.trim().toLowerCase(),
      ),
  );
}

export function isDeclinedToolLifecyclePayload(payload: Record<string, unknown> | null): boolean {
  const data = asRecord(payload?.data);
  const state = asRecord(data?.state);
  const rawOutput = asRecord(data?.rawOutput);
  return [payload?.status, data?.status, state?.status, rawOutput?.status].some(
    (status) => typeof status === "string" && status.trim().toLowerCase() === "declined",
  );
}

export function summarizeToolPayloadOutput(payload: Record<string, unknown> | null): string | null {
  const data = asRecord(payload?.data);
  return summarizeToolRawOutput(data?.rawOutput) ?? null;
}

export function extractCollabTaskOutputDetail(
  payload: Record<string, unknown> | null,
): string | null {
  if (extractWorkLogItemType(payload) !== "collab_agent_tool_call") {
    return null;
  }
  const data = asRecord(payload?.data);
  const item = collabPayloadItem(payload);
  const state = asRecord(data?.state) ?? asRecord(item?.state);
  const candidates = [
    state?.output,
    data?.output,
    item?.output,
    data?.rawOutput,
    data?.result,
    item?.result,
  ];
  for (const candidate of candidates) {
    const normalized = extractCollabTaskText(candidate);
    if (normalized) {
      return normalized;
    }
  }
  return null;
}

export function extractCollabActionTitle(payload: Record<string, unknown> | null): string | null {
  if (extractWorkLogItemType(payload) !== "collab_agent_tool_call") {
    return null;
  }
  const item = collabPayloadItem(payload);
  const input = asRecord(item?.input);
  const state = asRecord(item?.state);
  const candidates = [
    state?.title,
    item?.title,
    payload?.title,
    input?.description,
    item?.description,
  ];
  for (const candidate of candidates) {
    const title = asTrimmedString(candidate);
    if (title && !isGenericToolTitle(title)) {
      return title.length > 120 ? `${title.slice(0, 117).trimEnd()}...` : title;
    }
  }
  return null;
}

function extractCollabTaskText(value: unknown): string | null {
  if (Array.isArray(value)) {
    const parts = value
      .map((entry) => extractCollabTaskText(entry))
      .filter((entry): entry is string => entry !== null);
    return parts.length > 0 ? parts.join("\n") : null;
  }
  const direct = normalizeCollabTaskOutput(asTrimmedString(value));
  if (direct) {
    return direct;
  }
  const record = asRecord(value);
  if (!record) {
    return null;
  }
  return (
    extractCollabTaskText(record.content) ??
    extractCollabTaskText(record.text) ??
    extractCollabTaskText(record.output) ??
    extractCollabTaskText(record.result)
  );
}

function normalizeCollabTaskOutput(value: string | null): string | null {
  const output = value ? stripTrailingExitCode(value).output : null;
  if (!output) {
    return null;
  }
  const taskResultMatch = /<task_result>\s*([\s\S]*?)\s*<\/task_result>/i.exec(output);
  if (taskResultMatch?.[1]) {
    return taskResultMatch[1].trim() || null;
  }
  const unwrappedTask = output
    .replace(/^<task\b[^>]*>\s*/i, "")
    .replace(/\s*<\/task>\s*$/i, "")
    .trim();
  return (unwrappedTask || output).trim() || null;
}

// ACP providers restart tool-call ids every turn; the server records the raw id as providerToolCallId.
export function hasTurnScopedProviderToolCallId(payload: Record<string, unknown> | null): boolean {
  return typeof asRecord(payload?.data)?.providerToolCallId === "string";
}

function inferSubagentActionTool(item: Record<string, unknown> | null): string | null {
  const directTool = asTrimmedString(item?.tool ?? item?.name);
  if (directTool) {
    return directTool;
  }

  const normalizedType = normalizeCollabIdentifier(asTrimmedString(item?.type));
  if (!normalizedType) {
    return null;
  }
  if (normalizedType.includes("spawn")) return "spawnAgent";
  if (normalizedType.includes("wait")) return "waitAgent";
  if (normalizedType.includes("close")) return "closeAgent";
  if (normalizedType.includes("resume")) return "resumeAgent";
  if (normalizedType.includes("interaction")) return "sendInput";
  return "spawnAgent";
}

export function summarizeSubagentAction(tool: string, count: number, translate?: typeof t): string {
  const normalizedTool = normalizeCollabIdentifier(tool) ?? "";
  const effectiveCount = Math.max(1, count);
  if (translate) {
    const messageKeys: Record<string, string> = {
      spawnagent: "chat:subagentsSpawning",
      wait: "chat:subagentsWaiting",
      waitagent: "chat:subagentsWaiting",
      closeagent: "chat:subagentsClosing",
      resumeagent: "chat:subagentsResuming",
      sendinput: "chat:subagentsUpdating",
    };
    const messageKey = messageKeys[normalizedTool];
    return messageKey
      ? translate(messageKey, { count: effectiveCount })
      : effectiveCount === 1
        ? translate("chat:agentActivity")
        : translate("chat:agentActivity2", { value0: effectiveCount });
  }
  const noun = pluralize(effectiveCount, "agent");
  switch (normalizedTool) {
    case "spawnagent":
      return `Spawning ${effectiveCount} ${noun}`;
    case "wait":
    case "waitagent":
      return `Waiting on ${effectiveCount} ${noun}`;
    case "closeagent":
      return `Closing ${effectiveCount} ${noun}`;
    case "resumeagent":
      return `Resuming ${effectiveCount} ${noun}`;
    case "sendinput":
      return `Updating ${noun}`;
    default:
      return effectiveCount === 1 ? "Agent activity" : `Agent activity (${effectiveCount})`;
  }
}

export function extractCollabAction(
  payload: Record<string, unknown> | null,
  subagents: ReadonlyArray<WorkLogSubagent>,
): (WorkLogSubagentAction & { count: number }) | undefined {
  const itemType = extractWorkLogItemType(payload);
  if (itemType !== "collab_agent_tool_call") {
    return undefined;
  }

  const item = collabPayloadItem(payload);
  const itemInput = asRecord(item?.input);
  const tool = inferSubagentActionTool(item);
  const status = asTrimmedString(item?.status ?? payload?.status) ?? "in_progress";
  const model = asTrimmedString(
    item?.model ??
      item?.modelName ??
      item?.model_name ??
      item?.requestedModel ??
      item?.requested_model,
  );
  const prompt = asTrimmedString(
    item?.prompt ?? item?.task ?? item?.message ?? itemInput?.prompt ?? itemInput?.description,
  );
  const agentStates = decodeSubagentAgentStates(item);
  const receiverThreadIds = decodeSubagentReceiverThreadIds(item);
  const count = Math.max(
    subagents.length,
    receiverThreadIds.length,
    Object.keys(agentStates).length,
  );

  if (!tool && !model && !prompt && count === 0) {
    return undefined;
  }

  return {
    tool: tool ?? "spawnAgent",
    status,
    summaryText: summarizeSubagentAction(tool ?? "spawnAgent", count),
    count,
    ...(model ? { model } : {}),
    ...(prompt ? { prompt } : {}),
  };
}

export function extractCollabSubagents(
  payload: Record<string, unknown> | null,
): ReadonlyArray<WorkLogSubagent> {
  const itemType = extractWorkLogItemType(payload);
  if (itemType !== "collab_agent_tool_call") {
    return [];
  }

  const item = collabPayloadItem(payload);
  if (!item) {
    return [];
  }

  const receiverThreadIds = decodeSubagentReceiverThreadIds(item);
  const receiverAgents = decodeSubagentReceiverAgents(item, receiverThreadIds).map((agent) => {
    const receiverAgent: WorkLogSubagent = {
      threadId: agent.providerThreadId,
      providerThreadId: agent.providerThreadId,
    };
    if (agent.agentId) receiverAgent.agentId = agent.agentId;
    if (agent.nickname) receiverAgent.nickname = agent.nickname;
    if (agent.role) receiverAgent.role = agent.role;
    if (agent.model) receiverAgent.model = agent.model;
    if (agent.effort) receiverAgent.effort = agent.effort;
    if (agent.background) receiverAgent.background = agent.background;
    if (agent.prompt) receiverAgent.prompt = agent.prompt;
    return receiverAgent;
  });

  const agentStates = decodeSubagentAgentStates(item);
  if (receiverAgents.length > 0 || Object.keys(agentStates).length > 0) {
    const mergedByThreadId = new Map<string, WorkLogSubagent>();
    for (const agent of receiverAgents) {
      mergedByThreadId.set(agent.threadId, agent);
    }
    for (const [threadId, state] of Object.entries(agentStates)) {
      const previous = mergedByThreadId.get(threadId);
      mergedByThreadId.set(threadId, {
        threadId,
        providerThreadId: previous?.providerThreadId ?? threadId,
        ...previous,
        ...(state.agentId ? { agentId: state.agentId } : {}),
        ...(state.nickname ? { nickname: state.nickname } : {}),
        ...(state.role ? { role: state.role } : {}),
        ...(state.model ? { model: state.model } : {}),
        ...(state.prompt ? { prompt: state.prompt } : {}),
        ...(state.status ? { rawStatus: state.status } : {}),
        ...(state.message ? { latestUpdate: state.message } : {}),
      });
    }
    return [...mergedByThreadId.values()];
  }

  const singularThreadId =
    receiverThreadIds[0] ??
    asTrimmedString(
      item.receiverThreadId ?? item.receiver_thread_id ?? item.threadId ?? item.thread_id,
    );
  if (!singularThreadId) {
    const fallbackIdentity = extractSubagentIdentityHints(item).find(
      (entry) => entry.providerThreadId !== undefined,
    );
    if (!fallbackIdentity?.providerThreadId) {
      return [];
    }
    return [
      {
        threadId: fallbackIdentity.providerThreadId,
        providerThreadId: fallbackIdentity.providerThreadId,
        ...(fallbackIdentity.agentId ? { agentId: fallbackIdentity.agentId } : {}),
        ...(fallbackIdentity.nickname ? { nickname: fallbackIdentity.nickname } : {}),
        ...(fallbackIdentity.role ? { role: fallbackIdentity.role } : {}),
        ...(fallbackIdentity.model ? { model: fallbackIdentity.model } : {}),
        ...(fallbackIdentity.effort ? { effort: fallbackIdentity.effort } : {}),
        ...(fallbackIdentity.background ? { background: fallbackIdentity.background } : {}),
        ...(fallbackIdentity.prompt ? { prompt: fallbackIdentity.prompt } : {}),
        ...(fallbackIdentity.status ? { rawStatus: fallbackIdentity.status } : {}),
        ...(fallbackIdentity.message ? { latestUpdate: fallbackIdentity.message } : {}),
      },
    ];
  }
  return [
    {
      threadId: singularThreadId,
      providerThreadId: singularThreadId,
      agentId:
        asTrimmedString(item.agentId ?? item.agent_id ?? item.newAgentId ?? item.new_agent_id) ??
        undefined,
      nickname:
        asTrimmedString(
          item.newAgentNickname ??
            item.new_agent_nickname ??
            item.agentNickname ??
            item.agent_nickname ??
            item.receiverAgentNickname ??
            item.receiver_agent_nickname,
        ) ?? undefined,
      role:
        asTrimmedString(
          item.receiverAgentRole ??
            item.receiver_agent_role ??
            item.newAgentRole ??
            item.new_agent_role ??
            item.agentRole ??
            item.agent_role ??
            item.agentType ??
            item.agent_type,
        ) ?? undefined,
      model:
        asTrimmedString(
          item.model ??
            item.modelName ??
            item.model_name ??
            item.requestedModel ??
            item.requested_model,
        ) ?? undefined,
      effort: asTrimmedString(item.effort) ?? undefined,
      background: item.background === true ? true : undefined,
      prompt: asTrimmedString(item.prompt ?? item.task ?? item.message) ?? undefined,
    },
  ];
}

function normalizeCommandValue(value: unknown): string | null {
  const direct = asTrimmedString(value);
  if (direct) {
    return direct;
  }
  if (!Array.isArray(value)) {
    return null;
  }
  const parts = value
    .map((entry) => asTrimmedString(entry))
    .filter((entry): entry is string => entry !== null);
  return parts.length > 0 ? parts.join(" ") : null;
}

function asCommandArgumentRecord(value: unknown): Record<string, unknown> | null {
  const direct = asRecord(value);
  if (direct) {
    return direct;
  }
  const text = asTrimmedString(value);
  if (!text || !text.startsWith("{")) {
    return null;
  }
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

function isCommandLikeDetail(payload: Record<string, unknown> | null): boolean {
  if (!payload) {
    return false;
  }
  const itemType = extractWorkLogItemType(payload);
  if (itemType === "command_execution") {
    return true;
  }
  const requestKind = extractWorkLogRequestKind(payload);
  if (requestKind === "command") {
    return true;
  }
  const normalizedTitle = normalizeCompactToolLabel(asTrimmedString(payload.title) ?? "");
  return normalizedTitle === "Ran command" || normalizedTitle === "Command run";
}

interface CommandAction {
  type: string;
  command?: string;
  name?: string;
  path?: string;
  query?: string;
}

interface CommandActionDisplay {
  title: string;
  preview?: string;
}

function makeCommandActionDisplay(
  title: string,
  preview: string | undefined,
): CommandActionDisplay {
  return preview === undefined ? { title } : { title, preview };
}

export function extractToolCommand(
  payload: Record<string, unknown> | null,
  commandAction: CommandAction | null = extractPrimaryCommandAction(payload),
): { command: string | null; rawCommand: string | null } {
  const data = asRecord(payload?.data);
  const item = asRecord(data?.item);
  const itemResult = asRecord(item?.result);
  const itemInput = asRecord(item?.input);
  const itemArguments = asCommandArgumentRecord(item?.arguments ?? item?.args ?? item?.params);
  const itemCall = asRecord(item?.call);
  const itemFunction = asRecord(item?.function);
  const dataInput = asRecord(data?.input);
  const dataArguments = asCommandArgumentRecord(data?.arguments ?? data?.args ?? data?.params);
  const rawInput = asCommandArgumentRecord(data?.rawInput);
  if (hasTurnScopedProviderToolCallId(payload)) {
    // Older ACP events copied backticked read/search targets into data.command; sparse starts may omit the kind before a completion.
    const kind = data?.kind;
    const legacyTarget =
      /^(?:read(?:ing)?|find(?:ing)?|found|search(?:ing|ed)?)\s+`([^`]+)`/iu.exec(
        asTrimmedString(payload?.title) ?? "",
      )?.[1];
    const hasLegacyTitleCommand =
      (kind === undefined || kind === "other") &&
      legacyTarget !== undefined &&
      asTrimmedString(data?.command) === legacyTarget.trim() &&
      !normalizeCommandValue(rawInput?.command) &&
      !normalizeCommandValue(rawInput?.cmd) &&
      !asTrimmedString(rawInput?.executable);
    if (kind === "read" || kind === "search" || hasLegacyTitleCommand) {
      return { command: null, rawCommand: null };
    }
  }
  const detailCommand =
    isCommandLikeDetail(payload) && typeof payload?.detail === "string"
      ? stripTrailingExitCode(payload.detail).output
      : null;
  const rawCommandCandidates = [
    item?.command,
    item?.cmd,
    itemInput?.command,
    itemInput?.cmd,
    itemArguments?.command,
    itemArguments?.cmd,
    itemCall?.command,
    itemCall?.cmd,
    itemFunction?.arguments,
    itemResult?.command,
    itemResult?.cmd,
    data?.command,
    data?.cmd,
    dataInput?.command,
    dataInput?.cmd,
    dataArguments?.command,
    dataArguments?.cmd,
    rawInput?.command,
    rawInput?.cmd,
    item?.text,
    item?.summary,
    detailCommand,
  ];
  const rawCommand =
    rawCommandCandidates
      .map((candidate) => normalizeCommandValue(candidate))
      .find((candidate) => candidate !== null) ?? null;
  const command =
    normalizeCommandValue(commandAction?.command) ??
    rawCommandCandidates
      .map((candidate) => normalizeCommandValue(candidate))
      .find((candidate) => candidate !== null) ??
    null;
  return {
    command,
    rawCommand: rawCommand && rawCommand !== command ? rawCommand : null,
  };
}

export function extractToolTitle(payload: Record<string, unknown> | null): string | null {
  return asTrimmedString(payload?.title);
}

export function extractPrimaryCommandAction(
  payload: Record<string, unknown> | null,
): CommandAction | null {
  const data = asRecord(payload?.data);
  const item = asRecord(data?.item);
  const actions = collectCommandActions(payload, data, item);
  for (const action of actions) {
    const actionRecord = asRecord(action);
    if (!actionRecord) {
      continue;
    }
    const type = asTrimmedString(actionRecord.type) ?? "unknown";
    const command = asTrimmedString(actionRecord.command) ?? undefined;
    const name = asTrimmedString(actionRecord.name) ?? undefined;
    const path = asTrimmedString(actionRecord.path) ?? undefined;
    const query = asTrimmedString(actionRecord.query) ?? undefined;
    if (command || name || path || query || type !== "unknown") {
      return {
        type,
        ...(command ? { command } : {}),
        ...(name ? { name } : {}),
        ...(path ? { path } : {}),
        ...(query ? { query } : {}),
      };
    }
  }
  return null;
}

// Codex has emitted commandActions on the item and the surrounding raw payload; scan nearby envelopes before generic command text.
function collectCommandActions(
  payload: Record<string, unknown> | null,
  data: Record<string, unknown> | null,
  item: Record<string, unknown> | null,
): ReadonlyArray<unknown> {
  const candidates = [
    item?.commandActions,
    asCommandArgumentRecord(item?.arguments ?? item?.args ?? item?.params)?.commandActions,
    data?.commandActions,
    asCommandArgumentRecord(data?.arguments ?? data?.args ?? data?.params)?.commandActions,
    asCommandArgumentRecord(data?.rawInput)?.commandActions,
    asCommandArgumentRecord(data?.input)?.commandActions,
    payload?.commandActions,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      return candidate;
    }
  }
  return [];
}

export function deriveCommandActionDisplay(
  action: CommandAction | null,
  activityKind: OrchestrationThreadActivity["kind"],
): CommandActionDisplay | null {
  if (!action) {
    return null;
  }
  const running = activityKind !== "tool.completed";
  switch (normalizeCommandActionType(action.type)) {
    case "read":
    case "readfile":
      return makeCommandActionDisplay(running ? "Reading" : "Read", commandActionTarget(action));
    case "search":
    case "find":
      return makeCommandActionDisplay(
        running ? "Searching" : "Searched",
        commandActionSearchPreview(action),
      );
    case "listfiles":
      return makeCommandActionDisplay(
        running ? "Listing" : "Listed",
        commandActionListPreview(action),
      );
    default:
      return null;
  }
}

function normalizeCommandActionType(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function commandActionTarget(action: CommandAction): string | undefined {
  return action.name ?? compactWorkLogPath(action.path) ?? undefined;
}

function commandActionSearchPreview(action: CommandAction): string | undefined {
  const query = action.query ?? action.name;
  const path = compactWorkLogPath(action.path);
  if (query && path) {
    return `for ${query} in ${path}`;
  }
  if (query) {
    return `for ${query}`;
  }
  if (path) {
    return `in ${path}`;
  }
  return commandActionTarget(action);
}

function commandActionListPreview(action: CommandAction): string | undefined {
  return compactWorkLogPath(action.path) ?? action.name ?? undefined;
}

function compactWorkLogPath(value: string | undefined): string | null {
  if (!value) {
    return null;
  }
  if (value === ".") {
    return "current directory";
  }
  if (value === "..") {
    return "parent directory";
  }
  const parts = value.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) {
    return value;
  }
  return parts.slice(-2).join("/");
}

export function extractToolName(payload: Record<string, unknown> | null): string | null {
  const data = asRecord(payload?.data);
  const item = asRecord(data?.item);
  const itemInput = asRecord(item?.input);
  const dataInvocation = asRecord(data?.invocation);
  const itemInvocation = asRecord(item?.invocation);
  // ACP adapters keep the provider-native name in rawInput (e.g. Grok's `read_file`/`bash`); only Computer names reach data.toolName.
  const rawInput = asRecord(data?.rawInput);
  const candidates = [
    payload?.toolName,
    data?.toolName,
    data?.tool,
    rawInput?._toolName,
    rawInput?.toolName,
    rawInput?.tool_name,
    dataInvocation?.tool,
    dataInvocation?.toolName,
    item?.toolName,
    item?.tool,
    item?.name,
    itemInvocation?.tool,
    itemInvocation?.toolName,
    itemInput?.toolName,
  ];
  for (const candidate of candidates) {
    const normalized = asTrimmedString(candidate);
    if (normalized) {
      return normalized;
    }
  }
  return null;
}

export function extractNestedToolCalls(
  payload: Record<string, unknown> | null,
): ReadonlyArray<WorkLogNestedToolCall> {
  const data = asRecord(payload?.data);
  const state = asRecord(data?.state);
  const metadata = asRecord(state?.metadata) ?? asRecord(data?.metadata);
  const candidates = [metadata?.toolCalls, data?.toolCalls];
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) {
      continue;
    }
    const calls: WorkLogNestedToolCall[] = [];
    for (const item of candidate) {
      const record = asRecord(item);
      const tool = asTrimmedString(record?.tool ?? record?.toolName ?? record?.name);
      if (!tool) {
        continue;
      }
      const status = asTrimmedString(record?.status);
      const input = asRecord(record?.input);
      calls.push({
        tool,
        ...(status ? { status } : {}),
        ...(input ? { input } : {}),
      });
    }
    if (calls.length > 0) {
      return calls;
    }
  }
  return [];
}

export function isCodeModeToolEntry(toolName: string | null, title: string | null): boolean {
  if (isCodeModeToolName(toolName)) {
    return true;
  }
  const normalizedTitle = title?.toLowerCase().replace(/[^a-z]/g, "") ?? "";
  return normalizedTitle === "execute" || normalizedTitle === "codemode";
}

export function isCodeModeGenericTitle(title: string | null): boolean {
  if (!title) {
    return true;
  }
  const normalized = title.toLowerCase().replace(/[^a-z]/g, "");
  return normalized === "execute" || normalized === "codemode" || isGenericToolTitle(title);
}

function humanizeNestedToolName(value: string): string {
  const pair = humanizeMcpToolPair(value);
  if (pair) {
    return pair;
  }
  const words = value.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  return words.length === 0 ? value : `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

export function describeNestedToolCalls(
  calls: ReadonlyArray<WorkLogNestedToolCall>,
): string | null {
  const counts = new Map<string, number>();
  for (const call of calls) {
    const label = humanizeNestedToolName(call.tool);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const labels = [...counts.entries()];
  if (labels.length === 0) {
    return null;
  }
  if (labels.length === 1) {
    const [label, count] = labels[0]!;
    return count > 1 ? `${label} ×${count}` : label;
  }
  const visible = labels.slice(0, 2).map(([label]) => label);
  const remaining = labels.slice(2).reduce((total, [, count]) => total + count, 0);
  return remaining > 0 ? `${visible.join(", ")} +${remaining}` : visible.join(", ");
}

export function deriveComputerToolDescription(
  input: {
    activity: OrchestrationThreadActivity;
    payload: Record<string, unknown> | null;
    toolName: string | null;
    title: string | null;
  },
  translate: typeof t = sourceTranslate,
) {
  if (input.payload?.approvalScope === "computer-foreground") {
    return {
      summary: translate(
        input.activity.kind === "approval.requested"
          ? "chat:askedToShowComputerOnScreen"
          : input.payload.decision === "accept"
            ? "chat:computerAllowedOnScreen"
            : input.payload.decision === "decline"
              ? "chat:computerKeptInTheBackground"
              : "chat:onScreenRequestCancelled",
      ),
    };
  }
  if (
    input.payload?.approvalScope === "computer-task" ||
    input.payload?.approvalScope === "device-task"
  ) {
    const keys =
      input.payload.approvalScope === "device-task"
        ? {
            requested: "common:deviceTaskApprovalRequested",
            accepted: "common:deviceTaskApproved",
            declined: "common:deviceTaskDeclined",
            cancelled: "common:deviceTaskApprovalCancelled",
          }
        : {
            requested: "common:computerTaskApprovalRequested",
            accepted: "common:computerTaskApproved",
            declined: "common:computerTaskDeclined",
            cancelled: "common:computerTaskApprovalCancelled",
          };
    return {
      summary: translate(
        input.activity.kind === "approval.requested"
          ? keys.requested
          : input.payload.decision === "accept"
            ? keys.accepted
            : input.payload.decision === "decline"
              ? keys.declined
              : keys.cancelled,
      ),
    };
  }
  if (!computerToolName(input.toolName)) {
    return null;
  }
  const explicitTitle = normalizeCompactToolLabel(input.title ?? "");
  if (
    explicitTitle.length > 0 &&
    !isGenericToolTitle(explicitTitle) &&
    !computerToolName(explicitTitle)
  ) {
    return null;
  }
  const progressTitle = normalizeCompactToolLabel(input.activity.summary);
  if (
    input.activity.kind === "tool.updated" &&
    progressTitle.length > 0 &&
    !isGenericToolTitle(progressTitle) &&
    !computerToolName(progressTitle)
  ) {
    return { summary: progressTitle };
  }
  return describeComputerToolCall(
    {
      toolName: input.toolName,
      args: extractComputerToolArgs(input.payload) ?? undefined,
    },
    translate,
  );
}

function extractComputerToolArgs(
  payload: Record<string, unknown> | null,
): Readonly<Record<string, unknown>> | null {
  if (!payload) {
    return null;
  }
  const data = asRecord(payload.data);
  const item = asRecord(data?.item);
  const dataInvocation = asRecord(data?.invocation);
  const itemInvocation = asRecord(item?.invocation);
  const dataInput = asRecord(data?.input);
  const itemInput = asRecord(item?.input);
  const candidates = [
    item?.arguments,
    itemInput?.arguments,
    itemInput?.args,
    item?.input,
    itemInvocation?.arguments,
    itemInvocation?.input,
    dataInvocation?.arguments,
    dataInvocation?.input,
    data?.arguments,
    dataInput?.arguments,
    dataInput?.args,
    data?.input,
    data?.rawInput,
    payload.arguments,
    payload.input,
  ];
  for (const candidate of candidates) {
    const args = asArgumentRecord(candidate);
    if (args) {
      return args;
    }
  }
  return parseHistoricalToolParamsDisplay(payload.toolParamsDisplay);
}

function asArgumentRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      return asArgumentRecord(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseHistoricalToolParamsDisplay(value: unknown): Record<string, unknown> | null {
  const record = asArgumentRecord(value);
  if (record) {
    return record;
  }
  if (!Array.isArray(value)) {
    return null;
  }
  const result: Record<string, unknown> = {};
  for (const entry of value) {
    const row = asRecord(entry);
    const name = asTrimmedString(row?.name ?? row?.display_name ?? row?.displayName);
    if (name) {
      result[name] = row?.value;
    }
  }
  return Object.keys(result).length > 0 ? result : null;
}

// Older servers stored Claude tool heartbeats under synthetic ids, so each 30 s became an unsettled row; fold them back.
const LEGACY_TOOL_HEARTBEAT_ID = /^(.+)-heartbeat-\d+$/u;

export function extractToolCallId(payload: Record<string, unknown> | null): string | null {
  const data = asRecord(payload?.data);
  const item = asRecord(data?.item);
  const progressToolUseId = data?.toolCallId == null ? asTrimmedString(data?.toolUseId) : null;
  if (progressToolUseId !== null) {
    return LEGACY_TOOL_HEARTBEAT_ID.exec(progressToolUseId)?.[1] ?? progressToolUseId;
  }
  return asTrimmedString(
    data?.toolCallId ?? data?.toolUseId ?? data?.callID ?? data?.callId ?? item?.id,
  );
}

export function extractWorkLogItemType(
  payload: Record<string, unknown> | null,
): WorkLogEntry["itemType"] | undefined {
  const topLevel = payload?.itemType;
  if (typeof topLevel === "string" && isToolLifecycleItemType(topLevel)) {
    return topLevel;
  }
  const data = asRecord(payload?.data);
  const item = asRecord(data?.item);
  const nested = data?.itemType ?? item?.type ?? item?.kind ?? payload?.type ?? payload?.kind;
  if (typeof nested === "string" && isToolLifecycleItemType(nested)) {
    return nested;
  }
  return undefined;
}

export function extractWorkLogRequestKind(
  payload: Record<string, unknown> | null,
): WorkLogEntry["requestKind"] | undefined {
  if (
    payload?.requestKind === "command" ||
    payload?.requestKind === "file-read" ||
    payload?.requestKind === "file-change" ||
    payload?.requestKind === "permissions" ||
    payload?.requestKind === "tool"
  ) {
    return payload.requestKind;
  }
  return approvalRequestKindFromRequestType(payload?.requestType) ?? undefined;
}

function pushChangedFile(target: string[], seen: Set<string>, value: unknown) {
  const normalized = asTrimmedString(value);
  if (!normalized || !isLikelyFilePath(normalized) || seen.has(normalized)) {
    return;
  }
  seen.add(normalized);
  target.push(normalized);
}

function isLikelyFilePath(value: string): boolean {
  if (/^(?:file|vscode|cursor):\/\//iu.test(value)) {
    return true;
  }
  if (value.startsWith("/") || value.startsWith("./") || value.startsWith("../")) {
    return true;
  }
  if (/^[A-Za-z]:[\\/]/u.test(value)) {
    return true;
  }
  if (value.includes("/") || value.includes("\\")) {
    return true;
  }
  return /^[^\s/\\]+\.[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(value);
}

function collectChangedFiles(value: unknown, target: string[], seen: Set<string>, depth: number) {
  if (depth > 4 || target.length >= 12) {
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectChangedFiles(entry, target, seen, depth + 1);
      if (target.length >= 12) {
        return;
      }
    }
    return;
  }

  const record = asRecord(value);
  if (!record) {
    return;
  }

  pushChangedFile(target, seen, record.path);
  pushChangedFile(target, seen, record.file);
  pushChangedFile(target, seen, record.file_path);
  pushChangedFile(target, seen, record.filepath);
  pushChangedFile(target, seen, record.filePath);
  pushChangedFile(target, seen, record.relativePath);
  pushChangedFile(target, seen, record.filename);
  pushChangedFile(target, seen, record.newPath);
  pushChangedFile(target, seen, record.oldPath);

  for (const nestedKey of [
    "item",
    "result",
    "input",
    "rawInput",
    "rawOutput",
    "data",
    "location",
    "locations",
    "changes",
    "files",
    "file",
    "edits",
    "patch",
    "patches",
    "operations",
  ]) {
    if (!(nestedKey in record)) {
      continue;
    }
    collectChangedFiles(record[nestedKey], target, seen, depth + 1);
    if (target.length >= 12) {
      return;
    }
  }
}

export function extractChangedFiles(payload: Record<string, unknown> | null): string[] {
  const changedFiles: string[] = [];
  const seen = new Set<string>();
  collectChangedFiles(asRecord(payload?.data), changedFiles, seen, 0);
  return changedFiles;
}
