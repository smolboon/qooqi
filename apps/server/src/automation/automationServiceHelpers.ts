import { autoRuntimeModeSelectionIssue } from "@qooqi/shared/runtimeMode";
import { isUnresolvedAutomationInstanceId } from "@qooqi/shared/providerInstances";
import { watchGateConfigError } from "./watchGate.ts";
import { WATCH_GATE_UNAVAILABLE_MESSAGE, hasWatchGateAccess } from "./watchGateAccess.ts";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import {
  AutomationId,
  AutomationRunId,
  CommandId,
  DEFAULT_AUTOMATION_FAST_INTERVAL_MAX_ITERATIONS,
  DEFAULT_AUTOMATION_HEARTBEAT_COOLDOWN_SECONDS,
  DEFAULT_AUTOMATION_MAX_RUNTIME_SECONDS,
  DEFAULT_AUTOMATION_MINIMUM_INTERVAL_SECONDS,
  DEFAULT_AUTOMATION_STOP_AFTER_CONSECUTIVE_FAILURES,
  MessageId,
  ThreadId,
  type AutomationAllowedCapability,
  type AutomationCompletionPolicy,
  type AutomationCreateInput,
  type AutomationDefinition,
  type AutomationRun,
  type AutomationRunResult,
  type AutomationRunStatus,
  type AutomationStreamEvent,
  type AutomationUpdateInput,
  type AutomationWatchGate,
  type AutomationWorktreeMode,
  type ProviderStartOptions,
  type RuntimeMode,
  type ServerSettings,
  type ThreadEnvironmentMode,
} from "@qooqi/contracts";
import {
  automationOwnsItsThread,
  automationRequiresTargetThread,
} from "@qooqi/shared/automationMode";
import { Effect } from "effect";
import {
  providerStartOptionsFromInstance,
  type ResolvedProviderInstance,
  resolveModelSelectionInstanceId,
  resolveProviderInstance,
} from "@qooqi/shared/providerInstances";
import { resolveTextGenerationInputForSelection } from "../git/textGenerationSelection.ts";
import { GROUPS_BETA_ONLY_MESSAGE, isServerGroupsEnabled } from "../projectAgent/groupsBetaGate.ts";
import { AutomationServiceError } from "./Errors.ts";
import {
  automationRunResultSummary,
  failedRunResult,
  normalizeAutomationCompletionReason,
} from "./runResult.ts";
import { resolveAutomationStopPolicy } from "./stopPolicy.ts";
import {
  type AutomationScheduleJitterContext,
  computeAutomationScheduleSpacingSeconds,
  computeNextAutomationRunAt,
  computeNextAutomationRunAtAfter,
} from "./schedule.ts";

const AUTOMATION_ERROR_MAX_CHARS = 4_000;
const FAST_INTERVAL_ACKNOWLEDGED_MINIMUM_SECONDS = 1;
export const AUTOMATION_COMPLETION_EVALUATION_WORKERS = 2;
export const AUTOMATION_COMPLETION_EVALUATION_QUEUE_CAPACITY = 100;
// A hung provider call would pin one of the few evaluation workers and starve every other heartbeat's stop check.
export const AUTOMATION_COMPLETION_EVALUATION_TIMEOUT_MS = 30_000;
export const AUTOMATION_HEARTBEAT_DEFER_RETRY_MS = 15_000;
export const AUTOMATION_HEARTBEAT_DEFER_WINDOW_MS = 10 * 60_000;
export const AUTOMATION_TIMED_HEARTBEAT_DEFER_WINDOW_MS = 60 * 60_000;
export const AUTOMATION_MEMORY_MAX_BYTES = 32 * 1_024;
export const AUTOMATION_DEFINITION_UPDATE_MAX_ATTEMPTS = 3;

export interface AutomationCompletionEvaluationJob {
  readonly definition: AutomationDefinition;
  readonly run: AutomationRun;
  readonly policy: Extract<AutomationCompletionPolicy, { type: "ai-evaluated" }>;
}

type AutomationCompletionTextGenerationInput =
  | NonNullable<ReturnType<typeof resolveTextGenerationInputForSelection>>
  | Record<string, never>;

const RUNTIME_MODE_RANK: Readonly<Record<RuntimeMode, number>> = {
  "approval-required": 0,
  auto: 1,
  "full-access": 2,
};

const WORKTREE_MODE_ISOLATION_RANK: Readonly<Record<AutomationWorktreeMode, number>> = {
  local: 0,
  auto: 1,
  worktree: 2,
};

/**
 * Restrict-only clamp for `runtimeModeOverride`: an override may tighten a run (e.g.
 * `"full-access"` -> `"approval-required"`), never escalate permissions upward.
 */
export function clampRuntimeModeOverride(
  base: RuntimeMode,
  override: RuntimeMode | undefined,
): RuntimeMode {
  if (override === undefined) return base;
  return RUNTIME_MODE_RANK[override] < RUNTIME_MODE_RANK[base] ? override : base;
}

/**
 * Restrict-only clamp for `worktreeModeOverride`: an override may isolate further (e.g.
 * `"local"` / `"auto"` -> `"worktree"`), never weaken `"worktree"` to `"auto"` or `"local"`.
 */
export function clampWorktreeModeOverride(
  base: AutomationWorktreeMode,
  override: AutomationWorktreeMode | undefined,
): AutomationWorktreeMode {
  if (override === undefined) return base;
  return WORKTREE_MODE_ISOLATION_RANK[override] > WORKTREE_MODE_ISOLATION_RANK[base]
    ? override
    : base;
}

function hasProviderStartOptions(options: ProviderStartOptions): boolean {
  return Object.values(options).some((value) => value !== undefined);
}

function providerOptionsForSelectedInstance(
  instance: ResolvedProviderInstance,
): ProviderStartOptions | undefined {
  const instanceOptions = providerStartOptionsFromInstance(instance);
  return instanceOptions && hasProviderStartOptions(instanceOptions) ? instanceOptions : undefined;
}

export function resolveEnabledProviderInstance(
  settings: ServerSettings,
  input: Parameters<typeof resolveProviderInstance>[1],
): ResolvedProviderInstance | null {
  const instance = resolveProviderInstance(settings, input);
  return instance?.enabled ? instance : null;
}

export function resolveAutomationDefinitionProviderOptionsForSettings(
  definition: Pick<AutomationDefinition, "modelSelection" | "providerOptions">,
  settings: ServerSettings,
): ProviderStartOptions | undefined {
  if (!definition.modelSelection) {
    return definition.providerOptions;
  }
  const selectionInstance = resolveEnabledProviderInstance(settings, {
    instanceId: resolveModelSelectionInstanceId(definition.modelSelection),
  });
  return selectionInstance ? providerOptionsForSelectedInstance(selectionInstance) : undefined;
}

export function resolveAutomationTurnProviderOptionsForSettings(
  definition: Pick<AutomationDefinition, "modelSelection" | "providerOptions">,
  settings: ServerSettings,
): Effect.Effect<ProviderStartOptions | undefined, AutomationServiceError> {
  if (!definition.modelSelection) {
    return Effect.succeed(definition.providerOptions);
  }
  const selectionInstanceId = resolveModelSelectionInstanceId(definition.modelSelection);
  const selectionInstance = resolveProviderInstance(settings, {
    instanceId: selectionInstanceId,
  });
  if (!selectionInstance) {
    return Effect.fail(
      new AutomationServiceError({
        message: `Automation provider instance '${selectionInstanceId}' is no longer configured.`,
      }),
    );
  }
  if (!selectionInstance.enabled) {
    return Effect.fail(
      new AutomationServiceError({
        message: `Automation provider instance '${selectionInstanceId}' is disabled.`,
      }),
    );
  }
  // Instance-backed turns carry only the selected model instance id. The provider reactor
  // resolves live launch options at dispatch time so secrets never enter orchestration events.
  return Effect.succeed(undefined);
}

export function resolveAutomationCompletionTextGenerationInputForSettings(
  definition: Pick<AutomationDefinition, "modelSelection" | "providerOptions">,
  settings: ServerSettings,
): AutomationCompletionTextGenerationInput {
  const selectionInstance = definition.modelSelection
    ? resolveEnabledProviderInstance(settings, {
        instanceId: resolveModelSelectionInstanceId(definition.modelSelection),
      })
    : null;
  const directProviderOptions = resolveAutomationDefinitionProviderOptionsForSettings(
    definition,
    settings,
  );
  const directInput = selectionInstance
    ? resolveTextGenerationInputForSelection(
        definition.modelSelection,
        directProviderOptions,
        selectionInstance.driver,
      )
    : null;
  if (directInput) {
    return directInput;
  }

  const fallbackInstance = resolveEnabledProviderInstance(settings, {
    instanceId: resolveModelSelectionInstanceId(settings.textGenerationModelSelection),
  });
  if (!fallbackInstance) {
    return {};
  }
  const fallbackProviderOptions = providerStartOptionsFromInstance(fallbackInstance);
  return (
    resolveTextGenerationInputForSelection(
      settings.textGenerationModelSelection,
      fallbackProviderOptions,
      fallbackInstance.driver,
    ) ?? {}
  );
}

export function isAutomationAvailable(definition: AutomationDefinition): boolean {
  return (
    (!definition.managedByProject && definition.schedule.type !== "project-event") ||
    isServerGroupsEnabled()
  );
}

export function assertAutomationAvailable(definition: AutomationDefinition) {
  return isAutomationAvailable(definition)
    ? Effect.void
    : Effect.fail(new AutomationServiceError({ message: GROUPS_BETA_ONLY_MESSAGE }));
}

export function isoNow(): string {
  return new Date().toISOString();
}

export function nextDefinitionUpdatedAt(previousUpdatedAt: string): string {
  const candidate = isoNow();
  const previousTime = Date.parse(previousUpdatedAt);
  const candidateTime = Date.parse(candidate);
  return Number.isFinite(previousTime) && candidateTime <= previousTime
    ? new Date(previousTime + 1).toISOString()
    : candidate;
}

export function makeAutomationId(): AutomationId {
  return AutomationId.makeUnsafe(`automation:${randomUUID()}`);
}

export function makeAutomationRunId(): AutomationRunId {
  return AutomationRunId.makeUnsafe(`automation-run:${randomUUID()}`);
}

export function makeAutomationCommandId(runId: AutomationRunId, suffix: string): CommandId {
  return CommandId.makeUnsafe(`automation:${runId}:${suffix}`);
}

export function deriveAutomationRunIds(runId: AutomationRunId) {
  return {
    threadId: ThreadId.makeUnsafe(`automation:${runId}:thread`),
    messageId: MessageId.makeUnsafe(`automation:${runId}:message`),
    threadCreateCommandId: CommandId.makeUnsafe(`automation:${runId}:thread-create`),
    turnStartCommandId: CommandId.makeUnsafe(`automation:${runId}:turn-start`),
  };
}

function redactSecrets(text: string): string {
  return text
    .replace(/\b(sk|pk|ghp|gho|ghs|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(
      /\b(authorization|bearer|token|api[_-]?key|secret|password)\b(\s*[=:]\s*|\s+)\S+/gi,
      "$1=[redacted]",
    );
}

export function errorMessage(cause: unknown): string {
  const raw =
    cause instanceof Error && cause.message.trim().length > 0 ? cause.message : String(cause);
  return redactSecrets(raw).slice(0, AUTOMATION_ERROR_MAX_CHARS);
}

// Recovery errors arrive multiply wrapped; walk the .cause chain (bounded, may be cyclic) to the real driver failure.
export function recoveryErrorMessage(error: unknown): string {
  let current: unknown = error;
  for (let depth = 0; depth < 8; depth += 1) {
    if (current == null || typeof current !== "object" || !("cause" in current)) {
      break;
    }
    const cause = (current as { readonly cause?: unknown }).cause;
    if (cause == null) {
      break;
    }
    current = cause;
  }
  return errorMessage(current);
}

function resultSummary(value: string | null | undefined, fallback?: string): string | null {
  return automationRunResultSummary(value, fallback);
}

export function completionFailureReason(error: unknown): string {
  const message = error instanceof AutomationServiceError ? error.message : errorMessage(error);
  return normalizeAutomationCompletionReason(`Stop check failed: ${message}`);
}

export function isSameAiCompletionPolicy(
  left: Extract<AutomationCompletionPolicy, { type: "ai-evaluated" }>,
  right: Extract<AutomationCompletionPolicy, { type: "ai-evaluated" }>,
): boolean {
  return left.stopWhen === right.stopWhen && left.confidenceThreshold === right.confidenceThreshold;
}

function isSameCompletionPolicy(
  left: AutomationCompletionPolicy,
  right: AutomationCompletionPolicy,
): boolean {
  if (left.type !== right.type) {
    return false;
  }
  if (left.type === "none") {
    return true;
  }
  return right.type === "ai-evaluated" && isSameAiCompletionPolicy(left, right);
}

const DEFAULT_COMPLETION_POLICY = { type: "none" } as const satisfies AutomationCompletionPolicy;

type CallerAutomationRunFailure =
  | "no-active-turn"
  | "not-automation-dispatched"
  | "turn-not-part-of-run";

export type CallerAutomationRunResolution =
  | { readonly run: AutomationRun }
  | { readonly reason: CallerAutomationRunFailure };

export const CALLER_AUTOMATION_RUN_FAILURES: Record<CallerAutomationRunFailure, string> = {
  "no-active-turn": "This operation is only available inside an active automation turn.",
  "not-automation-dispatched": "The active turn was not dispatched by an automation.",
  "turn-not-part-of-run": "The active turn was not dispatched by this automation run.",
};

export function completionPolicyForDefinition(
  definition: AutomationDefinition,
): AutomationCompletionPolicy {
  return definition.completionPolicy ?? DEFAULT_COMPLETION_POLICY;
}

function completionPolicyVersionForDefinition(definition: AutomationDefinition): number {
  return definition.completionPolicyVersion ?? 1;
}

function completionPolicyUpdatedAtForDefinition(definition: AutomationDefinition): string {
  return definition.completionPolicyUpdatedAt ?? definition.createdAt;
}

export function runUsesCurrentCompletionPolicy(
  run: AutomationRun,
  definition: AutomationDefinition,
): boolean {
  if (run.permissionSnapshot.completionPolicyVersion !== undefined) {
    return (
      run.permissionSnapshot.completionPolicyVersion ===
      completionPolicyVersionForDefinition(definition)
    );
  }
  const runPolicyAnchorMs = Date.parse(run.startedAt ?? run.createdAt);
  const policyUpdatedAtMs = Date.parse(completionPolicyUpdatedAtForDefinition(definition));
  return (
    Number.isFinite(runPolicyAnchorMs) &&
    Number.isFinite(policyUpdatedAtMs) &&
    runPolicyAnchorMs > policyUpdatedAtMs
  );
}

// Stop checks must only evaluate evidence from the just-finished heartbeat turn.
export function findRunCompletionMessages(input: {
  readonly run: AutomationRun;
  readonly thread: {
    readonly messages: ReadonlyArray<{
      readonly id: string;
      readonly role: string;
      readonly text: string;
      readonly turnId: string | null;
    }>;
  };
}) {
  const runMessages = input.thread.messages.filter(
    (message) =>
      message.id === input.run.messageId ||
      (input.run.turnId !== null && message.turnId === input.run.turnId),
  );
  const userMessage =
    input.thread.messages.find((message) => message.id === input.run.messageId)?.text ?? "";
  const assistantMessages = runMessages.filter((message) => message.role === "assistant");
  const runThreadContext = runMessages
    .slice(-8)
    .map((message) => `${message.role}: ${message.text}`)
    .join("\n\n");
  return {
    runUserMessage: userMessage,
    runAssistantText:
      assistantMessages.length > 0
        ? assistantMessages.map((message) => message.text).join("\n\n")
        : "",
    runThreadContext,
  };
}

export function resultForRunStatus(
  status: AutomationRunStatus,
  input: { readonly summary?: string | null; readonly now: string },
): AutomationRunResult | null {
  switch (status) {
    case "succeeded":
      return {
        outcome: "unknown",
        summary: resultSummary(input.summary),
        unread: true,
        archivedAt: null,
      };
    case "failed":
      return failedRunResult(input.summary);
    case "interrupted":
    case "cancelled":
    case "waiting-for-approval":
      return {
        outcome: "needs-attention",
        summary: resultSummary(input.summary, "Automation run needs attention."),
        severity: "warning",
        unread: true,
        archivedAt: null,
      };
    case "skipped":
      return {
        outcome: "no-findings",
        summary: resultSummary(input.summary, "Run skipped."),
        severity: "info",
        unread: false,
        archivedAt: input.now,
      };
    case "pending":
    case "claimed":
    case "running":
      return null;
  }
}

export function toServiceError(message: string) {
  return (cause: unknown) => new AutomationServiceError({ message, cause });
}

export function hasOwn<T extends object, K extends PropertyKey>(
  value: T,
  key: K,
): value is T & Record<K, unknown> {
  return Object.prototype.hasOwnProperty.call(value, key);
}

// Client-supplied provider options can be stale or hold secrets, so they never enter the persisted definition or events.
export function withoutAutomationProviderOptions<T extends { readonly providerOptions?: unknown }>(
  value: T,
): Omit<T, "providerOptions"> {
  const { providerOptions: _providerOptions, ...withoutProviderOptions } = value;
  return withoutProviderOptions;
}

export function withoutAutomationRunProviderOptions(run: AutomationRun): AutomationRun {
  const { providerOptions: _providerOptions, ...permissionSnapshot } = run.permissionSnapshot;
  return { ...run, permissionSnapshot };
}

export function sanitizeAutomationStreamEvent(event: AutomationStreamEvent): AutomationStreamEvent {
  switch (event.type) {
    case "snapshot":
      return {
        ...event,
        definitions: event.definitions.map((definition) =>
          withoutAutomationProviderOptions(definition),
        ),
        runs: event.runs.map(withoutAutomationRunProviderOptions),
      };
    case "definition-upserted":
      return {
        ...event,
        definition: withoutAutomationProviderOptions(event.definition),
      };
    case "run-upserted":
      return { ...event, run: withoutAutomationRunProviderOptions(event.run) };
    case "definition-deleted":
    case "memory-upserted":
      return event;
  }
}

export function allowedCapabilitiesFor(
  definition: AutomationDefinition,
): AutomationAllowedCapability[] {
  const capabilities: AutomationAllowedCapability[] = ["send-turn"];
  if (definition.worktreeMode !== "local") {
    capabilities.push("create-worktree");
  }
  if (definition.runtimeMode === "full-access") {
    capabilities.push("full-access");
  }
  return capabilities;
}

export function makePermissionSnapshot(
  definition: AutomationDefinition,
  now: string,
  settingsRevision?: number,
  _providerOptions?: ProviderStartOptions,
) {
  return {
    provider: definition.modelSelection.provider,
    ...(settingsRevision !== undefined ? { settingsRevision } : {}),
    modelSelection: definition.modelSelection,
    ...(!definition.modelSelection && definition.providerOptions
      ? { providerOptions: definition.providerOptions }
      : {}),
    completionPolicyVersion: completionPolicyVersionForDefinition(definition),
    iterationNumber: definition.iterationCount + 1,
    runtimeMode: definition.runtimeMode,
    interactionMode: definition.interactionMode,
    worktreeMode: definition.worktreeMode,
    allowedCapabilities: allowedCapabilitiesFor(definition),
    createdAt: now,
  };
}

function safeComputeNextRunAt(
  schedule: AutomationDefinition["schedule"],
  now: string,
  fallback: string | null,
  jitterContext?: AutomationScheduleJitterContext,
) {
  try {
    return computeNextAutomationRunAt(schedule, now, jitterContext);
  } catch {
    return fallback;
  }
}

export function effectiveMinimumIntervalSeconds(input: {
  readonly minimumIntervalSeconds: number;
  readonly acknowledgedRisks: readonly string[];
}): number {
  if (
    input.acknowledgedRisks.includes("fast-interval") &&
    input.minimumIntervalSeconds === DEFAULT_AUTOMATION_MINIMUM_INTERVAL_SECONDS
  ) {
    return FAST_INTERVAL_ACKNOWLEDGED_MINIMUM_SECONDS;
  }
  return input.minimumIntervalSeconds;
}

export function riskAcknowledgementError(input: {
  readonly runtimeMode: AutomationDefinition["runtimeMode"];
  readonly worktreeMode: AutomationDefinition["worktreeMode"];
  readonly acknowledgedRisks: readonly string[];
}): string | null {
  const acknowledgedRisks = new Set(input.acknowledgedRisks);
  if (input.runtimeMode === "full-access" && !acknowledgedRisks.has("full-access")) {
    return "Automation full-access mode requires an explicit acknowledgement.";
  }
  if (input.worktreeMode === "local" && !acknowledgedRisks.has("local-checkout")) {
    return "Automation local checkout mode requires an explicit acknowledgement.";
  }
  return null;
}

export function fastIntervalPolicyError(input: {
  readonly schedule: AutomationDefinition["schedule"];
  readonly enabled: boolean;
  readonly maxIterations: AutomationDefinition["maxIterations"];
  readonly acknowledgedRisks: readonly string[];
  readonly now: string;
}): string | null {
  const spacingSeconds = computeAutomationScheduleSpacingSeconds(input.schedule, input.now);
  if (spacingSeconds === null || spacingSeconds >= DEFAULT_AUTOMATION_MINIMUM_INTERVAL_SECONDS) {
    return null;
  }
  if (!input.acknowledgedRisks.includes("fast-interval")) {
    return `Automation schedule must run at least ${DEFAULT_AUTOMATION_MINIMUM_INTERVAL_SECONDS} seconds apart.`;
  }
  const exceedsFastIterationCap =
    input.maxIterations === null ||
    input.maxIterations > DEFAULT_AUTOMATION_FAST_INTERVAL_MAX_ITERATIONS;
  // Pausing a legacy fast loop must always remain possible; enforce the hard cap only for
  // definitions that will continue running.
  if (input.enabled && exceedsFastIterationCap) {
    return `Fast interval automations must set max iterations to ${DEFAULT_AUTOMATION_FAST_INTERVAL_MAX_ITERATIONS} runs or fewer.`;
  }
  return null;
}

export function proposalCreateError(input: AutomationCreateInput): string | null {
  if (input.proposalState === "accepted" || input.proposalState === "dismissed") {
    return "New automation proposals must start in the pending state.";
  }
  if (input.proposalState === "pending" && input.enabled !== false) {
    return "Pending automation proposals must be created disabled.";
  }
  return null;
}

export function matchesHeartbeatRequest(
  definition: AutomationDefinition,
  input: AutomationCreateInput,
): boolean {
  const pendingRequest = input.proposalState === "pending";
  const matchingState =
    definition.proposalState === "pending"
      ? pendingRequest && !definition.enabled
      : definition.enabled &&
        (pendingRequest
          ? definition.proposalState === "accepted"
          : !definition.proposalState || definition.proposalState === "accepted");
  return (
    matchingState &&
    !definition.managedByProject &&
    definition.mode === "heartbeat" &&
    definition.sourceThreadId === input.sourceThreadId &&
    definition.targetThreadId === input.targetThreadId &&
    definition.name === input.name &&
    definition.prompt === input.prompt &&
    isDeepStrictEqual(definition.schedule, input.schedule) &&
    isDeepStrictEqual(definition.watchGate ?? null, input.watchGate ?? null) &&
    isDeepStrictEqual(
      {
        ...definition.modelSelection,
        instanceId: resolveModelSelectionInstanceId(definition.modelSelection),
      },
      {
        ...input.modelSelection,
        instanceId: resolveModelSelectionInstanceId(input.modelSelection),
      },
    ) &&
    definition.runtimeMode === (input.runtimeMode ?? "approval-required") &&
    definition.interactionMode === (input.interactionMode ?? "default") &&
    definition.worktreeMode === (input.worktreeMode ?? "auto") &&
    definition.notificationPolicy === (input.notificationPolicy ?? "all") &&
    definition.heartbeatCooldownSeconds ===
      (input.heartbeatCooldownSeconds ?? DEFAULT_AUTOMATION_HEARTBEAT_COOLDOWN_SECONDS) &&
    definition.maxIterations === (input.maxIterations ?? null) &&
    definition.stopAfterConsecutiveFailures === input.stopAfterConsecutiveFailures &&
    isDeepStrictEqual(definition.completionPolicy, input.completionPolicy ?? { type: "none" }) &&
    definition.minimumIntervalSeconds ===
      (input.minimumIntervalSeconds ?? DEFAULT_AUTOMATION_MINIMUM_INTERVAL_SECONDS) &&
    definition.maxRuntimeSeconds ===
      (input.maxRuntimeSeconds === undefined
        ? DEFAULT_AUTOMATION_MAX_RUNTIME_SECONDS
        : input.maxRuntimeSeconds) &&
    isDeepStrictEqual(definition.retryPolicy, input.retryPolicy ?? { type: "none" }) &&
    definition.misfirePolicy === (input.misfirePolicy ?? "coalesce") &&
    isDeepStrictEqual(definition.acknowledgedRisks, input.acknowledgedRisks ?? [])
  );
}

export function isBeforeIso(value: string, comparison: string): boolean {
  const valueMs = Date.parse(value);
  const comparisonMs = Date.parse(comparison);
  return Number.isFinite(valueMs) && Number.isFinite(comparisonMs) && valueMs < comparisonMs;
}

export function hasExceededMaxRuntime(
  definition: AutomationDefinition,
  run: AutomationRun,
  now: string,
): boolean {
  if (definition.maxRuntimeSeconds === null || run.startedAt === null) {
    return false;
  }
  const startedAtMs = Date.parse(run.startedAt);
  const nowMs = Date.parse(now);
  return (
    Number.isFinite(startedAtMs) &&
    Number.isFinite(nowMs) &&
    nowMs - startedAtMs >= definition.maxRuntimeSeconds * 1000
  );
}

export function runUsesExistingThread(run: AutomationRun): boolean {
  return run.threadCreateCommandId === null;
}

export function definitionReachedMaxIterations(definition: AutomationDefinition): boolean {
  return definition.maxIterations !== null && definition.iterationCount >= definition.maxIterations;
}

export function scheduledOccurrenceForDefinition(
  definition: AutomationDefinition,
  now: string,
  jitterContext: AutomationScheduleJitterContext,
) {
  const plannedScheduledFor = definition.nextRunAt ?? now;
  const missed = isBeforeIso(plannedScheduledFor, now);
  const scheduledFor =
    missed && definition.misfirePolicy === "run-latest" ? now : plannedScheduledFor;
  const nextRunAt = computeNextAutomationRunAtAfter(
    definition.schedule,
    scheduledFor,
    now,
    jitterContext,
  );
  return {
    scheduledFor,
    nextRunAt,
    skip: missed && definition.misfirePolicy === "skip",
  };
}

function isSameWatchGate(a: AutomationWatchGate | null, b: AutomationWatchGate | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function mergeDefinitionUpdate(
  current: AutomationDefinition,
  input: AutomationUpdateInput,
  now: string,
  jitterContext: AutomationScheduleJitterContext,
): AutomationDefinition {
  const schedule = input.schedule ?? current.schedule;
  const nextRunAt =
    schedule.type === "manual" || schedule.type === "project-event"
      ? null
      : input.schedule
        ? safeComputeNextRunAt(schedule, now, current.nextRunAt, jitterContext)
        : (current.nextRunAt ?? safeComputeNextRunAt(schedule, now, null, jitterContext));
  const mode = input.mode ?? current.mode;
  const currentCompletionPolicy = completionPolicyForDefinition(current);
  const completionPolicy = input.completionPolicy ?? currentCompletionPolicy;
  const completionPolicyChanged = !isSameCompletionPolicy(
    currentCompletionPolicy,
    completionPolicy,
  );
  const targetThreadId =
    mode !== current.mode
      ? automationRequiresTargetThread(mode)
        ? ((input.targetThreadId as AutomationDefinition["targetThreadId"] | undefined) ?? null)
        : null
      : automationOwnsItsThread(mode)
        ? current.targetThreadId
        : hasOwn(input, "targetThreadId")
          ? ((input.targetThreadId as AutomationDefinition["targetThreadId"] | undefined) ?? null)
          : current.targetThreadId;
  const maxIterations = hasOwn(input, "maxIterations")
    ? ((input.maxIterations as AutomationDefinition["maxIterations"] | undefined) ?? null)
    : current.maxIterations;
  const enabled = input.enabled ?? current.enabled;
  const userDisabled = current.enabled && !enabled;
  const userReenabled = !current.enabled && enabled;
  const userRestartedExhaustedLoop =
    userReenabled &&
    (current.disabledReason === "max-iterations" ||
      (maxIterations !== null && current.iterationCount >= maxIterations));
  const currentFailureThreshold =
    current.stopAfterConsecutiveFailures === undefined
      ? DEFAULT_AUTOMATION_STOP_AFTER_CONSECUTIVE_FAILURES
      : current.stopAfterConsecutiveFailures;
  const nextDefinition: AutomationDefinition = {
    ...current,
    projectId: input.projectId ?? current.projectId,
    sourceThreadId: hasOwn(input, "sourceThreadId")
      ? ((input.sourceThreadId as AutomationDefinition["sourceThreadId"] | undefined) ?? null)
      : current.sourceThreadId,
    name: input.name ?? current.name,
    prompt: input.prompt ?? current.prompt,
    schedule,
    enabled,
    nextRunAt,
    modelSelection: input.modelSelection ?? current.modelSelection,
    runtimeMode: input.runtimeMode ?? current.runtimeMode,
    interactionMode: input.interactionMode ?? current.interactionMode,
    worktreeMode: input.worktreeMode ?? current.worktreeMode,
    mode,
    targetThreadId,
    proposalState: current.proposalState,
    notificationPolicy: input.notificationPolicy ?? current.notificationPolicy,
    heartbeatCooldownSeconds: input.heartbeatCooldownSeconds ?? current.heartbeatCooldownSeconds,
    maxIterations,
    stopAfterConsecutiveFailures: resolveAutomationStopPolicy(input, currentFailureThreshold),
    consecutiveFailureCount: userReenabled ? 0 : current.consecutiveFailureCount,
    disabledReason: userDisabled ? "user" : userReenabled ? null : current.disabledReason,
    disabledAt: userDisabled ? now : userReenabled ? null : current.disabledAt,
    completionPolicy,
    completionPolicyVersion: completionPolicyChanged
      ? completionPolicyVersionForDefinition(current) + 1
      : completionPolicyVersionForDefinition(current),
    completionPolicyUpdatedAt: completionPolicyChanged
      ? now
      : completionPolicyUpdatedAtForDefinition(current),
    minimumIntervalSeconds: input.minimumIntervalSeconds ?? current.minimumIntervalSeconds,
    maxRuntimeSeconds: hasOwn(input, "maxRuntimeSeconds")
      ? ((input.maxRuntimeSeconds as AutomationDefinition["maxRuntimeSeconds"] | undefined) ?? null)
      : current.maxRuntimeSeconds,
    retryPolicy: input.retryPolicy ?? current.retryPolicy,
    misfirePolicy: input.misfirePolicy ?? current.misfirePolicy,
    acknowledgedRisks: input.acknowledgedRisks ?? current.acknowledgedRisks,
    iterationCount: userRestartedExhaustedLoop ? 0 : current.iterationCount,
    updatedAt: now,
  };
  const { watchGate: _gate, watchGateState: _gateState, ...ungated } = nextDefinition;
  const watchGate = hasOwn(input, "watchGate")
    ? (input.watchGate ?? null)
    : (current.watchGate ?? null);
  const gated: AutomationDefinition = watchGate
    ? {
        ...ungated,
        watchGate,
        watchGateState: isSameWatchGate(current.watchGate ?? null, watchGate)
          ? (current.watchGateState ?? null)
          : null,
      }
    : ungated;

  return withoutAutomationProviderOptions(gated);
}

export type ThreadEnvironment = {
  readonly envMode: ThreadEnvironmentMode;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly associatedWorktreePath: string | null;
  readonly associatedWorktreeBranch: string | null;
  readonly associatedWorktreeRef: string | null;
};

export const localThreadEnvironment: ThreadEnvironment = {
  envMode: "local",
  branch: null,
  worktreePath: null,
  associatedWorktreePath: null,
  associatedWorktreeBranch: null,
  associatedWorktreeRef: null,
};

export const SCHEDULER_LEASE_TTL_MS = 120_000;

export const validateWatchGate = (input: Parameters<typeof watchGateConfigError>[0]) => {
  const message = watchGateConfigError(input);
  return message ? Effect.fail(new AutomationServiceError({ message })) : Effect.void;
};

export const requireWatchGateAccess = (watchGate: AutomationWatchGate | null | undefined) =>
  Effect.gen(function* () {
    if (!watchGate || (yield* hasWatchGateAccess)) return;
    return yield* Effect.fail(
      new AutomationServiceError({ message: WATCH_GATE_UNAVAILABLE_MESSAGE }),
    );
  });

export const validateSchedulePolicy = (input: {
  readonly schedule: AutomationDefinition["schedule"];
  readonly enabled: boolean;
  readonly maxIterations: AutomationDefinition["maxIterations"];
  readonly minimumIntervalSeconds: number;
  readonly acknowledgedRisks: readonly string[];
  readonly now: string;
}) =>
  Effect.try({
    try: () => {
      const spacingSeconds = computeAutomationScheduleSpacingSeconds(input.schedule, input.now);
      const fastIntervalError = fastIntervalPolicyError(input);
      if (fastIntervalError) {
        throw new Error(fastIntervalError);
      }
      const minimumIntervalSeconds = effectiveMinimumIntervalSeconds(input);
      if (spacingSeconds !== null && spacingSeconds < minimumIntervalSeconds) {
        throw new Error(
          `Automation schedule must run at least ${minimumIntervalSeconds} seconds apart.`,
        );
      }
      const nextRunAt = computeNextAutomationRunAt(input.schedule, input.now);
      if (
        input.enabled &&
        input.schedule.type !== "manual" &&
        input.schedule.type !== "project-event" &&
        nextRunAt === null
      ) {
        throw new Error("Automation schedule must have a future run time.");
      }
    },
    catch: (cause) =>
      new AutomationServiceError({
        message: errorMessage(cause),
        cause,
      }),
  }).pipe(Effect.asVoid);

export const validateExecutionPolicies = (input: {
  readonly retryPolicy: AutomationDefinition["retryPolicy"];
}) =>
  input.retryPolicy.type === "none"
    ? Effect.void
    : Effect.fail(
        new AutomationServiceError({
          message: "Automation retry policies are not supported yet.",
        }),
      );

export const validateResolvedAutomationIdentity = (
  modelSelection: AutomationDefinition["modelSelection"],
) =>
  isUnresolvedAutomationInstanceId(modelSelection.instanceId)
    ? Effect.fail(
        new AutomationServiceError({
          message:
            "Automation uses an unresolved legacy provider account. Select a configured provider account before enabling or running it.",
        }),
      )
    : Effect.void;

export const validateRiskAcknowledgements = (input: {
  readonly runtimeMode: AutomationDefinition["runtimeMode"];
  readonly worktreeMode: AutomationDefinition["worktreeMode"];
  readonly acknowledgedRisks: readonly string[];
}) => {
  const message = riskAcknowledgementError(input);
  return message
    ? Effect.fail(
        new AutomationServiceError({
          message,
        }),
      )
    : Effect.void;
};

export const validateAutoRuntimeMode = (input: {
  readonly modelSelection: AutomationDefinition["modelSelection"];
  readonly runtimeMode: AutomationDefinition["runtimeMode"];
}) => {
  const issue = autoRuntimeModeSelectionIssue(input);
  return issue === null ? Effect.void : Effect.fail(new AutomationServiceError({ message: issue }));
};

export const validateFastIntervalPolicy = (input: {
  readonly schedule: AutomationDefinition["schedule"];
  readonly enabled: boolean;
  readonly maxIterations: AutomationDefinition["maxIterations"];
  readonly acknowledgedRisks: readonly string[];
  readonly now: string;
}) =>
  Effect.try({
    try: () => fastIntervalPolicyError(input),
    catch: (cause) => new AutomationServiceError({ message: errorMessage(cause), cause }),
  }).pipe(
    Effect.flatMap((message) =>
      message ? Effect.fail(new AutomationServiceError({ message })) : Effect.void,
    ),
  );
