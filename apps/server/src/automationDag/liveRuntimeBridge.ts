// FILE: liveRuntimeBridge.ts
// Purpose: Live runtime bridge connecting `AutomationDagService` into Qooqi's automation
//          settlement lifecycle (`automation_links` DAG chaining), typed run `outputFields`
//          validation/rule evaluation, and durable `agent_waits` safe built-in probing &
//          deduplicated wakeup delivery. Strictly inert with zero I/O/timers on Stable.
// Layer: Server automation DAG live runtime integration

import {
  CommandId,
  MessageId,
  ThreadId,
  TurnId,
  type AgentWaitRecord,
  type AutomationCascadeLineage,
  type AutomationId,
  type AutomationOutputDecision,
  type AutomationOutputFieldSchema,
  type AutomationOutputRecord,
  type AutomationOutputRule,
  type AutomationRun,
  type AutomationRunId,
  type AutomationWatchGate,
  type OrchestrationEvent,
  type OrchestrationThreadShell,
  type ProjectId,
} from "@qooqi/contracts";
import { isTerminalAutomationRunStatus } from "@qooqi/shared/automationRunLifecycle";
import { Cause, Duration, Effect, Layer, Option, Queue, Scope, ServiceMap, Stream } from "effect";

import type { ToolEntry } from "../agentGateway/toolRuntime.ts";
import { GatewayToolError, gatewayToolErrorResult } from "../agentGateway/toolRuntime.ts";
import { mcpToolResultJson } from "../agentGateway/protocol.ts";
import { ToolInputError, errorText, readStringArg } from "../agentGateway/toolInput.ts";
import {
  resolveTypedOutputRunDecision,
  validateAutomationRunTypedOutput,
  type AutomationRunTypedOutputConfig,
} from "../automation/runResult.ts";
import {
  AutomationService,
  type AutomationRunNowOptions,
  type AutomationServiceShape,
} from "../automation/Services/AutomationService.ts";
import { AutomationWatchGates } from "../automation/Services/AutomationWatchGates.ts";
import type { WatchGateEvaluator } from "../automation/watchGateProbes.ts";
import { threadHasInFlightTurn } from "../orchestration/commandInvariants.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../orchestration/Services/OrchestrationEngine.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  AGENT_WAIT_UNTRUSTED_WAKEUP_NOTICE,
  type AgentWaitProbeDependencies,
  type AgentWaitWakeupEvent,
  type PollDueWaitsResult,
  type ThreadSettledProbeResult,
} from "./agentWaitsService.ts";
import type {
  AutomationDagDispatchPlan,
  DownstreamDispatchPlanItem,
  SettledRunStatus,
} from "./automationLinksDag.ts";
import {
  createAutomationDagDisabledError,
  isAutomationDagBetaEnabled,
  type AutomationDagDesktopFlavor,
} from "./betaGate.ts";
import { AutomationDagError } from "./errors.ts";
import { redactNullableText, redactStringRecord, redactText } from "./secretRedaction.ts";
import {
  AutomationDagService,
  type AutomationDagServiceShape,
} from "./Services/AutomationDagService.ts";
import type { AutomationOutputEvaluationResult } from "./typedOutputs.ts";

const DEFAULT_WAIT_PUMP_INTERVAL_MS = 10_000;
const MAX_TRACKED_RUN_ENTRIES = 2_048;
const MAX_TRACKED_WAKEUP_DELIVERIES = 4_096;
const WAIT_WAKEUP_BOUNDARY_BEGIN = "--- BEGIN UNTRUSTED WAIT EVENT DATA ---";
const WAIT_WAKEUP_BOUNDARY_END = "--- END UNTRUSTED WAIT EVENT DATA ---";

const THREAD_SETTLEMENT_WAKE_EVENTS: ReadonlySet<OrchestrationEvent["type"]> = new Set([
  "thread.turn-diff-completed",
  "thread.session-set",
  "thread.turn-interrupt-requested",
]);

const ALLOWED_WATCH_GATE_TYPES: ReadonlySet<AutomationWatchGate["type"]> = new Set([
  "pr-checks",
  "branch-head",
  "url",
]);

export interface AutomationTypedOutputPolicy {
  readonly automationId: AutomationId;
  readonly fields: readonly AutomationOutputFieldSchema[];
  readonly rules?: readonly AutomationOutputRule[] | undefined;
}

export interface RecordedRunTypedOutput {
  readonly automationId: AutomationId;
  readonly runId: AutomationRunId;
  readonly output: AutomationOutputRecord;
  readonly redactedFields: readonly string[];
  readonly evaluation: AutomationOutputEvaluationResult | null;
  readonly reportDecision: "notify" | "silent";
  readonly dagDecision: AutomationOutputDecision;
  readonly stopMatched: boolean;
}

export interface DownstreamDispatchExecutionOutcome {
  readonly item: DownstreamDispatchPlanItem;
  readonly dispatched: boolean;
  readonly downstreamRunId: AutomationRunId | null;
  readonly error: string | null;
}

export interface RunSettlementBridgeResult {
  readonly status: "processed" | "duplicate" | "ignored-non-terminal" | "feature-disabled";
  readonly runId: AutomationRunId;
  readonly automationId: AutomationId;
  readonly plan: AutomationDagDispatchPlan | null;
  readonly executedDispatches: readonly DownstreamDispatchExecutionOutcome[];
}

export interface AgentWaitWakeupDeliveryOutcome {
  readonly deliveryId: string;
  readonly waitId: AgentWaitRecord["id"];
  readonly delivered: boolean;
  readonly targetKind: "thread" | "automation" | "none";
  readonly skippedReason?: string | undefined;
}

export interface SafeThreadSettledProbeDependencies {
  readonly snapshotQuery: Pick<ProjectionSnapshotQueryShape, "getThreadShellById">;
  /** Optional project-id resolver for automation-owned waits (enforces same-project reads). */
  readonly resolveAutomationProjectId?: (
    automationId: AutomationId,
  ) => Effect.Effect<ProjectId | null, unknown> | Promise<ProjectId | null>;
}

export interface BuiltInWaitProbesDependencies extends SafeThreadSettledProbeDependencies {
  /** Qooqi's built-in watch-gate evaluator (`watchGateProbes.ts`: pr-checks, branch-head, url). */
  readonly evaluateWatchGate?: WatchGateEvaluator | undefined;
}

export interface DeliverAgentWaitWakeupDependencies {
  readonly snapshotQuery: Pick<ProjectionSnapshotQueryShape, "getThreadShellById">;
  readonly orchestrationEngine?: Pick<OrchestrationEngineShape, "dispatch"> | undefined;
  readonly automationService?: Pick<AutomationServiceShape, "runNow"> | undefined;
}

export interface MakeAutomationDagLiveRuntimeBridgeOptions {
  /** Explicit desktop flavor override (defaults to `QOOQI_DESKTOP_BUNDLE_ID`). */
  readonly desktopFlavor?: AutomationDagDesktopFlavor | undefined;
  /** Explicit beta-gate override; defaults to `dagService.enabled && isAutomationDagBetaEnabled()`. */
  readonly enabled?: boolean | undefined;
  /** Optional policy lookup callback in addition to `registerOutputPolicy`. */
  readonly resolveOutputPolicy?: (
    automationId: AutomationId,
  ) => AutomationTypedOutputPolicy | null | undefined;
  /** Optional custom downstream dispatcher (defaults to `automationService.runNow`). */
  readonly dispatchDownstream?: (
    item: DownstreamDispatchPlanItem,
  ) => Effect.Effect<{ readonly runId: AutomationRunId | null }, unknown>;
  /** Optional custom wakeup delivery callback (defaults to `deliverAgentWaitWakeup`). */
  readonly deliverWakeup?: (
    event: AgentWaitWakeupEvent,
  ) => Effect.Effect<AgentWaitWakeupDeliveryOutcome, unknown>;
  /** Optional safe watch-gate evaluator override (defaults to `AutomationWatchGates` if provided). */
  readonly evaluateWatchGate?: WatchGateEvaluator | undefined;
  /** Optional project-id resolver for automation-owned `thread-settled` waits. */
  readonly resolveAutomationProjectId?: (
    automationId: AutomationId,
  ) => Effect.Effect<ProjectId | null, unknown> | Promise<ProjectId | null>;
  /** Background wait-pump interval in ms when `start()` is invoked (default 10s; <= 0 disables timer). */
  readonly waitPollIntervalMs?: number | undefined;
  /** Whether `start()` immediately recovers persisted waits from disk (inert on Stable). */
  readonly recoverWaitsOnStartup?: boolean | undefined;
  /** Optional automation service override (defaults to `Effect.serviceOption(AutomationService)`). */
  readonly automationService?:
    | Pick<AutomationServiceShape, "runNow" | "streamEvents" | "list">
    | undefined;
  /** Optional orchestration engine override (defaults to `Effect.serviceOption(OrchestrationEngineService)`). */
  readonly orchestrationEngine?:
    | Pick<OrchestrationEngineShape, "dispatch" | "streamDomainEvents">
    | undefined;
  /** Optional snapshot query override (defaults to `Effect.serviceOption(ProjectionSnapshotQuery)`). */
  readonly snapshotQuery?: Pick<ProjectionSnapshotQueryShape, "getThreadShellById"> | undefined;
}

export interface AutomationDagLiveRuntimeBridgeShape {
  readonly enabled: boolean;
  /** Register typed output fields and zero-LLM rules for an automation. Refused on Stable. */
  readonly registerOutputPolicy: (
    policy: AutomationTypedOutputPolicy,
  ) => Effect.Effect<void, AutomationDagError>;
  /** Remove a previously registered typed output policy. Refused on Stable. */
  readonly removeOutputPolicy: (
    automationId: AutomationId,
  ) => Effect.Effect<boolean, AutomationDagError>;
  /** Inspect the registered typed output policy for an automation. Refused on Stable. */
  readonly getOutputPolicy: (
    automationId: AutomationId,
  ) => Effect.Effect<AutomationTypedOutputPolicy | null, AutomationDagError>;
  /**
   * Validates, secret-redacts, evaluates zero-LLM rules, and records optional typed `outputFields`
   * reported during automation run completion. Authoritatively refused on Stable with zero I/O.
   */
  readonly recordReportedTypedOutput: (input: {
    readonly automationId: AutomationId;
    readonly runId: AutomationRunId;
    readonly rawOutputFields: unknown;
    readonly callerDecision: "notify" | "silent";
  }) => Effect.Effect<RecordedRunTypedOutput, AutomationDagError>;
  /** Read recorded validated typed output for a run (or null if none). Refused on Stable. */
  readonly getRecordedRunTypedOutput: (
    runId: AutomationRunId,
  ) => Effect.Effect<RecordedRunTypedOutput | null, AutomationDagError>;
  /** Associate a cascade lineage with an in-flight run ID (used by multi-hop tests & dispatch). */
  readonly trackRunLineage: (
    runId: AutomationRunId,
    lineage: AutomationCascadeLineage,
  ) => Effect.Effect<void, AutomationDagError>;
  /**
   * Evaluates `automation_links` downstream DAG edges for a settled automation run and
   * dispatches matching downstream runs with cycle/depth guards, silent-run short-circuit,
   * and secret-redacted untrusted-data context. Returns `feature-disabled` with zero I/O on Stable.
   */
  readonly handleRunSettled: (
    run: AutomationRun,
  ) => Effect.Effect<RunSettlementBridgeResult, AutomationDagError>;
  /** Executes one deterministic durable wait poll & wakeup delivery pass. Refused on Stable. */
  readonly pollAndWakeDueWaits: () => Effect.Effect<PollDueWaitsResult, AutomationDagError>;
  /** Recovers persisted waits from disk and runs one poll/wakeup pass. Refused on Stable. */
  readonly recoverAndPollWaits: () => Effect.Effect<
    {
      readonly recoveredWaits: readonly AgentWaitRecord[];
      readonly pollResult: PollDueWaitsResult;
    },
    AutomationDagError
  >;
  /**
   * Starts the scoped live DAG settlement subscriber and durable wait wakeup pump.
   * Strictly a zero-I/O, zero-timer, zero-fiber no-op on Stable (`production`).
   */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
}

export class AutomationDagLiveRuntimeBridge extends ServiceMap.Service<
  AutomationDagLiveRuntimeBridge,
  AutomationDagLiveRuntimeBridgeShape
>()("qooqi/automationDag/LiveRuntimeBridge") {}

function rememberBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

function rememberBoundedSet<K>(set: Set<K>, key: K, maxSize: number): void {
  if (set.has(key)) {
    set.delete(key);
  }
  set.add(key);
  while (set.size > maxSize) {
    const oldest = set.values().next();
    if (oldest.done) break;
    set.delete(oldest.value);
  }
}

function toSettledRunStatus(status: AutomationRun["status"]): SettledRunStatus | null {
  switch (status) {
    case "succeeded":
    case "failed":
    case "cancelled":
    case "interrupted":
    case "skipped":
      return status;
    default:
      return null;
  }
}

function neutralizeWaitBoundaryMarkers(value: string): string {
  return value
    .replaceAll(WAIT_WAKEUP_BOUNDARY_BEGIN, "[escaped-wait-boundary-begin]")
    .replaceAll(WAIT_WAKEUP_BOUNDARY_END, "[escaped-wait-boundary-end]");
}

/**
 * Formats a settled durable wait event as a secret-redacted, explicitly delimited
 * untrusted-data wakeup block suitable for resuming an owning thread or automation.
 */
export function formatAgentWaitWakeupFrame(event: AgentWaitWakeupEvent): string {
  const { wait, payload } = event;
  const safePayload = {
    waitId: wait.id,
    deliveryId: redactText(payload.deliveryId),
    label: redactNullableText(wait.label),
    reason: payload.reason,
    waitStatus: wait.status,
    conditionType: wait.condition.type,
    triggeredAt: payload.triggeredAt,
    summary: redactText(payload.summary),
    observedValue: payload.observedValue ? redactStringRecord(payload.observedValue) : null,
  };
  const body = neutralizeWaitBoundaryMarkers(JSON.stringify(safePayload, null, 2));
  return [
    "[DURABLE WAIT WAKEUP — EXTERNAL EVENT DATA ONLY]",
    AGENT_WAIT_UNTRUSTED_WAKEUP_NOTICE,
    WAIT_WAKEUP_BOUNDARY_BEGIN,
    body,
    WAIT_WAKEUP_BOUNDARY_END,
  ].join("\n");
}

function evaluateThreadShellSettlement(shell: OrchestrationThreadShell): ThreadSettledProbeResult {
  if (
    shell.hasPendingApprovals === true ||
    shell.hasPendingUserInput === true ||
    threadHasInFlightTurn(shell)
  ) {
    return {
      settled: false,
      status: "running",
      summary: `Thread ${shell.id} still has an active turn or pending interaction.`,
    };
  }
  const latestTurn = shell.latestTurn;
  if (latestTurn === null) {
    return {
      settled: false,
      status: "idle",
      summary: `Thread ${shell.id} has not started a turn yet.`,
    };
  }
  if (latestTurn.state === "running") {
    return {
      settled: false,
      status: "running",
      summary: `Thread ${shell.id} turn ${latestTurn.turnId} is still running.`,
    };
  }
  if (latestTurn.state === "error") {
    const rawReason = shell.session?.lastError ?? "Target thread turn failed.";
    return {
      settled: true,
      status: "failed",
      summary: redactText(rawReason),
    };
  }
  if (latestTurn.state === "interrupted") {
    return {
      settled: true,
      status: "failed",
      summary: `Thread ${shell.id} turn ${latestTurn.turnId} was interrupted.`,
    };
  }
  const preview = shell.latestReplyPreview ? redactText(shell.latestReplyPreview) : undefined;
  return {
    settled: true,
    status: "completed",
    summary: preview ?? `Thread ${shell.id} completed turn ${latestTurn.turnId}.`,
  };
}

/**
 * Builds a safe built-in `thread-settled` probe backed strictly by `ProjectionSnapshotQuery`.
 * Enforces same-project containment between the owning thread/automation and the target thread
 * and never spawns shell commands or external processes.
 */
export function makeSafeThreadSettledProbe(
  deps: SafeThreadSettledProbeDependencies,
): NonNullable<AgentWaitProbeDependencies["checkThreadSettled"]> {
  return (targetThreadId: ThreadId, wait: AgentWaitRecord) =>
    Effect.gen(function* () {
      const targetOption = yield* deps.snapshotQuery.getThreadShellById(targetThreadId);
      if (Option.isNone(targetOption)) {
        return {
          settled: false,
          status: "idle",
          summary: `Target thread ${targetThreadId} was not found.`,
        } satisfies ThreadSettledProbeResult;
      }
      const targetShell = targetOption.value;

      if (wait.ownerThreadId === null && wait.ownerAutomationId === null) {
        return yield* Effect.fail(
          new AutomationDagError({
            code: "UNSAFE_CONDITION",
            message: "Thread-settled wait has no verified owning thread or automation.",
          }),
        );
      }

      // Enforce strict same-project ownership against owning thread when present.
      if (wait.ownerThreadId !== null) {
        const ownerOption = yield* deps.snapshotQuery.getThreadShellById(wait.ownerThreadId);
        if (Option.isNone(ownerOption)) {
          return yield* Effect.fail(
            new AutomationDagError({
              code: "UNSAFE_CONDITION",
              message: "Owning thread for thread-settled wait no longer exists.",
            }),
          );
        }
        if (ownerOption.value.projectId !== targetShell.projectId) {
          return yield* Effect.fail(
            new AutomationDagError({
              code: "UNSAFE_CONDITION",
              message: "Cross-project thread-settled wait probe refused.",
            }),
          );
        }
      }

      // Fail closed for automation-owned waits whenever project ownership cannot be verified.
      if (wait.ownerAutomationId !== null) {
        if (deps.resolveAutomationProjectId === undefined) {
          if (wait.ownerThreadId === null) {
            return yield* Effect.fail(
              new AutomationDagError({
                code: "UNSAFE_CONDITION",
                message:
                  "Automation project resolver is required for automation-owned thread-settled waits.",
              }),
            );
          }
        } else {
          const rawProjectId = deps.resolveAutomationProjectId(wait.ownerAutomationId);
          const ownerProjectId = Effect.isEffect(rawProjectId)
            ? yield* rawProjectId
            : yield* Effect.tryPromise({
                try: () => rawProjectId,
                catch: (cause) => cause,
              });
          if (ownerProjectId === null) {
            return yield* Effect.fail(
              new AutomationDagError({
                code: "UNSAFE_CONDITION",
                message: "Owning automation project for thread-settled wait could not be resolved.",
              }),
            );
          }
          if (ownerProjectId !== targetShell.projectId) {
            return yield* Effect.fail(
              new AutomationDagError({
                code: "UNSAFE_CONDITION",
                message: "Cross-project automation thread-settled wait probe refused.",
              }),
            );
          }
        }
      }

      return evaluateThreadShellSettlement(targetShell);
    });
}

/**
 * Combines Qooqi's built-in safe watch-gate probes (`watchGateProbes.ts`) with the
 * same-project `thread-settled` probe. Hard-rejects any non-built-in gate type and
 * never executes shell commands or user-authored scripts.
 */
export function makeBuiltInWaitProbes(
  deps: BuiltInWaitProbesDependencies,
): AgentWaitProbeDependencies {
  const safeWatchGateEvaluator: WatchGateEvaluator | undefined = deps.evaluateWatchGate
    ? (definition, gate) => {
        if (!ALLOWED_WATCH_GATE_TYPES.has(gate.type)) {
          return Effect.succeed({
            ok: false as const,
            error: `Unsupported watch-gate probe type "${String((gate as { type?: unknown }).type)}".`,
          });
        }
        return deps.evaluateWatchGate!(definition, gate);
      }
    : undefined;

  return {
    ...(safeWatchGateEvaluator !== undefined ? { evaluateWatchGate: safeWatchGateEvaluator } : {}),
    checkThreadSettled: makeSafeThreadSettledProbe(deps),
  };
}

/**
 * Delivers a settled durable wait wakeup into its owning thread (via idempotent
 * `OrchestrationEngineService.dispatch("thread.turn.start")`) or owning automation
 * (via `AutomationService.runNow`), always wrapped in untrusted-data delimiters and
 * without escalating runtime permissions.
 */
export function deliverAgentWaitWakeup(
  event: AgentWaitWakeupEvent,
  deps: DeliverAgentWaitWakeupDependencies,
): Effect.Effect<AgentWaitWakeupDeliveryOutcome, unknown> {
  return Effect.gen(function* () {
    const framedWakeup = formatAgentWaitWakeupFrame(event);
    const { wait, payload } = event;

    if (wait.ownerThreadId !== null) {
      if (!deps.orchestrationEngine) {
        return yield* Effect.fail(
          new Error("OrchestrationEngineService is unavailable for thread wait wakeup delivery."),
        );
      }
      const ownerOption = yield* deps.snapshotQuery.getThreadShellById(wait.ownerThreadId);
      if (Option.isNone(ownerOption)) {
        return {
          deliveryId: payload.deliveryId,
          waitId: wait.id,
          delivered: false,
          targetKind: "thread",
          skippedReason: "owner-thread-not-found",
        } satisfies AgentWaitWakeupDeliveryOutcome;
      }
      const ownerThread = ownerOption.value;
      if (ownerThread.archivedAt !== null && ownerThread.archivedAt !== undefined) {
        return {
          deliveryId: payload.deliveryId,
          waitId: wait.id,
          delivered: false,
          targetKind: "thread",
          skippedReason: "owner-thread-archived",
        } satisfies AgentWaitWakeupDeliveryOutcome;
      }

      yield* deps.orchestrationEngine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe(`agent-wait-wakeup:${payload.deliveryId}`),
        threadId: wait.ownerThreadId,
        message: {
          messageId: MessageId.makeUnsafe(`agent-wait-msg:${payload.deliveryId}`),
          role: "user",
          text: framedWakeup,
          attachments: [],
        },
        modelSelection: ownerThread.modelSelection,
        dispatchMode: "queue",
        dispatchOrigin: wait.ownerAutomationId !== null ? "automation" : "agent",
        // Never escalate runtimeMode when delivering an external wait wakeup.
        runtimeMode: ownerThread.runtimeMode,
        interactionMode: "default",
        createdAt: payload.triggeredAt,
      });

      return {
        deliveryId: payload.deliveryId,
        waitId: wait.id,
        delivered: true,
        targetKind: "thread",
      } satisfies AgentWaitWakeupDeliveryOutcome;
    }

    if (wait.ownerAutomationId !== null) {
      if (!deps.automationService) {
        return yield* Effect.fail(
          new Error("AutomationService is unavailable for automation wait wakeup delivery."),
        );
      }
      yield* deps.automationService.runNow(
        { automationId: wait.ownerAutomationId },
        { triggerContextBlock: framedWakeup },
      );
      return {
        deliveryId: payload.deliveryId,
        waitId: wait.id,
        delivered: true,
        targetKind: "automation",
      } satisfies AgentWaitWakeupDeliveryOutcome;
    }

    return {
      deliveryId: payload.deliveryId,
      waitId: wait.id,
      delivered: false,
      targetKind: "none",
      skippedReason: "no-wakeup-owner",
    } satisfies AgentWaitWakeupDeliveryOutcome;
  });
}

function toAutomationDagError(
  cause: unknown,
  fallbackCode: AutomationDagError["code"],
): AutomationDagError {
  if (cause instanceof AutomationDagError) {
    return cause;
  }
  return new AutomationDagError({
    code: fallbackCode,
    message: redactText(cause instanceof Error ? cause.message : String(cause)),
    cause,
  });
}

function resolveSettlementDecision(
  run: AutomationRun,
  recorded: RecordedRunTypedOutput | null,
): AutomationOutputDecision {
  if (recorded !== null) {
    return recorded.dagDecision;
  }
  if (run.result?.completionEvaluation?.stopMatched === true) {
    return "stop";
  }
  if (run.result?.decision === "silent") {
    return "silent";
  }
  if (run.result?.decision === "notify") {
    return "notify";
  }
  return run.status === "succeeded" ? "notify" : "silent";
}

function disabledFailure(): Effect.Effect<never, AutomationDagError> {
  return Effect.fail(createAutomationDagDisabledError());
}

/**
 * Constructs a live `AutomationDagLiveRuntimeBridge` connecting `AutomationDagService` to
 * automation run completion (`outputFields`), run settlement (`automation_links` DAG), and
 * durable `agent_waits` safe probing + wakeup delivery.
 *
 * On Stable (`production`) or when `automationDag` is disabled, all mutating/imperative
 * methods refuse authoritatively with `FEATURE_DISABLED` and `start()` performs zero I/O,
 * zero timers, and zero background subscriptions.
 */
export const makeAutomationDagLiveRuntimeBridge = (
  options: MakeAutomationDagLiveRuntimeBridgeOptions = {},
) =>
  Effect.gen(function* () {
    const dagService = yield* AutomationDagService;
    const automationServiceOption = yield* Effect.serviceOption(AutomationService);
    const orchestrationEngineOption = yield* Effect.serviceOption(OrchestrationEngineService);
    const snapshotQueryOption = yield* Effect.serviceOption(ProjectionSnapshotQuery);
    const watchGatesOption = yield* Effect.serviceOption(AutomationWatchGates);

    const automationService =
      options.automationService ?? Option.getOrUndefined(automationServiceOption);
    const orchestrationEngine =
      options.orchestrationEngine ?? Option.getOrUndefined(orchestrationEngineOption);
    const snapshotQuery = options.snapshotQuery ?? Option.getOrUndefined(snapshotQueryOption);
    const evaluateWatchGate =
      options.evaluateWatchGate ?? Option.getOrUndefined(watchGatesOption)?.evaluate;

    // Authoritative Stable ("production") refusal: `options.enabled` is disable-only and
    // can never bypass `isAutomationDagBetaEnabled(...)` or a disabled `dagService`.
    const enabled =
      options.enabled !== false &&
      dagService.enabled &&
      isAutomationDagBetaEnabled(options.desktopFlavor);

    const outputPolicies = new Map<AutomationId, AutomationTypedOutputPolicy>();
    const recordedRunOutputs = new Map<AutomationRunId, RecordedRunTypedOutput>();
    const previousOutputByAutomation = new Map<AutomationId, AutomationOutputRecord>();
    const automationProjectIdCache = new Map<AutomationId, ProjectId>();
    const lineageByRunId = new Map<AutomationRunId, AutomationCascadeLineage>();
    const settledRunIds = new Set<AutomationRunId>();
    const deliveredWakeupIds = new Set<string>();
    let started = false;

    const lookupPolicy = (automationId: AutomationId): AutomationTypedOutputPolicy | null =>
      outputPolicies.get(automationId) ?? options.resolveOutputPolicy?.(automationId) ?? null;

    const resolveAutomationProjectId =
      options.resolveAutomationProjectId ??
      (automationService
        ? (automationId: AutomationId) => {
            const cachedProjectId = automationProjectIdCache.get(automationId);
            if (cachedProjectId !== undefined) {
              return Effect.succeed(cachedProjectId);
            }
            return automationService.list().pipe(
              Effect.map((result) => {
                let matched: ProjectId | null = null;
                for (let i = 0; i < result.definitions.length; i += 1) {
                  const definition = result.definitions[i]!;
                  rememberBounded(
                    automationProjectIdCache,
                    definition.id,
                    definition.projectId,
                    MAX_TRACKED_RUN_ENTRIES,
                  );
                  if (definition.id === automationId) {
                    matched = definition.projectId;
                  }
                }
                return matched;
              }),
              Effect.catch(() => Effect.succeed(null)),
            );
          }
        : undefined);

    const buildRuntimeProbes = (): AgentWaitProbeDependencies => {
      if (snapshotQuery !== undefined) {
        return makeBuiltInWaitProbes({
          snapshotQuery,
          ...(evaluateWatchGate !== undefined ? { evaluateWatchGate } : {}),
          ...(resolveAutomationProjectId !== undefined ? { resolveAutomationProjectId } : {}),
        });
      }
      if (evaluateWatchGate === undefined) {
        return {};
      }
      return {
        evaluateWatchGate: (definition, gate) =>
          ALLOWED_WATCH_GATE_TYPES.has(gate.type)
            ? evaluateWatchGate(definition, gate)
            : Effect.succeed({
                ok: false as const,
                error: `Unsupported watch-gate probe type "${String((gate as { type?: unknown }).type)}".`,
              }),
      };
    };

    const runWakeupDelivery = (event: AgentWaitWakeupEvent): Promise<void> => {
      const deliveryId = event.payload.deliveryId;
      if (deliveredWakeupIds.has(deliveryId)) {
        return Promise.resolve();
      }
      const deliveryEffect: Effect.Effect<AgentWaitWakeupDeliveryOutcome, unknown> =
        options.deliverWakeup !== undefined
          ? options.deliverWakeup(event)
          : snapshotQuery !== undefined
            ? deliverAgentWaitWakeup(event, {
                snapshotQuery,
                orchestrationEngine,
                automationService,
              })
            : Effect.fail(
                new Error(
                  "ProjectionSnapshotQuery is unavailable for durable wait wakeup delivery.",
                ),
              );

      return Effect.runPromise(deliveryEffect).then(() => {
        rememberBoundedSet(deliveredWakeupIds, deliveryId, MAX_TRACKED_WAKEUP_DELIVERIES);
      });
    };

    const installDagRuntimeHooks = (): Effect.Effect<void, AutomationDagError> => {
      if (!enabled) {
        return Effect.void;
      }
      if (!dagService.configureRuntimeHooks) {
        return Effect.void;
      }
      return dagService.configureRuntimeHooks({
        probes: buildRuntimeProbes(),
        onWakeup: runWakeupDelivery,
      });
    };

    const dispatchDownstreamItem = (
      item: DownstreamDispatchPlanItem,
    ): Effect.Effect<DownstreamDispatchExecutionOutcome> => {
      const invoke: Effect.Effect<{ readonly runId: AutomationRunId | null }, unknown> =
        options.dispatchDownstream !== undefined
          ? options.dispatchDownstream(item)
          : automationService !== undefined
            ? automationService
                .runNow({ automationId: item.targetAutomationId }, {
                  triggerContextBlock: item.context.renderedContextBlock,
                } satisfies AutomationRunNowOptions)
                .pipe(Effect.map((result) => ({ runId: result.run.id })))
            : Effect.fail(
                new Error("AutomationService is unavailable for downstream DAG dispatch."),
              );

      return invoke.pipe(
        Effect.map(({ runId }): DownstreamDispatchExecutionOutcome => {
          if (runId !== null) {
            rememberBounded(lineageByRunId, runId, item.nextLineage, MAX_TRACKED_RUN_ENTRIES);
          }
          return {
            item,
            dispatched: true,
            downstreamRunId: runId,
            error: null,
          };
        }),
        Effect.catch((error) =>
          Effect.succeed<DownstreamDispatchExecutionOutcome>({
            item,
            dispatched: false,
            downstreamRunId: null,
            error: redactText(error instanceof Error ? error.message : String(error)),
          }),
        ),
      );
    };

    const registerOutputPolicy: AutomationDagLiveRuntimeBridgeShape["registerOutputPolicy"] = (
      policy,
    ) => {
      if (!enabled) {
        return disabledFailure();
      }
      return Effect.try({
        try: () => {
          rememberBounded(
            outputPolicies,
            policy.automationId,
            {
              automationId: policy.automationId,
              fields: [...policy.fields],
              ...(policy.rules !== undefined ? { rules: [...policy.rules] } : {}),
            },
            MAX_TRACKED_RUN_ENTRIES,
          );
        },
        catch: (cause) => toAutomationDagError(cause, "INVALID_INPUT"),
      });
    };

    const removeOutputPolicy: AutomationDagLiveRuntimeBridgeShape["removeOutputPolicy"] = (
      automationId,
    ) => {
      if (!enabled) {
        return disabledFailure();
      }
      return Effect.sync(() => outputPolicies.delete(automationId));
    };

    const getOutputPolicy: AutomationDagLiveRuntimeBridgeShape["getOutputPolicy"] = (
      automationId,
    ) => {
      if (!enabled) {
        return disabledFailure();
      }
      return Effect.sync(() => lookupPolicy(automationId));
    };

    const recordReportedTypedOutput: AutomationDagLiveRuntimeBridgeShape["recordReportedTypedOutput"] =
      (input) => {
        if (!enabled) {
          return disabledFailure();
        }
        return Effect.gen(function* () {
          const policy = lookupPolicy(input.automationId);
          const previousOutput = previousOutputByAutomation.get(input.automationId) ?? null;

          const config: AutomationRunTypedOutputConfig | undefined =
            policy !== null
              ? {
                  fields: policy.fields,
                  ...(policy.rules !== undefined ? { rules: policy.rules } : {}),
                  previousOutput,
                }
              : undefined;

          const validated = validateAutomationRunTypedOutput({
            rawOutputFields: input.rawOutputFields,
            ...(config !== undefined ? { config } : {}),
            enabled,
            desktopFlavor: options.desktopFlavor,
          });
          if (!validated.ok) {
            return yield* Effect.fail(
              new AutomationDagError({
                code: validated.code === "FEATURE_DISABLED" ? "FEATURE_DISABLED" : "INVALID_INPUT",
                message: validated.message,
                details: { issues: validated.issues },
              }),
            );
          }

          // When a schema policy is registered, also verify via AutomationDagService so the
          // service's authoritative gate and contract stay in lockstep.
          if (policy !== null) {
            const serviceCheck = yield* dagService.validateTypedOutput({
              fields: policy.fields,
              rawOutput: input.rawOutputFields,
            });
            if (!serviceCheck.ok) {
              return yield* Effect.fail(
                new AutomationDagError({
                  code: "INVALID_INPUT",
                  message: serviceCheck.errors.map((issue) => issue.message).join("; "),
                  details: { issues: serviceCheck.errors },
                }),
              );
            }
          }

          const resolvedDecision = resolveTypedOutputRunDecision({
            callerDecision: input.callerDecision,
            evaluation: validated.evaluation,
          });

          const record: RecordedRunTypedOutput = {
            automationId: input.automationId,
            runId: input.runId,
            output: validated.output,
            redactedFields: validated.redactedFields,
            evaluation: validated.evaluation,
            reportDecision: resolvedDecision.reportDecision,
            dagDecision: resolvedDecision.dagDecision,
            stopMatched: resolvedDecision.stopMatched,
          };

          rememberBounded(recordedRunOutputs, input.runId, record, MAX_TRACKED_RUN_ENTRIES);
          return record;
        });
      };

    const getRecordedRunTypedOutput: AutomationDagLiveRuntimeBridgeShape["getRecordedRunTypedOutput"] =
      (runId) => {
        if (!enabled) {
          return disabledFailure();
        }
        return Effect.sync(() => recordedRunOutputs.get(runId) ?? null);
      };

    const trackRunLineage: AutomationDagLiveRuntimeBridgeShape["trackRunLineage"] = (
      runId,
      lineage,
    ) => {
      if (!enabled) {
        return disabledFailure();
      }
      return Effect.sync(() => {
        rememberBounded(lineageByRunId, runId, lineage, MAX_TRACKED_RUN_ENTRIES);
      });
    };

    const handleRunSettled: AutomationDagLiveRuntimeBridgeShape["handleRunSettled"] = (run) => {
      if (!enabled) {
        return Effect.succeed<RunSettlementBridgeResult>({
          status: "feature-disabled",
          runId: run.id,
          automationId: run.automationId,
          plan: null,
          executedDispatches: [],
        });
      }

      const settledStatus = toSettledRunStatus(run.status);
      if (settledStatus === null) {
        return Effect.succeed<RunSettlementBridgeResult>({
          status: "ignored-non-terminal",
          runId: run.id,
          automationId: run.automationId,
          plan: null,
          executedDispatches: [],
        });
      }

      if (settledRunIds.has(run.id)) {
        return Effect.succeed<RunSettlementBridgeResult>({
          status: "duplicate",
          runId: run.id,
          automationId: run.automationId,
          plan: null,
          executedDispatches: [],
        });
      }
      rememberBoundedSet(settledRunIds, run.id, MAX_TRACKED_RUN_ENTRIES);

      return Effect.gen(function* () {
        const recorded = recordedRunOutputs.get(run.id) ?? null;
        if (settledStatus === "succeeded" && recorded !== null) {
          rememberBounded(
            previousOutputByAutomation,
            run.automationId,
            recorded.output,
            MAX_TRACKED_RUN_ENTRIES,
          );
        }

        const lineage = lineageByRunId.get(run.id) ?? null;
        const decision = resolveSettlementDecision(run, recorded);

        const plan = yield* dagService.planCascade({
          sourceAutomationId: run.automationId,
          sourceRunId: run.id,
          status: settledStatus,
          decision,
          typedOutput: recorded?.output ?? null,
          summary: redactNullableText(run.result?.summary),
          error: redactNullableText(run.error),
          lineage,
          settledAt: run.finishedAt ?? run.updatedAt,
        });

        const executedDispatches: DownstreamDispatchExecutionOutcome[] = [];
        for (const item of plan.dispatches) {
          const outcome = yield* dispatchDownstreamItem(item);
          executedDispatches.push(outcome);
        }

        return {
          status: "processed",
          runId: run.id,
          automationId: run.automationId,
          plan,
          executedDispatches,
        } satisfies RunSettlementBridgeResult;
      });
    };

    const pollAndWakeDueWaits: AutomationDagLiveRuntimeBridgeShape["pollAndWakeDueWaits"] = () => {
      if (!enabled) {
        return disabledFailure();
      }
      return installDagRuntimeHooks().pipe(Effect.andThen(dagService.pollDueWaits()));
    };

    const recoverAndPollWaits: AutomationDagLiveRuntimeBridgeShape["recoverAndPollWaits"] = () => {
      if (!enabled) {
        return disabledFailure();
      }
      return installDagRuntimeHooks().pipe(Effect.andThen(dagService.recoverFromDisk()));
    };

    const start: AutomationDagLiveRuntimeBridgeShape["start"] = () => {
      // Authoritative Stable refusal: strictly zero I/O, zero timers, zero background fibers.
      if (!enabled || started) {
        return Effect.void;
      }

      return Effect.gen(function* () {
        started = true;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            started = false;
          }),
        );
        yield* installDagRuntimeHooks().pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("automation DAG bridge failed to install runtime hooks", {
              cause: Cause.pretty(cause),
            }),
          ),
        );

        yield* Effect.addFinalizer(() =>
          dagService.configureRuntimeHooks
            ? dagService
                .configureRuntimeHooks({ onWakeup: undefined })
                .pipe(Effect.catch(() => Effect.void))
            : Effect.void,
        );

        if (options.recoverWaitsOnStartup) {
          yield* dagService.recoverFromDisk().pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("automation DAG bridge wait recovery failed on startup", {
                cause: Cause.pretty(cause),
              }),
            ),
          );
        }

        // 1. Live automation settlement subscriber -> downstream `automation_links` DAG cascade.
        if (automationService !== undefined) {
          yield* automationService.streamEvents.pipe(
            Stream.runForEach((event) => {
              if (event.type === "definition-deleted") {
                outputPolicies.delete(event.automationId);
                previousOutputByAutomation.delete(event.automationId);
                automationProjectIdCache.delete(event.automationId);
                return Effect.void;
              }
              if (event.type === "definition-upserted") {
                rememberBounded(
                  automationProjectIdCache,
                  event.definition.id,
                  event.definition.projectId,
                  MAX_TRACKED_RUN_ENTRIES,
                );
                return Effect.void;
              }
              if (
                event.type !== "run-upserted" ||
                !isTerminalAutomationRunStatus(event.run.status)
              ) {
                return Effect.void;
              }
              return handleRunSettled(event.run).pipe(
                Effect.asVoid,
                Effect.catchCause((cause) =>
                  Effect.logWarning("automation DAG settlement evaluation failed", {
                    runId: event.run.id,
                    automationId: event.run.automationId,
                    cause: Cause.pretty(cause),
                  }),
                ),
              );
            }),
            Effect.forkScoped,
          );
        }

        // 2. Durable `agent_waits` settlement & wakeup pump (wakes on interval or thread settlement).
        const pollIntervalMs = options.waitPollIntervalMs ?? DEFAULT_WAIT_PUMP_INTERVAL_MS;
        if (pollIntervalMs > 0) {
          const pumpWakeups = yield* Queue.sliding<void>(1);

          if (orchestrationEngine !== undefined) {
            yield* orchestrationEngine.streamDomainEvents.pipe(
              Stream.filter((event) => THREAD_SETTLEMENT_WAKE_EVENTS.has(event.type)),
              Stream.runForEach(() => Queue.offer(pumpWakeups, undefined).pipe(Effect.asVoid)),
              Effect.forkScoped,
            );
          }

          yield* Effect.forkScoped(
            Effect.gen(function* () {
              while (true) {
                yield* dagService.pollDueWaits().pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("automation DAG durable wait pump tick failed", {
                      cause: Cause.pretty(cause),
                    }),
                  ),
                );
                yield* Effect.sleep(Duration.millis(pollIntervalMs)).pipe(
                  Effect.raceFirst(Queue.take(pumpWakeups)),
                  Effect.asVoid,
                );
              }
            }),
          );
        }
      });
    };

    return {
      enabled,
      registerOutputPolicy,
      removeOutputPolicy,
      getOutputPolicy,
      recordReportedTypedOutput,
      getRecordedRunTypedOutput,
      trackRunLineage,
      handleRunSettled,
      pollAndWakeDueWaits,
      recoverAndPollWaits,
      start,
    } satisfies AutomationDagLiveRuntimeBridgeShape;
  });

export const makeAutomationDagLiveRuntimeBridgeLayer = (
  options: MakeAutomationDagLiveRuntimeBridgeOptions = {},
): Layer.Layer<AutomationDagLiveRuntimeBridge, never, AutomationDagService> =>
  Layer.effect(AutomationDagLiveRuntimeBridge, makeAutomationDagLiveRuntimeBridge(options));

export const AutomationDagLiveRuntimeBridgeLive = makeAutomationDagLiveRuntimeBridgeLayer();

export interface WrapAutomationToolsWithDagTypedOutputsInput {
  readonly tools: ReadonlyArray<ToolEntry>;
  readonly automationService: Pick<AutomationServiceShape, "reportResult" | "resolveCallerRun">;
  readonly automationDag?: AutomationDagServiceShape | undefined;
  readonly liveRuntimeBridge?: AutomationDagLiveRuntimeBridgeShape | undefined;
  readonly desktopFlavor?: AutomationDagDesktopFlavor | undefined;
}

const REPORT_AUTOMATION_RESULT_TOOL_NAME = "qooqi_report_automation_result";

/**
 * Enhances `qooqi_report_automation_result` with optional typed `outputFields` validation,
 * secret redaction, and zero-LLM rule evaluation when `automationDag` is enabled.
 *
 * Strictly unchanged on Stable (`production`) or when `automationDag` is disabled:
 * - `inputSchema` does NOT advertise `outputFields`
 * - Legacy calls without `outputFields` invoke the original handler untouched
 * - Attempts to pass `outputFields` on Stable are authoritatively refused with `FEATURE_DISABLED`
 *   and zero I/O.
 */
export function wrapAutomationToolsWithDagTypedOutputs(
  input: WrapAutomationToolsWithDagTypedOutputsInput,
): ReadonlyArray<ToolEntry> {
  const isDagTypedOutputsActive = (): boolean =>
    input.automationDag?.enabled === true && isAutomationDagBetaEnabled(input.desktopFlavor);

  const activeAtBuild = isDagTypedOutputsActive();

  return input.tools.map((entry) => {
    if (entry.definition.name !== REPORT_AUTOMATION_RESULT_TOOL_NAME) {
      return entry;
    }

    const existingProps =
      (entry.definition.inputSchema.properties as Record<string, unknown> | undefined) ?? {};

    const definition = activeAtBuild
      ? {
          ...entry.definition,
          inputSchema: {
            ...entry.definition.inputSchema,
            properties: {
              ...existingProps,
              outputFields: {
                type: "object",
                description:
                  "Optional structured typed output fields (validated against declared outputFields schema, secret-redacted, and evaluated by zero-LLM rules / downstream automation_links).",
              },
            },
          },
        }
      : entry.definition;

    return {
      ...entry,
      definition,
      handler: (args, context) => {
        // Legacy calls without `outputFields` remain 100% strictly untouched on every build.
        if (args.outputFields === undefined) {
          return entry.handler(args, context);
        }

        // Authoritative Stable refusal with zero I/O or mutation when automationDag is disabled.
        if (!isDagTypedOutputsActive()) {
          return Effect.succeed(
            gatewayToolErrorResult(
              new GatewayToolError(
                "FEATURE_DISABLED",
                "Typed automation outputFields are disabled on Stable builds.",
                { feature: "automationDag" },
              ),
            ),
          );
        }

        return Effect.gen(function* () {
          const parsedArgs = yield* Effect.try({
            try: (): {
              readonly decision: "notify" | "silent";
              readonly rawTitle: string | undefined;
              readonly rawSummary: string | undefined;
            } => {
              const decision = readStringArg(args, "decision", { required: true });
              if (decision !== "notify" && decision !== "silent") {
                throw new ToolInputError('Argument "decision" must be "notify" or "silent".');
              }
              const rawTitle =
                args.title !== undefined
                  ? readStringArg(args, "title", { required: true })
                  : undefined;
              const rawSummary =
                args.summary !== undefined
                  ? readStringArg(args, "summary", { required: true })
                  : undefined;
              return { decision, rawTitle, rawSummary };
            },
            catch: (error) =>
              new GatewayToolError(
                "INVALID_INPUT",
                redactText(error instanceof Error ? error.message : String(error)),
              ),
          });
          const { decision, rawTitle, rawSummary } = parsedArgs;

          const callerThreadId = ThreadId.makeUnsafe(context.callerThreadId);
          const callerTurnId = context.callerTurnId
            ? TurnId.makeUnsafe(context.callerTurnId)
            : null;

          const callerRunOption = yield* input.automationService
            .resolveCallerRun({
              callerThreadId,
              callerTurnId,
            })
            .pipe(
              Effect.mapError(
                (error) => new GatewayToolError("OPERATION_FAILED", errorText(error)),
              ),
            );

          let recorded: RecordedRunTypedOutput | null = null;
          let validatedOutput: AutomationOutputRecord;
          let redactedFields: readonly string[];
          let effectiveReportDecision: "notify" | "silent" = decision;
          let ruleDecision: AutomationOutputDecision | undefined;

          if (Option.isSome(callerRunOption) && input.liveRuntimeBridge?.enabled === true) {
            const callerRun = callerRunOption.value;
            recorded = yield* input.liveRuntimeBridge
              .recordReportedTypedOutput({
                automationId: callerRun.automationId,
                runId: callerRun.id,
                rawOutputFields: args.outputFields,
                callerDecision: decision,
              })
              .pipe(
                Effect.mapError(
                  (error) =>
                    new GatewayToolError(error.code, redactText(error.message), error.details),
                ),
              );
            validatedOutput = recorded.output;
            redactedFields = recorded.redactedFields;
            effectiveReportDecision = recorded.reportDecision;
            if (recorded.evaluation !== null) {
              ruleDecision = recorded.dagDecision;
            }
          } else {
            const validated = validateAutomationRunTypedOutput({
              rawOutputFields: args.outputFields,
              enabled: true,
              desktopFlavor: input.desktopFlavor,
            });
            if (!validated.ok) {
              return yield* Effect.fail(
                new GatewayToolError(validated.code, redactText(validated.message), {
                  issues: validated.issues,
                }),
              );
            }
            validatedOutput = validated.output;
            redactedFields = validated.redactedFields;
          }

          const safeTitle = rawTitle !== undefined ? redactText(rawTitle) : undefined;
          const safeSummary = rawSummary !== undefined ? redactText(rawSummary) : undefined;

          const run = yield* input.automationService
            .reportResult({
              callerThreadId,
              callerTurnId,
              decision: effectiveReportDecision,
              ...(safeTitle !== undefined ? { title: safeTitle } : {}),
              ...(safeSummary !== undefined ? { summary: safeSummary } : {}),
            })
            .pipe(
              Effect.mapError(
                (error) => new GatewayToolError("OPERATION_FAILED", redactText(errorText(error))),
              ),
            );

          // If resolveCallerRun returned None (e.g. test stub) yet reportResult succeeded with a run,
          // still record the validated output against the live runtime bridge if enabled.
          if (recorded === null && input.liveRuntimeBridge?.enabled === true) {
            const lateRecorded = yield* input.liveRuntimeBridge
              .recordReportedTypedOutput({
                automationId: run.automationId,
                runId: run.id,
                rawOutputFields: args.outputFields,
                callerDecision: decision,
              })
              .pipe(
                Effect.mapError(
                  (error) =>
                    new GatewayToolError(error.code, redactText(error.message), error.details),
                ),
              );
            validatedOutput = lateRecorded.output;
            redactedFields = lateRecorded.redactedFields;
            if (lateRecorded.evaluation !== null) {
              ruleDecision = lateRecorded.dagDecision;
            }
          }

          return mcpToolResultJson({
            automationId: run.automationId,
            runId: run.id,
            decision: run.result?.decision ?? effectiveReportDecision,
            outputFields: validatedOutput,
            redactedFields,
            ...(ruleDecision !== undefined ? { ruleDecision } : {}),
          });
        }).pipe(Effect.catch((error) => Effect.succeed(gatewayToolErrorResult(error))));
      },
    } satisfies ToolEntry;
  });
}
