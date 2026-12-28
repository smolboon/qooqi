import {
  ApprovalRequestId,
  type ChatAttachment,
  type DevinModelOptions,
  MODEL_OPTIONS_BY_PROVIDER,
  type ProviderApprovalDecision,
  type ProviderInteractionMode,
  type ProviderListModelsResult,
  type ProviderModelDescriptor,
  type ProviderSession,
  type ProviderTaskReconciliation,
  type ProviderUserInputAnswers,
  RuntimeTaskId,
  ThreadId,
  TurnId,
  type ProviderSessionStartInput,
  type RuntimeMode,
} from "@qooqi/contracts";
import {
  getDevinStaticModelVariants,
  getModelCapabilities,
  getProviderOptionDescriptors,
  humanizeModelSlug,
  normalizeModelSlug,
  resolveDevinModelVariant,
  trimOrNull,
} from "@qooqi/shared/model";
import { unsupportedAutoRuntimeModeMessage } from "@qooqi/shared/runtimeMode";
import { Deferred, Effect, Fiber, FileSystem, Option, Semaphore, Scope, Stream } from "effect";
import type * as Acp from "@agentclientprotocol/sdk";

import {
  type QooqiHarnessPolicyDeliveryState,
  takeQooqiHarnessPolicyTextPartForProviderSession,
} from "../agentGateway/harnessPolicy.ts";
import { type AgentGatewaySessionLease } from "../agentGateway/sessionLease.ts";
import { isObject } from "effect/Predicate";
import { collectUint8StreamText } from "../stream/collectUint8StreamText.ts";
import { appendFileAttachmentsPromptBlock } from "./attachmentProjection.ts";
import { loadProviderPromptImageBlocks } from "./promptAttachments.ts";
import {
  ProviderAdapterError,
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterValidationError,
} from "./Errors.ts";
import { ACP_SUBAGENT_TOOL_KIND } from "./acp/AcpAdapterSupport.ts";
import {
  clearAcpActiveTurn,
  scopeAcpRuntimeItemIdForTurn,
  withAcpPlanModePrompt,
  setAcpDiscoveryCacheEntry,
} from "./acp/AcpAdapterSessionSupport.ts";
import { canonicalRequestTypeFromAcpKind } from "./acp/AcpCoreRuntimeEvents.ts";
import {
  type AcpPermissionRequest,
  type AcpSessionMode,
  type AcpSessionModeState,
  type AcpToolCallState,
  isProviderGenericToolTitle,
} from "./acp/AcpRuntimeModel.ts";
import { redactAcpLogSecrets } from "./acp/AcpNativeLogging.ts";
import { type TurnIdlePolicy, resolveAcpTurnIdleTimeoutMs } from "./acp/AcpTurnIdleWatchdog.ts";
import { makeDevinAcpRuntime, resolveDevinBinaryPath } from "./acp/DevinAcpSupport.ts";
import { type AcpSessionRuntimeShape } from "./acp/AcpSessionRuntime.ts";
import { type EventNdjsonLogger } from "./Layers/EventNdjsonLogger.ts";
import { type ProviderThreadTurnSnapshot } from "./Services/ProviderAdapter.ts";

export const PROVIDER = "devin" as const;

export const takeDevinQooqiHarnessPolicyTextPart = (
  state: QooqiHarnessPolicyDeliveryState,
  scopedGatewayConnectionAvailable: boolean,
) =>
  takeQooqiHarnessPolicyTextPartForProviderSession(state, {
    provider: PROVIDER,
    scopedGatewayConnectionAvailable,
  });

export const DEVIN_RESUME_VERSION = 1 as const;

const DEVIN_TURN_IDLE_TIMEOUT_MS = resolveAcpTurnIdleTimeoutMs({
  envVar: "QOOQI_DEVIN_TURN_IDLE_TIMEOUT_MS",
  defaultMs: 30 * 60 * 1000,
});

// The devin child can deadlock while alive (hung sandbox_manager lock, PTY spawn never ready) and emits no ACP events; it logs both to stderr.
export const DEVIN_STALL_WATCH_LOG_PATTERN = "affogato::stall_watch";
export const DEVIN_SPAWN_START_LOG_PATTERN = /session_id=([0-9a-f]+) \[create_session\] starting/;
export const DEVIN_SPAWN_READY_LOG_PATTERN =
  /session_id=([0-9a-f]+) \[create_session\] waiting for shell ready/;
export const DEVIN_WEDGE_RECOVERY_CONTINUATION_PROMPT = "continue";
export const DEVIN_WEDGE_RECOVERY_WARNING =
  "Devin stopped responding; restarting this session automatically and continuing the task.";
const DEVIN_WEDGE_RECOVERY_MAX_PER_THREAD = 3;
const DEVIN_WEDGE_RECOVERY_WINDOW_MS = 30 * 60 * 1000;
const DEVIN_WEDGE_SUPERVISOR_INTERVAL_MS = 5_000;
export const DEVIN_SUBAGENT_CONTEXT_META = "cognition.ai/subagent_context";
const DEVIN_SUBAGENT_STARTED_META = "cognition.ai/subagent_started";
const DEVIN_SUBAGENT_COMPLETED_META = "cognition.ai/subagent_completed";
const DEVIN_BACKGROUND_META = "cognition.ai/background";
const DEVIN_BACKGROUND_SHELL_ID_META = "cognition.ai/backgroundShellId";
const DEVIN_BACKGROUND_COMMAND_META = "cognition.ai/backgroundCommand";
const DEVIN_BACKGROUND_EXIT_CODE_META = "cognition.ai/exitCode";

export interface DevinWedgeRecoveryOptions {
  readonly stallFuseMs: number;
  readonly spawnStallTimeoutMs: number;
  readonly checkIntervalMs: number;
  readonly maxPerThread: number;
  readonly windowMs: number;
}

/** Unlike resolveAcpTurnIdleTimeoutMs, `0` is meaningful here: it disables the wedge detector. */
export function resolveDevinOptionalTimeoutMs(input: {
  readonly envVar: string;
  readonly defaultMs: number;
  readonly env?: NodeJS.ProcessEnv;
}): number {
  const raw = (input.env ?? process.env)[input.envVar]?.trim();
  if (raw === undefined || raw === "") return input.defaultMs;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return input.defaultMs;
  return parsed;
}

export function resolveDevinWedgeRecoveryOptions(
  env: NodeJS.ProcessEnv = process.env,
): DevinWedgeRecoveryOptions {
  return {
    stallFuseMs: resolveDevinOptionalTimeoutMs({
      envVar: "QOOQI_DEVIN_STALL_FUSE_MS",
      defaultMs: 90_000,
      env,
    }),
    spawnStallTimeoutMs: resolveDevinOptionalTimeoutMs({
      envVar: "QOOQI_DEVIN_SPAWN_STALL_TIMEOUT_MS",
      defaultMs: 30_000,
      env,
    }),
    checkIntervalMs: DEVIN_WEDGE_SUPERVISOR_INTERVAL_MS,
    maxPerThread: DEVIN_WEDGE_RECOVERY_MAX_PER_THREAD,
    windowMs: DEVIN_WEDGE_RECOVERY_WINDOW_MS,
  };
}

export type DevinWedgeSignal =
  | { readonly kind: "stall-watch"; readonly silentMs: number }
  | { readonly kind: "spawn-stall"; readonly spawnSessionId: string; readonly stalledMs: number };

export function evaluateDevinWedgeSignal(input: {
  readonly activeTurnId: string | undefined;
  readonly awaitingHuman: boolean;
  readonly stallWatchDetectedAt: number | undefined;
  readonly spawnStalls: ReadonlyMap<string, number>;
  readonly now: number;
  readonly stallFuseMs: number;
  readonly spawnStallTimeoutMs: number;
}): DevinWedgeSignal | undefined {
  if (input.activeTurnId === undefined || input.awaitingHuman) return undefined;
  if (input.stallWatchDetectedAt !== undefined && input.stallFuseMs > 0) {
    const silentMs = input.now - input.stallWatchDetectedAt;
    if (silentMs >= input.stallFuseMs) {
      return { kind: "stall-watch", silentMs };
    }
  }
  if (input.spawnStallTimeoutMs > 0) {
    for (const [spawnSessionId, startedAt] of input.spawnStalls) {
      const stalledMs = input.now - startedAt;
      if (stalledMs >= input.spawnStallTimeoutMs) {
        return { kind: "spawn-stall", spawnSessionId, stalledMs };
      }
    }
  }
  return undefined;
}

export function canRecoverDevinWedge(input: {
  readonly recoveryAt: ReadonlyArray<number>;
  readonly now: number;
  readonly maxPerWindow: number;
  readonly windowMs: number;
}): boolean {
  return (
    input.recoveryAt.filter((at) => input.now - at < input.windowMs).length < input.maxPerWindow
  );
}
export const DEVIN_MODEL_DISCOVERY_TIMEOUT_MS = 15_000;
const DEVIN_MODEL_DISCOVERY_CACHE_MS = 5 * 60_000;
export const DEVIN_COMMAND_DISCOVERY_TIMEOUT_MS = 15_000;
export const DEVIN_COMMAND_DISCOVERY_CACHE_MS = 5 * 60_000;
export const DEVIN_ACP_TRANSPORT_DEBUG_MARKER = "devin-acp-meta-stripper-v2";
export const DEVIN_ACP_LOG_PAYLOAD_LIMIT = 4_000;
export const DEVIN_ACP_DEBUG_ENV = "QOOQI_DEVIN_ACP_DEBUG";
const LEGACY_DEVIN_ACP_DEBUG_ENV = "DP_DEVIN_ACP_DEBUG";
// On session/load Devin can replay old ACP updates after reporting ready; suppression lasts until that stream goes quiet.
export const DEVIN_RESUME_REPLAY_QUIET_MS = 200;
export const DEVIN_RESUME_REPLAY_MAX_WAIT_MS = 1_500;
export const DEVIN_RESUME_REPLAY_HARD_TIMEOUT_MS = 30_000;
export const DEVIN_TURN_SETTLE_DRAIN_MAX_WAIT_MS = 1_000;
export const DEVIN_TURN_SETTLE_DRAIN_POLL_MS = 25;
export const DEVIN_COMPACT_TIMEOUT_MS = DEVIN_TURN_IDLE_TIMEOUT_MS;
// A timed-out /compact cancel is best-effort and stale updates may still stream; hold new turns so they are not attributed to the next one.
export const DEVIN_COMPACT_ABANDON_QUIET_MS = 5_000;
// stdio delivers in order, so once the cancel is on the wire it cannot cancel a later prompt; a wedged child never confirms, hence the cap.
export const DEVIN_COMPACT_CANCEL_WAIT_MS = 10_000;
export const DEVIN_COMPACT_OUTCOME_QUIET_MS = 200;
export const DEVIN_COMPACT_OUTCOME_MAX_WAIT_MS = 2_000;

const ACP_PLAN_MODE_ALIASES = ["plan", "architect"] as const;
const ACP_APPROVAL_MODE_ALIASES = ["accept-edits", "code"] as const;
const ACP_FULL_ACCESS_MODE_ALIASES = ["bypass", "full access"] as const;
const DEVIN_PLAN_MODE_PROMPT_PREFIX = [
  "Devin plan mode is active.",
  "Do not implement or mutate files in this turn.",
  "Do not ask follow-up questions or wait for confirmation; if scope is ambiguous, choose a reasonable default and state the assumption in the plan.",
  "When ready, create the final implementation plan.",
].join("\n");

export interface DevinAdapterTimeouts {
  readonly turnIdleMs: number;
  readonly toolIdleMs: number;
}

export function resolveDevinAdapterTimeouts(
  env: NodeJS.ProcessEnv = process.env,
): DevinAdapterTimeouts {
  return {
    turnIdleMs: resolveAcpTurnIdleTimeoutMs({
      envVar: "QOOQI_DEVIN_TURN_IDLE_TIMEOUT_MS",
      defaultMs: 30 * 60 * 1000,
      env,
    }),
    toolIdleMs: resolveAcpTurnIdleTimeoutMs({
      envVar: "QOOQI_DEVIN_TOOL_IDLE_TIMEOUT_MS",
      defaultMs: 60 * 60 * 1000,
      env,
    }),
  };
}

export interface DevinAdapterLiveOptions extends TurnIdlePolicy {
  readonly nativeEventLogPath?: string;
  readonly nativeEventLogger?: EventNdjsonLogger;
  readonly makeAcpRuntime?: typeof makeDevinAcpRuntime;
  readonly onSessionUpdateProcessed?: () => void;
  readonly timeouts?: DevinAdapterTimeouts;
  readonly wedgeRecovery?: DevinWedgeRecoveryOptions;
}

export interface PendingApproval {
  readonly ownerAgentId?: string | undefined;
  readonly decision: Deferred.Deferred<ProviderApprovalDecision>;
  readonly kind: string;
}

export interface PendingUserInput {
  readonly ownerAgentId?: string | undefined;
  readonly answers: Deferred.Deferred<ProviderUserInputAnswers>;
}

export interface DevinSubagentState {
  interactionMode?: ProviderInteractionMode | undefined;
  readonly agentId: string;
  readonly toolCallId: string;
  readonly turnId: TurnId | undefined;
  readonly parentAgentId?: string | undefined;
  readonly title?: string;
  readonly profile?: string;
  readonly task?: string;
  summary?: string;
  isBackground: boolean;
  locallyStopped?: boolean;
  status: "running" | "completed" | "failed" | "stopped";
}

export interface DevinBackgroundShellState {
  readonly shellId: string;
  readonly toolCallId: string;
  readonly parentAgentId?: string | undefined;
  readonly command?: string;
  readonly turnId: TurnId | undefined;
  locallyStopped?: boolean;
  status: "running" | "completed" | "failed" | "stopped";
}

export interface DevinSessionContext extends QooqiHarnessPolicyDeliveryState {
  readonly threadId: ThreadId;
  readonly acpSessionId: string;
  readonly lifecycleGeneration: string | undefined;
  session: ProviderSession;
  readonly scope: Scope.Closeable;
  readonly acp: AcpSessionRuntimeShape;
  notificationFiber: Fiber.Fiber<void, never> | undefined;
  pendingApprovals: Map<ApprovalRequestId, PendingApproval>;
  pendingUserInputs: Map<ApprovalRequestId, PendingUserInput>;
  turns: Array<ProviderThreadTurnSnapshot>;
  activeInteractionMode: ProviderInteractionMode | undefined;
  activeTurnId: TurnId | undefined;
  activeTurnHadAssistantContent: boolean;
  readonly activeAssistantItemsWithContent: Set<string>;
  readonly replayRegisteredTaskIds: Set<string>;
  readonly assistantItemOwners: Map<
    string,
    { turnId: TurnId | undefined; parentAgentId: string | undefined }
  >;
  activeTurnFailedToolDetail: string | undefined;
  activePromptFiber: Fiber.Fiber<void, never> | undefined;
  activePromptResolved: boolean;
  lastSettledTurnId: TurnId | undefined;
  lastPlanFingerprint: string | undefined;
  lastTurnActivityAt: number | undefined;
  readonly turnToolCallIds: Map<string, TurnId>;
  readonly turnInteractionModes: Map<TurnId, ProviderInteractionMode>;
  // Devin's request_permission toolCall is sparse (usually {toolCallId, kind}), so tracked tool-call state supplies the tool name and arguments.
  readonly devinToolCallStateById: Map<string, AcpToolCallState>;
  readonly devinToolCallOwners: Map<string, string | null>;
  readonly devinToolCallLifecycleById: Map<string, "active" | "terminal">;
  readonly devinSubagents: Map<string, DevinSubagentState>;
  readonly devinSubagentIdByToolCallId: Map<string, string>;
  readonly devinBackgroundShells: Map<string, DevinBackgroundShellState>;
  readonly pendingTaskReconciliations: Map<string, ProviderTaskReconciliation>;
  readonly devinSessionApprovedRequestKeys: Set<string>;
  devinStallWatchDetectedAt: number | undefined;
  readonly devinSpawnStalls: Map<string, number>;
  devinWedgeRecoveryAttemptedFor: string | undefined;
  devinWedgeRecoveryInFlight: boolean;
  readonly devinStartModelSelection: ProviderSessionStartInput["modelSelection"];
  readonly devinStartProviderOptions: ProviderSessionStartInput["providerOptions"];
  sessionUpdatesProcessed: number;
  sessionConfigReady: Deferred.Deferred<void> | undefined;
  resumeReplayReady: Deferred.Deferred<void> | undefined;
  resumeReplayLastSuppressedAt: number | undefined;
  turnStarting: boolean;
  pendingTurnInterrupted: boolean;
  compactingThread: boolean;
  compactionFailedToolDetail: string | undefined;
  compactionQuietUntil: number | undefined;
  compactionCancelFiber: Fiber.Fiber<void> | undefined;
  latestSessionCostUsd: number | undefined;
  stopped: boolean;
  gatewaySessionLease: AgentGatewaySessionLease | undefined;
}

export function taskReconciliation(
  taskId: string,
  task: DevinSubagentState | DevinBackgroundShellState,
): ProviderTaskReconciliation {
  return {
    taskId: RuntimeTaskId.makeUnsafe(taskId),
    ...(task.turnId ? { turnId: task.turnId } : {}),
    toolUseId: task.toolCallId,
    ...("agentId" in task && task.interactionMode ? { interactionMode: task.interactionMode } : {}),
    ...(task.parentAgentId ? { parentAgentId: task.parentAgentId } : {}),
  };
}

export function restoreTaskCorrelation<T extends DevinSubagentState | DevinBackgroundShellState>(
  ctx: DevinSessionContext,
  taskId: string,
  task: T,
): T {
  const correlation = ctx.pendingTaskReconciliations.get(taskId);
  if (!correlation) return task;
  const parentAgentId = correlation.parentAgentId;
  return {
    ...task,
    turnId: correlation.turnId,
    // Older stop activities used the agent ID here; replay supplies the real tool ID.
    toolCallId:
      correlation.toolUseId && correlation.toolUseId !== taskId
        ? correlation.toolUseId
        : task.toolCallId,
    parentAgentId,
    ...(correlation.interactionMode ? { interactionMode: correlation.interactionMode } : {}),
  };
}

function metadataString(value: unknown, ...keys: string[]): string | undefined {
  if (!isObject(value)) return undefined;
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

export function readDevinSubagentContext(
  metadata: Record<string, unknown> | undefined,
): { readonly parentAgentId: string } | undefined {
  const parentAgentId = metadataString(metadata?.[DEVIN_SUBAGENT_CONTEXT_META], "parentAgentId");
  return parentAgentId ? { parentAgentId } : undefined;
}

export function readDevinSubagentStart(
  toolCall: AcpToolCallState,
  parentAgentId: string | undefined,
  turnId: TurnId | undefined,
): DevinSubagentState | undefined {
  const start = toolCall.metadata?.[DEVIN_SUBAGENT_STARTED_META];
  if (!isObject(start)) return undefined;
  const agentId = metadataString(start, "agentId", "agent_id", "id") ?? toolCall.toolCallId;
  const title = metadataString(start, "title", "name", "nickname");
  const profile = metadataString(start, "profile", "agentType", "agent_type", "role");
  const task = metadataString(start, "task", "prompt", "description");
  return {
    agentId,
    toolCallId: toolCall.toolCallId,
    turnId,
    ...(parentAgentId ? { parentAgentId } : {}),
    ...(title ? { title } : {}),
    ...(profile ? { profile } : {}),
    ...(task ? { task } : {}),
    isBackground: start.isBackground === true || start.background === true,
    status: "running",
  };
}

export function readDevinSubagentCompletion(
  toolCall: AcpToolCallState,
): { readonly agentId: string; readonly success: boolean; readonly summary?: string } | undefined {
  const completion = toolCall.metadata?.[DEVIN_SUBAGENT_COMPLETED_META];
  if (!isObject(completion)) return undefined;
  const agentId = metadataString(completion, "agentId", "agent_id", "id") ?? toolCall.toolCallId;
  const summary = metadataString(completion, "summary", "message");
  return {
    agentId,
    success: completion.success !== false,
    ...(summary ? { summary } : {}),
  };
}

export function readDevinBackgroundShellUpdate(toolCall: AcpToolCallState):
  | {
      readonly shellId: string;
      readonly command?: string;
      readonly exitCode?: number | null;
    }
  | undefined {
  const metadata = toolCall.metadata;
  if (metadata?.[DEVIN_BACKGROUND_META] !== true) return undefined;
  const shellId = metadataString(metadata, DEVIN_BACKGROUND_SHELL_ID_META);
  if (!shellId) return undefined;
  const command = metadataString(metadata, DEVIN_BACKGROUND_COMMAND_META);
  const rawExitCode = metadata[DEVIN_BACKGROUND_EXIT_CODE_META];
  return {
    shellId,
    ...(command ? { command } : {}),
    ...(typeof rawExitCode === "number" || rawExitCode === null ? { exitCode: rawExitCode } : {}),
  };
}

export function readDevinBackgroundShellExitCode(
  metadata: Record<string, unknown> | undefined,
): number | undefined {
  const exitCode = metadata?.[DEVIN_BACKGROUND_EXIT_CODE_META];
  return typeof exitCode === "number" ? exitCode : undefined;
}

export function asDevinSubagentToolCallState(
  toolCall: AcpToolCallState,
  subagent: DevinSubagentState,
): AcpToolCallState {
  const currentAgentStates = isObject(toolCall.data.agentsStates) ? toolCall.data.agentsStates : {};
  const currentAgentState: Record<string, unknown> = isObject(currentAgentStates[subagent.agentId])
    ? (currentAgentStates[subagent.agentId] as Record<string, unknown>)
    : {};
  const receiverAgent = {
    threadId: subagent.agentId,
    agentId: subagent.agentId,
    ...(subagent.title ? { agentNickname: subagent.title } : {}),
    ...(subagent.profile ? { agentRole: subagent.profile } : {}),
    background: subagent.isBackground,
    ...(subagent.task ? { prompt: subagent.task } : {}),
  };
  return {
    ...toolCall,
    kind: ACP_SUBAGENT_TOOL_KIND,
    title: subagent.title ?? subagent.task ?? toolCall.title ?? "Subagent",
    ...(subagent.status === "completed"
      ? { status: "completed" as const }
      : subagent.status === "failed" || subagent.status === "stopped"
        ? { status: "failed" as const }
        : {}),
    data: {
      ...toolCall.data,
      toolCallId: subagent.toolCallId,
      kind: ACP_SUBAGENT_TOOL_KIND,
      tool: "task",
      ...(subagent.agentId ? { agentId: subagent.agentId, threadId: subagent.agentId } : {}),
      ...(subagent.title ? { agentNickname: subagent.title } : {}),
      ...(subagent.profile ? { agentRole: subagent.profile } : {}),
      ...(subagent.task ? { prompt: subagent.task, task: subagent.task } : {}),
      background: subagent.isBackground,
      receiverThreadIds: [subagent.agentId],
      receiverAgents: [receiverAgent],
      agentsStates: {
        ...currentAgentStates,
        [subagent.agentId]: {
          ...currentAgentState,
          status: subagent.status,
          ...(subagent.summary ? { message: subagent.summary } : {}),
        },
      },
    },
  };
}

export function readDevinProviderStartOptions(providerOptions: unknown):
  | {
      readonly binaryPath?: string;
      readonly environment?: Readonly<Record<string, string>>;
    }
  | undefined {
  if (!isObject(providerOptions) || !isObject(providerOptions.devin)) {
    return undefined;
  }
  const binaryPath = providerOptions.devin.binaryPath;
  const rawEnvironment = providerOptions.devin.environment;
  const environment = isObject(rawEnvironment)
    ? Object.fromEntries(
        Object.entries(rawEnvironment).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      )
    : undefined;
  return {
    ...(typeof binaryPath === "string" ? { binaryPath } : {}),
    ...(environment && Object.keys(environment).length > 0 ? { environment } : {}),
  };
}

export function parseDevinResume(
  resumeCursor: unknown,
): { readonly sessionId: string; readonly model?: string } | undefined {
  if (!isObject(resumeCursor)) {
    return undefined;
  }
  const schemaVersion = resumeCursor.schemaVersion;
  const sessionId = resumeCursor.sessionId;
  if (
    schemaVersion !== DEVIN_RESUME_VERSION ||
    typeof sessionId !== "string" ||
    !sessionId.trim()
  ) {
    return undefined;
  }
  const model = typeof resumeCursor.model === "string" ? resumeCursor.model.trim() : "";
  return { sessionId: sessionId.trim(), ...(model ? { model } : {}) };
}

function normalizeModeToken(value: string): string {
  return value.toLowerCase().trim().replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
}

function tokenizeMode(value: string): ReadonlyArray<string> {
  const normalized = normalizeModeToken(value);
  return normalized.length === 0 ? [] : normalized.split(" ");
}

function findModeByExactNormalizedAliases(
  modes: ReadonlyArray<AcpSessionMode>,
  aliases: ReadonlyArray<string>,
): AcpSessionMode | undefined {
  const normalizedAliases = aliases.map(normalizeModeToken);
  return modes.find((mode) => {
    const normalizedId = normalizeModeToken(mode.id);
    const normalizedName = normalizeModeToken(mode.name);
    return normalizedAliases.some((alias) => normalizedId === alias || normalizedName === alias);
  });
}

function findModeByWholeTokenAliases(
  modes: ReadonlyArray<AcpSessionMode>,
  aliases: ReadonlyArray<string>,
): AcpSessionMode | undefined {
  const aliasTokens = aliases.flatMap(tokenizeMode);
  return modes.find((mode) => {
    const modeTokens = new Set([...tokenizeMode(mode.id), ...tokenizeMode(mode.name)]);
    return aliasTokens.some((token) => modeTokens.has(token));
  });
}

export function resolveRequestedModeId(input: {
  readonly modeState: AcpSessionModeState | undefined;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode | undefined;
}): Effect.Effect<string | undefined, ProviderAdapterValidationError> {
  return Effect.gen(function* () {
    const { modeState, runtimeMode, interactionMode } = input;

    if (runtimeMode === "auto") {
      return yield* new ProviderAdapterValidationError({
        provider: PROVIDER,
        operation: "resolveRequestedModeId",
        issue: unsupportedAutoRuntimeModeMessage(PROVIDER),
      });
    }

    if (!modeState) {
      const requiredBy =
        interactionMode === "plan"
          ? "plan interaction mode"
          : runtimeMode === "approval-required"
            ? `runtime mode "${runtimeMode}"`
            : undefined;

      if (requiredBy) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "resolveRequestedModeId",
          issue: `Requested ${requiredBy} requires the ACP session to expose modes, but none were reported.`,
        });
      }

      return undefined;
    }

    const aliases =
      interactionMode === "plan"
        ? ACP_PLAN_MODE_ALIASES
        : runtimeMode === "approval-required"
          ? ACP_APPROVAL_MODE_ALIASES
          : ACP_FULL_ACCESS_MODE_ALIASES;

    const targetMode =
      findModeByExactNormalizedAliases(modeState.availableModes, aliases) ??
      (interactionMode === "plan"
        ? undefined
        : runtimeMode === "approval-required"
          ? findModeByExactNormalizedAliases(modeState.availableModes, [
              "ask everytime",
              "ask every time",
            ])
          : findModeByWholeTokenAliases(modeState.availableModes, aliases));

    if (!targetMode) {
      if (runtimeMode === "full-access" && interactionMode !== "plan") {
        return undefined;
      }
      const requiredBy =
        interactionMode === "plan" ? "plan interaction mode" : `runtime mode "${runtimeMode}"`;
      return yield* new ProviderAdapterValidationError({
        provider: PROVIDER,
        operation: "resolveRequestedModeId",
        issue: `Requested ${requiredBy} does not match any available ACP mode. Available modes: ${modeState.availableModes
          .map((mode) => `${mode.id} (${mode.name})`)
          .join(", ")}`,
      });
    }

    return targetMode.id === modeState.currentModeId ? undefined : targetMode.id;
  });
}

export function applyDevinSessionConfiguration(input: {
  readonly runtime: Pick<AcpSessionRuntimeShape, "getModeState" | "setMode">;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode | undefined;
}): Effect.Effect<void, ProviderAdapterError> {
  return Effect.gen(function* () {
    const readModeState = () =>
      input.runtime.getModeState.pipe(
        Effect.timeoutOption(5_000),
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );

    const modeState = yield* readModeState();

    const requestedModeId = yield* resolveRequestedModeId({
      modeState,
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
    });

    if (requestedModeId) {
      yield* input.runtime.setMode(requestedModeId).pipe(
        Effect.mapError(
          (error) =>
            new ProviderAdapterValidationError({
              provider: PROVIDER,
              operation: "applyDevinSessionConfiguration",
              issue: `setMode("${requestedModeId}") failed: ${error.message}`,
            }),
        ),
      );

      const modeStateAfter = yield* readModeState();
      const stillRequired = yield* resolveRequestedModeId({
        modeState: modeStateAfter,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
      }).pipe(
        Effect.mapError(
          (error) =>
            new ProviderAdapterValidationError({
              provider: PROVIDER,
              operation: "applyDevinSessionConfiguration",
              issue: `setMode("${requestedModeId}") did not put the session into the requested mode: ${error.message}`,
            }),
        ),
      );
      if (stillRequired !== undefined) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "applyDevinSessionConfiguration",
          issue: `setMode("${requestedModeId}") was not confirmed by the ACP agent. Current mode: ${modeStateAfter?.currentModeId ?? "undefined"}`,
        });
      }
    }
  });
}

export function devinDiscoveryCacheKey(input: {
  readonly binaryPath: string;
  readonly cwd?: string;
  readonly instanceId?: string;
  readonly environment?: Readonly<Record<string, string>>;
}): string {
  const environment = input.environment
    ? Object.entries(input.environment)
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([name, value]) => {
          let hash = 0x811c9dc5;
          for (let index = 0; index < value.length; index += 1) {
            hash ^= value.charCodeAt(index);
            hash = Math.imul(hash, 0x01000193);
          }
          return [name, (hash >>> 0).toString(36)] as const;
        })
    : null;
  return JSON.stringify([
    input.instanceId ?? null,
    input.binaryPath,
    input.cwd ?? null,
    environment,
  ]);
}

export function makeCachedDevinModelDiscovery<E, R>(input: {
  readonly discoveryLock: Semaphore.Semaphore;
  readonly discover: (
    binaryPath: string,
    environment?: Readonly<Record<string, string>>,
  ) => Effect.Effect<ProviderListModelsResult, E, R>;
}) {
  const cache = new Map<
    string,
    { readonly expiresAt: number; readonly result: ProviderListModelsResult }
  >();
  return (
    binaryPath: string,
    options?: {
      readonly forceReload?: boolean;
      readonly instanceId?: string;
      readonly environment?: Readonly<Record<string, string>>;
    },
  ) =>
    Effect.gen(function* () {
      const childEnvironment = { ...process.env, ...options?.environment };
      const resolvedBinaryPath = yield* Effect.promise(() =>
        resolveDevinBinaryPath(binaryPath, { env: childEnvironment }),
      );
      const cacheKey = devinDiscoveryCacheKey({
        binaryPath: resolvedBinaryPath,
        ...(options?.instanceId ? { instanceId: options.instanceId } : {}),
        ...(options?.environment ? { environment: options.environment } : {}),
      });
      const cached = cache.get(cacheKey);
      if (options?.forceReload !== true && cached && cached.expiresAt > Date.now()) {
        return { ...cached.result, cached: true };
      }
      return yield* input.discoveryLock.withPermits(1)(
        Effect.gen(function* () {
          const cached = cache.get(cacheKey);
          if (options?.forceReload !== true && cached && cached.expiresAt > Date.now()) {
            return { ...cached.result, cached: true };
          }
          const result = yield* input.discover(resolvedBinaryPath, options?.environment);
          if (result.error === undefined) {
            setAcpDiscoveryCacheEntry(cache, cacheKey, {
              expiresAt: Date.now() + DEVIN_MODEL_DISCOVERY_CACHE_MS,
              result,
            });
          }
          return result;
        }),
      );
    });
}

export function collectStreamAsString<E>(
  stream: Stream.Stream<Uint8Array, E>,
): Effect.Effect<string, E> {
  return collectUint8StreamText({ stream }).pipe(Effect.map(({ text }) => text));
}

export function isDevinAcpDebugEnabled(): boolean {
  return (
    process.env[DEVIN_ACP_DEBUG_ENV] === "1" || process.env[LEGACY_DEVIN_ACP_DEBUG_ENV] === "1"
  );
}

interface DevinModelDescriptorSeed {
  readonly slug: string;
  readonly name?: string;
  readonly description?: string;
  readonly variants?: ReadonlyArray<DevinModelVariantSeed>;
}

interface DevinModelVariantSeed {
  readonly model: string;
  readonly label?: string;
  readonly maxContextTokens?: number;
}

function readDevinModelString(
  model: Record<string, unknown>,
  keys: ReadonlyArray<string>,
): string | undefined {
  for (const key of keys) {
    const value = model[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function readDevinModelNumber(
  model: Record<string, unknown>,
  keys: ReadonlyArray<string>,
): number | undefined {
  for (const key of keys) {
    const value = model[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return value;
    }
    if (typeof value === "string") {
      const parsed = Number(value.trim());
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return undefined;
}

function parseDevinModelVariant(value: unknown): DevinModelVariantSeed | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const model = readDevinModelString(value, ["model_uid", "modelUid", "uid", "model", "id"]);
  if (!model) {
    return undefined;
  }
  const label = readDevinModelString(value, ["label", "name", "displayName", "title"]);
  const maxContextTokens = readDevinModelNumber(value, [
    "max_context_tokens",
    "maxContextTokens",
    "context_window_tokens",
    "contextWindowTokens",
  ]);
  return {
    model,
    ...(label ? { label } : {}),
    ...(maxContextTokens !== undefined ? { maxContextTokens } : {}),
  };
}

function parseDevinModelFamily(
  value: Record<string, unknown>,
): DevinModelDescriptorSeed | undefined {
  const hasVariantIdentity =
    readDevinModelString(value, ["model_uid", "modelUid", "uid"]) !== undefined;
  const slug = readDevinModelString(
    value,
    hasVariantIdentity
      ? ["family_uid", "familyUid", "slug"]
      : ["slug", "family_uid", "familyUid", "id", "model"],
  );
  if (!slug) {
    return undefined;
  }

  const variants = Array.isArray(value.variants)
    ? value.variants
        .map(parseDevinModelVariant)
        .filter((variant): variant is DevinModelVariantSeed => variant !== undefined)
    : [];
  const name = readDevinModelString(value, ["family_label", "name", "label", "displayName"]);
  const description = readDevinModelString(value, ["description", "details"]);
  return {
    slug,
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(variants.length > 0 ? { variants } : {}),
  };
}

function collectDevinModelDescriptors(
  value: unknown,
  models: DevinModelDescriptorSeed[],
  seen: Set<unknown>,
): void {
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectDevinModelDescriptors(entry, models, seen);
    }
    return;
  }
  if (!isObject(value) || seen.has(value)) {
    return;
  }
  seen.add(value);

  const family = parseDevinModelFamily(value);
  if (family) {
    models.push(family);
    // A family owns its variants; recursing into them as separate families loses the effort matrix.
    for (const [key, nested] of Object.entries(value)) {
      if (key === "variants") {
        continue;
      }
      if (Array.isArray(nested) || isObject(nested)) {
        collectDevinModelDescriptors(nested, models, seen);
      }
    }
    return;
  }

  const concreteModel = readDevinModelString(value, ["model_uid", "modelUid", "uid"]);
  if (concreteModel) {
    const name = readDevinModelString(value, ["label", "name", "displayName", "title"]);
    models.push({ slug: concreteModel, ...(name ? { name } : {}) });
  }

  for (const nested of Object.values(value)) {
    if (Array.isArray(nested) || isObject(nested)) {
      collectDevinModelDescriptors(nested, models, seen);
    }
  }
}

export function parseDevinCliModelList(stdout: string): DevinModelDescriptorSeed[] {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return [];
  }

  const candidates = new Set<string>([trimmed]);
  const firstObject = trimmed.search(/[[{]/u);
  const lastObject = Math.max(trimmed.lastIndexOf("}"), trimmed.lastIndexOf("]"));
  if (firstObject >= 0 && lastObject > firstObject) {
    candidates.add(trimmed.slice(firstObject, lastObject + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate.replace(/^\uFEFF/u, ""));
      const models: DevinModelDescriptorSeed[] = [];
      collectDevinModelDescriptors(parsed, models, new Set());
      return models;
    } catch {}
  }
  return [];
}

function formatDevinContextWindow(value: number | undefined, model: string): string | undefined {
  if (value !== undefined) {
    if (value >= 1_000_000 && value % 1_000_000 === 0) {
      return `${value / 1_000_000}m`;
    }
    if (value >= 1_000 && value % 1_000 === 0) {
      return `${value / 1_000}k`;
    }
    return String(value);
  }
  const suffix = model.match(/(?:^|[-_])(\d+(?:\.\d+)?m)(?:$|[-_])/iu)?.[1];
  return suffix?.toLowerCase();
}

function inferDevinReasoningEffort(variant: DevinModelVariantSeed): string | undefined {
  const haystack = `${variant.model} ${variant.label ?? ""}`.toLowerCase().replace(/[_.-]+/gu, " ");
  if (/\b(?:no thinking|none|off)\b/u.test(haystack)) return "none";
  if (/\bminimal\b/u.test(haystack)) return "minimal";
  if (/\blow\b/u.test(haystack)) return "low";
  if (/\bmedium\b/u.test(haystack)) return "medium";
  if (/\bxhigh\b|\bextra high\b/u.test(haystack)) return "xhigh";
  if (/\bhigh\b/u.test(haystack)) return "high";
  if (/\bmax\b/u.test(haystack)) return "max";
  return undefined;
}

function isDevinFastVariant(variant: DevinModelVariantSeed): boolean {
  const haystack = `${variant.model} ${variant.label ?? ""}`.toLowerCase();
  return (
    /\b(?:fast|lightning)\b/u.test(haystack) || /(?:^|[-_])priority(?:$|[-_])/u.test(variant.model)
  );
}

function isDevinThinkingVariant(variant: DevinModelVariantSeed): boolean {
  const haystack = `${variant.model} ${variant.label ?? ""}`.toLowerCase().replace(/[_.-]+/gu, " ");
  return (
    /\bthinking\b/u.test(haystack) &&
    !/\bno thinking\b/u.test(haystack) &&
    inferDevinReasoningEffort(variant) === undefined
  );
}

const DEVIN_EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

const DEVIN_EFFORT_ORDER: ReadonlyArray<string> = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

function uniqueStrings(values: ReadonlyArray<string | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const normalized = value?.trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

export function mergeDevinModelDescriptors(
  groups: ReadonlyArray<ReadonlyArray<DevinModelDescriptorSeed>>,
): Array<ProviderModelDescriptor> {
  const models: ProviderModelDescriptor[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const model of group) {
      const slug = model.slug.trim();
      const key = slug.toLowerCase();
      if (!slug || seen.has(key)) continue;
      seen.add(key);
      const name = model.name?.trim() || humanizeModelSlug(slug);
      const rawVariants = model.variants ?? [];
      const effortValues = uniqueStrings(rawVariants.map(inferDevinReasoningEffort)).toSorted(
        (left, right) => DEVIN_EFFORT_ORDER.indexOf(left) - DEVIN_EFFORT_ORDER.indexOf(right),
      );
      const rawContextValues = uniqueStrings(
        rawVariants.map((variant) =>
          formatDevinContextWindow(variant.maxContextTokens, variant.model),
        ),
      );
      const contextWindowValues = rawContextValues.length > 1 ? rawContextValues : [];
      const defaultContextWindow =
        contextWindowValues.length > 0
          ? (rawVariants
              .map((variant) => formatDevinContextWindow(variant.maxContextTokens, variant.model))
              .find((value) => value === undefined) ?? contextWindowValues[0])
          : undefined;
      const hasFastMode = rawVariants.some(isDevinFastVariant);
      const hasThinkingVariant = rawVariants.some(isDevinThinkingVariant);
      const hasPlainThinkingVariant = rawVariants.some(
        (variant) =>
          !isDevinThinkingVariant(variant) && inferDevinReasoningEffort(variant) === undefined,
      );
      const hasThinkingToggle = hasThinkingVariant && hasPlainThinkingVariant;
      const modelVariants = rawVariants.map((variant) => {
        const reasoningEffort = inferDevinReasoningEffort(variant);
        const contextWindow = formatDevinContextWindow(variant.maxContextTokens, variant.model);
        return {
          model: variant.model,
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(contextWindowValues.length > 0 && contextWindow ? { contextWindow } : {}),
          ...(hasFastMode ? { fastMode: isDevinFastVariant(variant) } : {}),
          ...(hasThinkingToggle ? { thinking: isDevinThinkingVariant(variant) } : {}),
        };
      });
      const defaultVariant = rawVariants.find(
        (variant) =>
          !isDevinFastVariant(variant) &&
          !isDevinThinkingVariant(variant) &&
          (contextWindowValues.length === 0 ||
            formatDevinContextWindow(variant.maxContextTokens, variant.model) ===
              defaultContextWindow),
      );
      const defaultReasoningEffort =
        inferDevinReasoningEffort(defaultVariant ?? rawVariants[0] ?? { model: "" }) ??
        effortValues[0];
      const contextWindowOptions = contextWindowValues.map((value) =>
        value === defaultContextWindow
          ? { value, label: value.toUpperCase(), isDefault: true as const }
          : { value, label: value.toUpperCase() },
      );
      models.push({
        slug,
        name,
        ...(model.description ? { description: model.description } : {}),
        ...(effortValues.length > 0
          ? {
              supportedReasoningEfforts: effortValues.map((value) => ({
                value,
                label: DEVIN_EFFORT_LABELS[value] ?? humanizeModelSlug(value),
              })),
              ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
            }
          : {}),
        ...(hasFastMode ? { supportsFastMode: true } : {}),
        ...(hasThinkingToggle ? { supportsThinkingToggle: true } : {}),
        ...(contextWindowOptions.length > 1
          ? {
              contextWindowOptions,
              ...(defaultContextWindow ? { defaultContextWindow } : {}),
            }
          : {}),
        ...(modelVariants.length > 0 ? { modelVariants } : {}),
      });
    }
  }
  return models;
}

export function buildDevinStaticModelDescriptors(): ReadonlyArray<ProviderModelDescriptor> {
  const descriptors: ProviderModelDescriptor[] = [];
  for (const modelDefinition of MODEL_OPTIONS_BY_PROVIDER.devin) {
    const caps = getModelCapabilities(PROVIDER, modelDefinition.slug);
    const modelVariants = getDevinStaticModelVariants(modelDefinition.slug);
    descriptors.push({
      slug: modelDefinition.slug,
      name: modelDefinition.name,
      optionDescriptors: getProviderOptionDescriptors({
        provider: PROVIDER,
        caps,
      }),
      supportsFastMode: caps.supportsFastMode,
      supportsThinkingToggle: caps.supportsThinkingToggle,
      contextWindowOptions: caps.contextWindowOptions,
      supportedReasoningEfforts: caps.reasoningEffortLevels,
      defaultReasoningEffort: caps.reasoningEffortLevels.find((o) => o.isDefault)?.value,
      ...(modelVariants ? { modelVariants } : {}),
    });
  }
  return descriptors;
}

export function buildDevinPromptMeta(interactionMode: ProviderInteractionMode): {
  readonly mode: "plan" | "agent";
} {
  // Devin ACP reconciles its Plan tracker from session/prompt `_meta.mode`; sending it every time is idempotent across reconnects.
  return { mode: interactionMode === "plan" ? "plan" : "agent" };
}

export function redactDevinDiscoveryError(value: unknown): string {
  const message = value instanceof Error ? value.message : String(value);
  return String(redactAcpLogSecrets(message));
}

export function acpToAdapterError(threadId: ThreadId) {
  return (cause: { readonly message: string }) =>
    new ProviderAdapterProcessError({
      provider: PROVIDER,
      threadId,
      detail: cause.message,
      cause,
    });
}

export function buildDevinPromptParts(input: {
  readonly text: string | undefined;
  readonly attachments: ReadonlyArray<ChatAttachment> | undefined;
  readonly attachmentsDir: string;
  readonly interactionMode: ProviderInteractionMode;
  readonly fileSystem: FileSystem.FileSystem;
}): Effect.Effect<Array<Acp.ContentBlock>, ProviderAdapterRequestError> {
  return Effect.gen(function* () {
    const promptText = appendFileAttachmentsPromptBlock({
      text: input.text
        ? withAcpPlanModePrompt({
            text: input.text.trim(),
            interactionMode: input.interactionMode,
            promptPrefix: DEVIN_PLAN_MODE_PROMPT_PREFIX,
          })
        : undefined,
      attachments: input.attachments,
      attachmentsDir: input.attachmentsDir,
      include: "all-files",
    });

    const promptParts: Array<Acp.ContentBlock> = [];
    if (promptText?.trim()) {
      promptParts.push({ type: "text", text: promptText });
    }

    promptParts.push(
      ...(yield* loadProviderPromptImageBlocks({
        attachments: input.attachments,
        attachmentsDir: input.attachmentsDir,
        provider: PROVIDER,
        method: "session/prompt",
        readFile: input.fileSystem.readFile,
      })),
    );
    return promptParts;
  });
}

// Devin's process takes a concrete model UID as `--model`, with no separate effort or context flag; effort labels are never used as model ids.
export function resolveDevinStartModel<E, R>(input: {
  readonly explicitModel: string | undefined;
  readonly modelSelection:
    | {
        readonly model: string;
        readonly options?: DevinModelOptions | undefined;
      }
    | undefined;
  readonly discoverModels: () => Effect.Effect<ProviderListModelsResult, E, R>;
}): Effect.Effect<string | undefined, E | ProviderAdapterValidationError, R> {
  const modelSelection = input.modelSelection;
  const options = modelSelection?.options;
  const traitsNeedResolution =
    trimOrNull(options?.reasoningEffort) !== null ||
    options?.fastMode !== undefined ||
    options?.thinking !== undefined ||
    trimOrNull(options?.contextWindow) !== null;
  const resolveVariant = (runtimeModel?: ProviderModelDescriptor) =>
    resolveDevinModelVariant({
      model: modelSelection?.model,
      modelVariant: options?.modelVariant,
      reasoningEffort: options?.reasoningEffort,
      fastMode: options?.fastMode,
      thinking: options?.thinking,
      contextWindow: options?.contextWindow,
      ...(runtimeModel ? { runtimeModel } : {}),
    });
  const resolve = (runtimeModel?: ProviderModelDescriptor) =>
    resolveVariant(runtimeModel) ?? modelSelection?.model ?? input.explicitModel;
  if (!modelSelection || !traitsNeedResolution) {
    return Effect.succeed(resolve());
  }

  return input.discoverModels().pipe(
    Effect.flatMap((result) => {
      const normalizedSelection =
        normalizeModelSlug(modelSelection.model, PROVIDER) ?? modelSelection.model;
      const runtimeModel = result.models.find((candidate) => {
        const normalizedCandidate = normalizeModelSlug(candidate.slug, PROVIDER) ?? candidate.slug;
        return (
          normalizedCandidate === normalizedSelection ||
          candidate.modelVariants?.some((variant) => variant.model === modelSelection.model) ===
            true
        );
      });
      const resolvedModel = resolveVariant(runtimeModel);
      if (resolvedModel !== undefined) {
        return Effect.succeed(resolvedModel);
      }
      return Effect.fail(
        new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "resolveDevinStartModel",
          issue: `Could not resolve the requested traits to a concrete variant for Devin model '${modelSelection.model}'. Refresh models or clear the unsupported trait selection.`,
        }),
      );
    }),
  );
}

export function resolveDevinToolCallUpdatedTurnId(input: {
  readonly toolCallId: string;
  readonly activeTurnId: TurnId | undefined;
  readonly resumeReplayReady: boolean;
  readonly toolCallTurnIds: ReadonlyMap<string, TurnId>;
}): TurnId | undefined {
  if (input.resumeReplayReady) {
    return undefined;
  }
  const recordedTurnId = input.toolCallTurnIds.get(input.toolCallId);
  if (recordedTurnId !== undefined && recordedTurnId !== input.activeTurnId) {
    return recordedTurnId;
  }
  return input.activeTurnId;
}

export function pruneDevinToolCallTurnIds(
  toolCallTurnIds: Map<string, TurnId>,
  keepTurnId: TurnId | undefined,
): void {
  for (const [toolCallId, mappedTurnId] of toolCallTurnIds) {
    if (mappedTurnId !== keepTurnId) {
      toolCallTurnIds.delete(toolCallId);
    }
  }
}

const DEVIN_PERMISSION_PARAMS_PREVIEW_MAX_CHARS = 400;

export function devinSessionApprovalKey(
  permissionRequest: AcpPermissionRequest,
  toolCall: AcpToolCallState | undefined,
): string | undefined {
  const kind = permissionRequest.kind;
  if (kind === "delete" || kind === "move" || kind === "fetch") {
    return undefined;
  }
  const requestKind = canonicalRequestTypeFromAcpKind(kind);
  if (kind === "execute") {
    const command = toolCall?.command;
    return typeof command === "string" && command.trim().length > 0
      ? `${requestKind}:${command.trim()}`
      : undefined;
  }
  const toolName = readDevinPermissionToolName(toolCall);
  return toolName === undefined ? undefined : `${requestKind}:${toolName}`;
}

function readDevinPermissionToolName(toolCall: AcpToolCallState | undefined): string | undefined {
  const dataName = toolCall?.data.toolName;
  if (typeof dataName === "string" && dataName.trim().length > 0) {
    return dataName.trim();
  }
  const rawInput = toolCall?.data.rawInput;
  if (isObject(rawInput)) {
    for (const key of ["_toolName", "toolName", "tool_name"] as const) {
      const value = rawInput[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return value.trim();
      }
    }
  }
  const permissionRule = toolCall?.metadata?.["cognition.ai/permissionRule"];
  // Exec permission rules name only the executable (`Exec(python3)`), too broad for a cache key or label; MCP rules are exact tool identities.
  return typeof permissionRule === "string" &&
    permissionRule.trim().startsWith("mcp__") &&
    permissionRule.trim().length > 0
    ? permissionRule.trim()
    : undefined;
}

export function summarizeDevinPermissionToolCall(toolCall: AcpToolCallState | undefined): {
  readonly detail?: string;
  readonly toolName?: string;
  readonly input?: unknown;
} {
  const meaningfulTitle =
    toolCall !== undefined && !isProviderGenericToolTitle(toolCall.title, toolCall.kind)
      ? toolCall.title
      : undefined;
  const toolName = readDevinPermissionToolName(toolCall) ?? meaningfulTitle;
  const meaningfulDetail =
    toolCall !== undefined && !isProviderGenericToolTitle(toolCall.detail, toolCall.kind)
      ? toolCall.detail
      : undefined;
  const rawInput = toolCall?.data.rawInput;
  const toolInput = isObject(rawInput)
    ? (rawInput.arguments ?? rawInput.input ?? rawInput)
    : rawInput;
  let paramsPreview: string | undefined;
  if (toolInput !== undefined) {
    try {
      paramsPreview = JSON.stringify(toolInput).slice(0, DEVIN_PERMISSION_PARAMS_PREVIEW_MAX_CHARS);
    } catch {
      paramsPreview = undefined;
    }
  }
  const detail =
    toolCall?.command ??
    (toolName !== undefined
      ? paramsPreview !== undefined
        ? `${toolName}: ${paramsPreview}`
        : toolName
      : (meaningfulTitle ?? meaningfulDetail));
  return {
    ...(detail !== undefined ? { detail } : {}),
    ...(toolName !== undefined ? { toolName } : {}),
    ...(toolInput !== undefined ? { input: toolInput } : {}),
  };
}

export function settleDevinActiveTurn(ctx: DevinSessionContext, turnId: TurnId): boolean {
  const childItems = [...ctx.assistantItemOwners]
    .filter(([, owner]) => owner.parentAgentId)
    .map(([itemId, owner]) =>
      owner.turnId ? scopeAcpRuntimeItemIdForTurn(PROVIDER, owner.turnId, itemId) : itemId,
    )
    .filter((itemId) => ctx.activeAssistantItemsWithContent.has(itemId));
  if (!clearAcpActiveTurn(ctx, turnId)) {
    return false;
  }
  for (const itemId of childItems) ctx.activeAssistantItemsWithContent.add(itemId);
  ctx.lastSettledTurnId = turnId;
  clearDevinActiveToolCallIdleState(ctx);
  return true;
}

export function resolveDevinCurrentIdleTimeoutMs(
  ctx: Pick<DevinSessionContext, "devinToolCallLifecycleById">,
  timeouts: DevinAdapterTimeouts,
): number {
  for (const lifecycle of ctx.devinToolCallLifecycleById.values()) {
    if (lifecycle === "active") {
      return timeouts.toolIdleMs;
    }
  }
  return timeouts.turnIdleMs;
}

export function updateDevinToolCallIdleState(
  ctx: Pick<DevinSessionContext, "devinToolCallLifecycleById">,
  toolCall: AcpToolCallState,
): void {
  const { toolCallId, status } = toolCall;
  if (status === "completed" || status === "failed") {
    ctx.devinToolCallLifecycleById.set(toolCallId, "terminal");
    return;
  }
  if (
    (status === "pending" || status === "inProgress") &&
    ctx.devinToolCallLifecycleById.get(toolCallId) !== "terminal"
  ) {
    ctx.devinToolCallLifecycleById.set(toolCallId, "active");
  }
}

export function clearDevinActiveToolCallIdleState(ctx: DevinSessionContext): void {
  ctx.devinToolCallLifecycleById.clear();
}

export function devinProviderRefsForAgent(ctx: DevinSessionContext, agentId: string | undefined) {
  return agentId
    ? {
        providerThreadId: agentId,
        providerParentThreadId: ctx.acpSessionId,
      }
    : undefined;
}
