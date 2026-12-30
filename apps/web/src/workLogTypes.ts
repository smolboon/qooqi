import {
  MATE_REPORT_MESSAGE_PREFIX,
  type ComputerBuildSignature,
  type ComputerPermission,
  type InlineVisualActivityPayload,
  type MateCardOutcome,
  type ModelSelection,
  type OrchestrationThreadActivity,
  type ProviderKind,
  type SecretRequestStatus,
  type ToolLifecycleItemType,
  type TurnId,
} from "@qooqi/contracts";
import { type ApprovalRequestKind } from "@qooqi/shared/threadSummary";
import { stripTrailingToolExitCode } from "@qooqi/shared/toolOutputSummary";
import { t } from "~/i18n";

import { type FastModeNotice } from "./lib/fastModeState";
import { type WorkLogToolDetails } from "./lib/toolCallDetails";
import { type QooqiMcpToolStatus } from "./lib/toolCallLabel";
import type { ChatMessage, ProposedPlan } from "./types";

export const isMatesReportMessageId = (id: string) => id.startsWith(MATE_REPORT_MESSAGE_PREFIX);
export type WorkLogRequestKind = ApprovalRequestKind;

export const SESSION_CONTEXT_RECAP_PREVIEW_MAX_CHARS = 600;
export const sourceTranslate: typeof t = (message, values) => t(message, { ...values, lng: "en" });

export interface ProviderHandoffInfo {
  status: "completed" | "failed";
  sourceProvider: ProviderKind;
  sourceModel: string;
  targetProvider: ProviderKind;
  targetModel: string;
  sourceModelSelection: ModelSelection;
  targetModelSelection: ModelSelection;
  contextText: string | null;
  failureDetail: string | null;
  blockedByBackgroundTasks?: boolean;
  sourceFastModeNotice?: FastModeNotice | null;
  targetFastModeNotice?: FastModeNotice | null;
}

export type ProviderContextLifecycleReason =
  | "conversation-rebuilt"
  | "fork-from-earlier-turn"
  | "fresh-session"
  | "interrupt-escalation"
  | "native-history-unavailable"
  | "native-resume-failed";

export interface ProviderContextLifecycleInfo {
  provider: ProviderKind;
  nativeHistory: "available" | "unavailable";
  restartReason: ProviderContextLifecycleReason;
  sessionRestarted: boolean;
  recapInjected: boolean;
  recapCharacters: number;
  recapPreview: string | null;
  recapPreviewTruncated: boolean;
}

export interface WorkLogComputerSetupRequired {
  missing: readonly ComputerPermission[];
  /** Only an adhoc build gets the stale-grant explanation: System Settings can show the switch on while the grant does not apply. */
  buildSignature?: ComputerBuildSignature;
  /** Absent means the tccutil advice is withheld: a guessed identifier resets a different Qooqi's grants. */
  bundleId?: string;
}

export interface WorkLogSecretRequest {
  requestId: string;
  label: string;
  reason: string;
  url?: string;
  placeholder?: string;
  status?: SecretRequestStatus;
}

export interface WorkLogNestedToolCall {
  tool: string;
  status?: string;
  input?: Record<string, unknown>;
}

export interface WorkLogEntry {
  id: string;
  createdAt: string;
  /** Server-created rows have no provider sequence; their orchestration sequence is another counter, so they order by createdAt. */
  sequence?: number;
  turnId?: TurnId | null;
  label: string;
  detail?: string;
  command?: string;
  rawCommand?: string;
  preview?: string;
  changedFiles?: ReadonlyArray<string>;
  tone: "thinking" | "tool" | "info" | "error";
  toolTitle?: string;
  displayToolTitle?: string;
  toolName?: string;
  mcpServer?: string;
  /** OpenCode reports only the outer execute call; the real MCP tools live in its provider metadata. */
  nestedToolCalls?: ReadonlyArray<WorkLogNestedToolCall>;
  toolCallId?: string;
  toolStatus?: QooqiMcpToolStatus;
  toolDeclined?: true;
  liveActivity?: WorkLogLiveActivity;
  toolDetails?: WorkLogToolDetails;
  itemType?: ToolLifecycleItemType;
  requestKind?: WorkLogRequestKind;
  grantedCommandApproval?: true;
  subagents?: ReadonlyArray<WorkLogSubagent>;
  subagentAction?: WorkLogSubagentAction;
  subagentRun?: WorkLogSubagentRun;
  automation?: WorkLogAutomation;
  connectorProposalId?: string;
  swarmId?: string;
  secretRequest?: WorkLogSecretRequest;
  qooqiThreadCreation?: WorkLogQooqiThreadCreation;
  canvasTurn?: WorkLogCanvasTurn;
  qooqiWorkerNotice?: WorkLogQooqiWorkerNotice;
  matesNotice?: WorkLogMatesNotice;
  ruleAllowedCommand?: string;
  taskList?: ReadonlyArray<TaskListTaskSnapshot>;
  monitorNotification?: {
    taskId: string;
    name: string;
    output: string;
    outcome: "updated" | "completed" | "failed" | "stopped";
    midTurn?: true;
  };
  backgroundTaskCompletion?: WorkLogBackgroundTaskCompletion;
  backgroundTask?: WorkLogBackgroundTask;
  subagentProgress?: WorkLogSubagentProgress;
  computerControlDenied?: WorkLogComputerControlDenied;
  computerSetupRequired?: WorkLogComputerSetupRequired;
  providerContextLifecycle?: ProviderContextLifecycleInfo;
  providerHandoff?: ProviderHandoffInfo;
  turnFailure?: {
    cause: string;
    message: string;
    errorCode?: string;
    provider?: string;
    usageLimit?: boolean;
    loginExpired?: boolean;
  };
  userInputExchange?: ReadonlyArray<WorkLogUserInputExchangeItem>;
  inlineVisual?: InlineVisualActivityPayload;
  activityKind?: OrchestrationThreadActivity["kind"];
  codexReasoning?: true;
  nativeEventType?: string;
}

export interface WorkLogUserInputExchangeItem {
  id: string;
  header: string;
  question: string;
  options: ReadonlyArray<string>;
  answer: string | null;
}

export type WorkLogLiveActivityState =
  | "starting"
  | "thinking"
  | "running_tool"
  | "waiting"
  | "streaming"
  | "completed"
  | "failed"
  | "cancelled";

export interface WorkLogLiveActivity {
  state: WorkLogLiveActivityState;
  inspection?: { kind: "read" } | { kind: "search"; pattern: string | null };
  label: string;
  startedAt?: string;
  lastActivityAt: string;
  detail?: string;
  progress?: number;
  elapsedSeconds?: number;
}

export interface WorkLogAutomation {
  id: string;
  name: string;
  cadenceLabel: string;
  proposalState?: "pending" | "accepted" | "dismissed";
}

export interface WorkLogComputerControlDenied {
  toolName: string | null;
}

export interface WorkLogQooqiCreatedThread {
  threadId: string;
  title: string;
  provider: ProviderKind;
  model: string;
  environment: "local" | "worktree";
  status: string;
}

export interface WorkLogCanvasTurn {
  workId: string;
  workTitle: string;
  pageId: string;
  turnId: string | null;
}

export interface WorkLogQooqiThreadCreation {
  operationId: string;
  requestedCount: number;
  createdCount: number;
  threads: ReadonlyArray<WorkLogQooqiCreatedThread>;
  environmentId?: string;
  hostName?: string;
}

export interface WorkLogQooqiWorkerNoticeThread {
  threadId: string;
  title: string;
  outcome: string | null;
  result: string | null;
  pr: string | null;
  projectId: string | null;
}

export interface WorkLogBackgroundTaskCompletion {
  taskId: string;
  taskType: string | null;
  description: string | null;
  outcome?: WorkLogBackgroundTaskOutcome;
}

export type WorkLogBackgroundTaskOutcome = "finished" | "failed" | "stopped";

export interface WorkLogBackgroundTask {
  taskId: string;
  taskType: string | null;
  description: string | null;
  command: string | null;
  status: "running" | WorkLogBackgroundTaskOutcome;
  startedAt: string;
  completedAt: string | null;
  completionActivityId?: string;
  exitCode: number | null;
}

export interface WorkLogSubagentProgress {
  toolUseId: string;
  invocationId?: string;
  title: string | null;
  outcome?: "completed" | "failed" | "stopped";
}

export interface WorkLogMatesNotice {
  readonly kind: string;
  readonly payload: unknown;
  readonly resolution?: MatesCardAnswer;
}

export interface MatesCardAnswer {
  readonly optionId: string;
  readonly label: string;
  readonly outcome?: MateCardOutcome;
}

export interface WorkLogQooqiWorkerNotice {
  kind: "settled" | "stuck" | "needs-you" | "rollup";
  marker: string | null;
  phrase: string | null;
  threads: ReadonlyArray<WorkLogQooqiWorkerNoticeThread>;
  actions?: ReadonlyArray<"retry" | "stop" | "open">;
}

export interface WorkLogSubagent {
  threadId: string;
  providerThreadId?: string | undefined;
  resolvedThreadId?: string | undefined;
  agentId?: string | undefined;
  nickname?: string | undefined;
  role?: string | undefined;
  model?: string | undefined;
  effort?: string | undefined;
  background?: boolean | undefined;
  prompt?: string | undefined;
  rawStatus?: string | undefined;
  latestUpdate?: string | undefined;
  title?: string | undefined;
  statusLabel?: string | undefined;
  isActive?: boolean | undefined;
}

export interface WorkLogSubagentRunMember {
  key: string;
  launchedAt: string;
  latestStep: string | null;
  outcome: "completed" | "failed" | "stopped" | null;
  failure: string | null;
  settledAt: string | null;
  nextLaunchedAt?: string;
}

export interface WorkLogSubagentRun {
  entryIds?: ReadonlyArray<string>;
  members: ReadonlyArray<WorkLogSubagentRunMember>;
}

export interface WorkLogSubagentAction {
  tool: string;
  status: string;
  summaryText: string;
  model?: string | undefined;
  prompt?: string | undefined;
}

export interface DerivedWorkLogEntry extends WorkLogEntry {
  activityKind: OrchestrationThreadActivity["kind"];
  collapseKey?: string;
  collapseCommand?: string;
  toolName?: string;
  runtimeWarningRepeatCount?: number;
  runtimeWarningMessage?: string;
  suppressStandaloneCommandStart?: boolean;
  taskListHasTasks?: boolean;
  labelTranslation?: { message: string; values?: Record<string, unknown> } | undefined;
  taskListProgress?: { completed: number; total: number };
  subagentActionCount?: number;
  toolTitlePresentation?: ((translate: typeof t) => string) | undefined;
}

export interface SubagentTaskEnd {
  outcome: "completed" | "failed" | "stopped";
  endedAt: string;
  previous?: SubagentTaskEnd;
}

export interface TaskListTaskSnapshot {
  task: string;
  status: "pending" | "inProgress" | "completed";
}

export function isFileChangeWorkLogEntry(
  workEntry: Pick<WorkLogEntry, "itemType" | "requestKind">,
): boolean {
  return workEntry.requestKind === "file-change" || workEntry.itemType === "file_change";
}

export function isProviderFileEditWorkLogEntry(
  workEntry: Pick<WorkLogEntry, "changedFiles" | "itemType" | "requestKind">,
): boolean {
  if (workEntry.itemType === "file_change") {
    return true;
  }
  return workEntry.requestKind === "file-change" && (workEntry.changedFiles?.length ?? 0) > 0;
}

export type TimelineEntry =
  | {
      id: string;
      kind: "message";
      createdAt: string;
      message: ChatMessage;
    }
  | {
      id: string;
      kind: "message-segment";
      createdAt: string;
      sequence: number;
      message: ChatMessage;
      segmentIndex: number;
    }
  | {
      id: string;
      kind: "proposed-plan";
      createdAt: string;
      proposedPlan: ProposedPlan;
    }
  | {
      id: string;
      kind: "work";
      createdAt: string;
      sequence?: number;
      entry: WorkLogEntry;
    };

// Check derived entries, not raw activities: providers attach receiver metadata on a later update that merges into the entry.
export function isRoutedSubagentWorkEntry(
  entry: Pick<WorkLogEntry, "itemType" | "subagents" | "subagentAction">,
) {
  if (entry.itemType !== "collab_agent_tool_call") {
    return false;
  }
  if ((entry.subagents?.length ?? 0) > 0) {
    return true;
  }
  // Codex sends wait and close calls without receiver ids, so without this they read as bare Wait rows.
  return isSubagentStateOnlyWorkEntry(entry);
}

export function isSubagentStateOnlyWorkEntry(entry: Pick<WorkLogEntry, "subagentAction">): boolean {
  const tool = normalizeCollabIdentifier(entry.subagentAction?.tool ?? null);
  return tool !== null && SUBAGENT_STATE_ONLY_COLLAB_TOOLS.has(tool);
}

const SUBAGENT_STATE_ONLY_COLLAB_TOOLS: ReadonlySet<string> = new Set([
  "wait",
  "waitagent",
  "close",
  "closeagent",
  "subagentsettled",
]);

export function omitRoutedSubagentWorkEntries<Entry extends WorkLogEntry>(
  entries: ReadonlyArray<Entry>,
): ReadonlyArray<Entry> {
  const kept = entries.filter((entry) => !isRoutedSubagentWorkEntry(entry));
  return kept.length === entries.length ? entries : kept;
}

export function isMissingCheckpointBaselineActivity(
  activity: OrchestrationThreadActivity,
): boolean {
  if (activity.kind !== "checkpoint.baseline.skipped") return false;
  const checkpoint = asRecord(activity.payload)?.checkpointBaseline;
  return checkpoint !== "captured" && checkpoint !== "not-applicable";
}

export function isCodexRuntimeWarningType(nativeEventType: unknown): boolean {
  return nativeEventType === "codex.guardianWarning" || nativeEventType === "codex.warning";
}

export function stringSetsEqual(
  left: ReadonlySet<string> | undefined,
  right: ReadonlySet<string> | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.size !== right.size) return false;
  for (const item of left) {
    if (!right.has(item)) return false;
  }
  return true;
}

export function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function withProviderSequence(activity: OrchestrationThreadActivity): { sequence?: number } {
  return activity.sequence !== undefined && activity.sequenceSource !== "orchestration"
    ? { sequence: activity.sequence }
    : {};
}

export function isContextCompactionProgressLabel(label: string): boolean {
  return label === "Compacting context" || label === "Compacting conversation...";
}

export function isInProgressLiveActivityState(state: WorkLogLiveActivityState): boolean {
  return (
    state === "starting" ||
    state === "thinking" ||
    state === "running_tool" ||
    state === "waiting" ||
    state === "streaming"
  );
}

export function isRenderableToolLifecycleActivity(
  kind: OrchestrationThreadActivity["kind"],
): kind is "tool.started" | "tool.updated" | "tool.completed" {
  return kind === "tool.started" || kind === "tool.updated" || kind === "tool.completed";
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

export function asComputerPermissions(value: unknown): readonly ComputerPermission[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is ComputerPermission =>
      entry === "accessibility" || entry === "screenRecording",
  );
}

export function asComputerBuildSignature(value: unknown): ComputerBuildSignature | undefined {
  return value === "adhoc" || value === "signed" ? value : undefined;
}

export function asTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function firstFiniteNumber(...values: unknown[]): number | undefined {
  return values.find(
    (value): value is number => typeof value === "number" && Number.isFinite(value),
  );
}

export function normalizeCollabIdentifier(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  return value.trim().toLowerCase().replaceAll("_", "").replaceAll("-", "");
}

export function collabPayloadItem(
  payload: Record<string, unknown> | null,
): Record<string, unknown> | null {
  const data = asRecord(payload?.data);
  return asRecord(data?.item) ?? data;
}

export function stripTrailingExitCode(value: string): {
  output: string | null;
  exitCode?: number | undefined;
} {
  return stripTrailingToolExitCode(value.trim());
}
