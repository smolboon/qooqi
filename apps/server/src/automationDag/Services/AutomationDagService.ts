// FILE: AutomationDagService.ts
// Purpose: Effect ServiceMap tag and shape for durable agent waits, typed automation outputs,
//          and `automation_links` DAG chaining.
// Layer: Server automation DAG service contract

import type {
  AgentWaitId,
  AgentWaitRecord,
  AutomationId,
  AutomationLinkEdge,
  AutomationLinkEdgeId,
  AutomationOutputFieldSchema,
  AutomationOutputRecord,
  AutomationOutputRule,
} from "@qooqi/contracts";
import { ServiceMap, type Effect } from "effect";

import type {
  AgentWaitProbeDependencies,
  AgentWaitWakeupHandler,
  CancelAgentWaitResult,
  CreateAgentWaitResult,
  ListAgentWaitsFilter,
  PollDueWaitsResult,
} from "../agentWaitsService.ts";
import type {
  AddAutomationLinkInput,
  AutomationDagDispatchPlan,
  PlanDispatchesOptions,
  SettledAutomationRunOutcome,
  UpdateAutomationLinkInput,
} from "../automationLinksDag.ts";
import type { AutomationDagError } from "../errors.ts";
import type {
  AutomationOutputEvaluationResult,
  TypedOutputValidationResult,
  ValidateAndEvaluateOutputResult,
} from "../typedOutputs.ts";

export interface AutomationDagServiceShape {
  readonly enabled: boolean;
  readonly rootDir: string;

  // Typed automation outputs & zero-LLM rule evaluation
  readonly validateTypedOutput: (input: {
    readonly fields: readonly AutomationOutputFieldSchema[];
    readonly rawOutput: unknown;
  }) => Effect.Effect<TypedOutputValidationResult, AutomationDagError>;
  readonly evaluateOutputRules: (input: {
    readonly rules: readonly AutomationOutputRule[];
    readonly currentOutput: AutomationOutputRecord;
    readonly previousOutput?: AutomationOutputRecord | null | undefined;
  }) => Effect.Effect<AutomationOutputEvaluationResult, AutomationDagError>;
  readonly validateAndEvaluateOutput: (input: {
    readonly fields: readonly AutomationOutputFieldSchema[];
    readonly rules: readonly AutomationOutputRule[];
    readonly rawOutput: unknown;
    readonly previousOutput?: AutomationOutputRecord | null | undefined;
  }) => Effect.Effect<ValidateAndEvaluateOutputResult, AutomationDagError>;

  // Lightweight automation_links DAG
  readonly addLink: (
    input: AddAutomationLinkInput,
  ) => Effect.Effect<AutomationLinkEdge, AutomationDagError>;
  readonly updateLink: (
    input: UpdateAutomationLinkInput,
  ) => Effect.Effect<AutomationLinkEdge, AutomationDagError>;
  readonly removeLink: (id: AutomationLinkEdgeId) => Effect.Effect<boolean, AutomationDagError>;
  readonly getLink: (
    id: AutomationLinkEdgeId,
  ) => Effect.Effect<AutomationLinkEdge | null, AutomationDagError>;
  readonly listLinks: (filter?: {
    readonly sourceAutomationId?: AutomationId | undefined;
    readonly targetAutomationId?: AutomationId | undefined;
  }) => Effect.Effect<readonly AutomationLinkEdge[], AutomationDagError>;
  readonly planCascade: (
    outcome: SettledAutomationRunOutcome,
    options?: Pick<PlanDispatchesOptions, "createCascadeId">,
  ) => Effect.Effect<AutomationDagDispatchPlan, AutomationDagError>;

  // Durable agent waits (`qooqi_await_event`)
  readonly createWait: (input: unknown) => Effect.Effect<CreateAgentWaitResult, AutomationDagError>;
  readonly getWait: (id: AgentWaitId) => Effect.Effect<AgentWaitRecord | null, AutomationDagError>;
  readonly listWaits: (
    filter?: ListAgentWaitsFilter,
  ) => Effect.Effect<readonly AgentWaitRecord[], AutomationDagError>;
  readonly cancelWait: (
    id: AgentWaitId,
    reason?: string,
  ) => Effect.Effect<CancelAgentWaitResult, AutomationDagError>;
  readonly pollDueWaits: () => Effect.Effect<PollDueWaitsResult, AutomationDagError>;
  readonly recoverFromDisk: () => Effect.Effect<
    {
      readonly recoveredWaits: readonly AgentWaitRecord[];
      readonly pollResult: PollDueWaitsResult;
    },
    AutomationDagError
  >;
  /**
   * Optional runtime hook installer for live built-in probes and wakeup delivery.
   * Refused with `FEATURE_DISABLED` on Stable builds with zero I/O.
   */
  readonly configureRuntimeHooks?: (hooks: {
    readonly probes?: AgentWaitProbeDependencies | undefined;
    readonly onWakeup?: AgentWaitWakeupHandler | undefined;
  }) => Effect.Effect<void, AutomationDagError>;
}

export class AutomationDagService extends ServiceMap.Service<
  AutomationDagService,
  AutomationDagServiceShape
>()("qooqi/automationDag/Services/AutomationDagService") {}
