// FILE: automationDag.ts
// Purpose: Cross-process Effect schemas for durable agent waits (`qooqi_await_event`),
//          typed automation outputs with zero-LLM rules, and `automation_links` DAG chaining.
// Layer: Shared contracts (schema definitions and constants only; zero runtime orchestration)

import { Schema } from "effect";

import { AutomationWatchGate, AutomationWatchGateValue } from "./automation";
import {
  AutomationId,
  AutomationRunId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas";

/** Beta feature key aligned with `BETA_ONLY_FEATURES` in `@qooqi/shared/betaFeatures`. */
export const AUTOMATION_DAG_BETA_FEATURE_KEY = "automationDag" as const;

/** Tool name exposed to agents for durable non-blocking event waits. */
export const AUTOMATION_DAG_TOOL_NAME_AWAIT_EVENT = "qooqi_await_event" as const;

/** Maximum outgoing edges permitted from a single source automation. */
export const AUTOMATION_DAG_MAX_FAN_OUT = 16;

/** Maximum number of downstream cascade hops permitted from a root run. */
export const AUTOMATION_DAG_MAX_CASCADE_DEPTH = 8;

/** Maximum number of declared typed output fields on an automation. */
export const AUTOMATION_DAG_MAX_OUTPUT_FIELDS = 64;

/** Maximum number of declarative zero-LLM output rules on an automation. */
export const AUTOMATION_DAG_MAX_OUTPUT_RULES = 64;

/** Default maximum length for a typed string output field or string-list item. */
export const AUTOMATION_DAG_DEFAULT_STRING_MAX_LENGTH = 2_000;

/** Hard upper bound for configurable `maxLength` on typed output fields. */
export const AUTOMATION_DAG_MAX_STRING_MAX_LENGTH = 16_384;

/** Hard upper bound for items in a `string-list` typed output field. */
export const AUTOMATION_DAG_MAX_STRING_LIST_ITEMS = 100;

/** Hard upper bound for allowed values in an `enum` typed output field. */
export const AUTOMATION_DAG_MAX_ENUM_VALUES = 64;

/** Minimum allowed poll interval in seconds for durable waits. */
export const AUTOMATION_DAG_MIN_POLL_INTERVAL_SECONDS = 5;

/** Default poll interval in seconds for durable waits. */
export const AUTOMATION_DAG_DEFAULT_POLL_INTERVAL_SECONDS = 30;

/** Maximum allowed poll interval in seconds for durable waits (24 hours). */
export const AUTOMATION_DAG_MAX_POLL_INTERVAL_SECONDS = 24 * 60 * 60;

/** Maximum allowed timeout horizon in seconds for durable waits (7 days). */
export const AUTOMATION_DAG_MAX_WAIT_TIMEOUT_SECONDS = 7 * 24 * 60 * 60;

/** Maximum concurrent active (`waiting`) waits per owner thread or automation. */
export const AUTOMATION_DAG_MAX_ACTIVE_WAITS_PER_OWNER = 32;

const DagIsoDateTime = IsoDateTime.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/),
);

export const AgentWaitId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("AgentWaitId"),
);
export type AgentWaitId = typeof AgentWaitId.Type;

export const AutomationLinkEdgeId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("AutomationLinkEdgeId"),
);
export type AutomationLinkEdgeId = typeof AutomationLinkEdgeId.Type;

export const AutomationCascadeId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("AutomationCascadeId"),
);
export type AutomationCascadeId = typeof AutomationCascadeId.Type;

const FORBIDDEN_FIELD_NAMES = new Set(["__proto__", "constructor", "prototype"]);

export const AutomationOutputFieldName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/),
  Schema.makeFilter((value) => !FORBIDDEN_FIELD_NAMES.has(value), {
    title: "SafeAutomationOutputFieldName",
    description: "Field names must not use reserved prototype property names.",
  }),
);
export type AutomationOutputFieldName = typeof AutomationOutputFieldName.Type;

export const AgentWaitPollIntervalSeconds = PositiveInt.check(
  Schema.isGreaterThanOrEqualTo(AUTOMATION_DAG_MIN_POLL_INTERVAL_SECONDS),
  Schema.isLessThanOrEqualTo(AUTOMATION_DAG_MAX_POLL_INTERVAL_SECONDS),
);
export type AgentWaitPollIntervalSeconds = typeof AgentWaitPollIntervalSeconds.Type;

export const AgentWaitWatchGateMode = Schema.Literals(["changed", "match"]);
export type AgentWaitWatchGateMode = typeof AgentWaitWatchGateMode.Type;

export const AgentWaitThreadExpectedStatus = Schema.Literals(["any", "completed", "failed"]);
export type AgentWaitThreadExpectedStatus = typeof AgentWaitThreadExpectedStatus.Type;

/**
 * Strictly bounded built-in wait conditions supported by `qooqi_await_event`.
 * Never accepts arbitrary shell commands or agent-authored check scripts:
 * - `timer`: wakes once wall-clock time reaches `wakeAt`.
 * - `thread-settled`: wakes when a target thread finishes its active turn.
 * - `watch-gate`: reuses Qooqi's built-in safe watch-gate probes (`pr-checks`,
 *   `branch-head`, `url`) in either `"changed"` or `"match"` mode.
 */
export const AgentWaitCondition = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("timer"),
    wakeAt: DagIsoDateTime,
  }),
  Schema.Struct({
    type: Schema.Literal("thread-settled"),
    threadId: ThreadId,
    expectedStatus: Schema.optional(AgentWaitThreadExpectedStatus).pipe(
      Schema.withDecodingDefault(() => "any" as const),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("watch-gate"),
    projectId: ProjectId,
    gate: AutomationWatchGate,
    mode: Schema.optional(AgentWaitWatchGateMode).pipe(
      Schema.withDecodingDefault(() => "changed" as const),
    ),
    /** Optional initial baseline for `mode: "changed"`; omitted records the first probe as baseline. */
    baseline: Schema.optional(Schema.NullOr(AutomationWatchGateValue)).pipe(
      Schema.withDecodingDefault(() => null),
    ),
    /** Required key-value subset to match when `mode: "match"`. */
    expectedFields: Schema.optional(Schema.NullOr(AutomationWatchGateValue)).pipe(
      Schema.withDecodingDefault(() => null),
    ),
  }),
]);
export type AgentWaitCondition = typeof AgentWaitCondition.Type;

export const AgentWaitStatus = Schema.Literals(["waiting", "satisfied", "timed-out", "cancelled"]);
export type AgentWaitStatus = typeof AgentWaitStatus.Type;

export const AgentWaitProbeResult = Schema.Struct({
  checkedAt: DagIsoDateTime,
  ok: Schema.Boolean,
  satisfied: Schema.Boolean,
  summary: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1_000))),
  observedValue: Schema.NullOr(AutomationWatchGateValue),
  error: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
});
export type AgentWaitProbeResult = typeof AgentWaitProbeResult.Type;

export const AgentWaitWakeupReason = Schema.Literals(["satisfied", "timed-out", "cancelled"]);
export type AgentWaitWakeupReason = typeof AgentWaitWakeupReason.Type;

export const AgentWaitWakeupPayload = Schema.Struct({
  /** Stable idempotency key (`wait:<id>:<reason>`) preventing duplicate wakeup delivery across restarts. */
  deliveryId: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  reason: AgentWaitWakeupReason,
  triggeredAt: DagIsoDateTime,
  summary: Schema.String.check(Schema.isMaxLength(2_000)),
  observedValue: Schema.NullOr(AutomationWatchGateValue),
  untrustedDataNotice: Schema.String.check(Schema.isMaxLength(300)),
  deliveredAt: Schema.NullOr(DagIsoDateTime),
  deliveryAttempts: NonNegativeInt,
});
export type AgentWaitWakeupPayload = typeof AgentWaitWakeupPayload.Type;

export const AgentWaitRecord = Schema.Struct({
  id: AgentWaitId,
  ownerThreadId: Schema.NullOr(ThreadId),
  ownerAutomationId: Schema.NullOr(AutomationId),
  ownerRunId: Schema.optional(Schema.NullOr(AutomationRunId)).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  label: Schema.optional(Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(200)))).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  reason: Schema.optional(Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(500)))).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  condition: AgentWaitCondition,
  status: AgentWaitStatus,
  pollIntervalSeconds: AgentWaitPollIntervalSeconds,
  deadlineAt: DagIsoDateTime,
  createdAt: DagIsoDateTime,
  updatedAt: DagIsoDateTime,
  nextPollAt: Schema.NullOr(DagIsoDateTime),
  settledAt: Schema.NullOr(DagIsoDateTime),
  probeCount: NonNegativeInt,
  consecutiveErrors: NonNegativeInt,
  baselineValue: Schema.NullOr(AutomationWatchGateValue),
  lastProbeResult: Schema.NullOr(AgentWaitProbeResult),
  wakeupPayload: Schema.NullOr(AgentWaitWakeupPayload),
});
export type AgentWaitRecord = typeof AgentWaitRecord.Type;

export const CreateAgentWaitInput = Schema.Struct({
  ownerThreadId: Schema.optional(Schema.NullOr(ThreadId)).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  ownerAutomationId: Schema.optional(Schema.NullOr(AutomationId)).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  ownerRunId: Schema.optional(Schema.NullOr(AutomationRunId)).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  label: Schema.optional(Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(200)))).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  reason: Schema.optional(Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(500)))).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  condition: AgentWaitCondition,
  pollIntervalSeconds: Schema.optional(AgentWaitPollIntervalSeconds).pipe(
    Schema.withDecodingDefault(() => AUTOMATION_DAG_DEFAULT_POLL_INTERVAL_SECONDS),
  ),
  /** Absolute ISO deadline, or omit when specifying `timeoutSeconds`. */
  deadlineAt: Schema.optional(DagIsoDateTime),
  /** Relative deadline in seconds from creation time; capped at 7 days. */
  timeoutSeconds: Schema.optional(
    PositiveInt.check(Schema.isLessThanOrEqualTo(AUTOMATION_DAG_MAX_WAIT_TIMEOUT_SECONDS)),
  ),
});
export type CreateAgentWaitInput = typeof CreateAgentWaitInput.Type;

export const AutomationOutputFieldType = Schema.Literals([
  "string",
  "number",
  "boolean",
  "enum",
  "string-list",
]);
export type AutomationOutputFieldType = typeof AutomationOutputFieldType.Type;

export const AutomationOutputFieldSchema = Schema.Struct({
  name: AutomationOutputFieldName,
  type: AutomationOutputFieldType,
  required: Schema.optional(Schema.Boolean).pipe(Schema.withDecodingDefault(() => false)),
  enumValues: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(128))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(AUTOMATION_DAG_MAX_ENUM_VALUES),
    ),
  ),
  maxLength: Schema.optional(
    PositiveInt.check(Schema.isLessThanOrEqualTo(AUTOMATION_DAG_MAX_STRING_MAX_LENGTH)),
  ),
  maxItems: Schema.optional(
    PositiveInt.check(Schema.isLessThanOrEqualTo(AUTOMATION_DAG_MAX_STRING_LIST_ITEMS)),
  ),
  description: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(300))),
});
export type AutomationOutputFieldSchema = typeof AutomationOutputFieldSchema.Type;

export const AutomationOutputScalar = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]);
export type AutomationOutputScalar = typeof AutomationOutputScalar.Type;

export const AutomationOutputValue = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.Array(Schema.String),
]);
export type AutomationOutputValue = typeof AutomationOutputValue.Type;

export const AutomationOutputRecord = Schema.Record(
  AutomationOutputFieldName,
  AutomationOutputValue,
).check(Schema.isMaxProperties(AUTOMATION_DAG_MAX_OUTPUT_FIELDS));
export type AutomationOutputRecord = typeof AutomationOutputRecord.Type;

export const AutomationOutputRuleOp = Schema.Literals([
  "equals",
  "notEquals",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "changed",
  "truthy",
]);
export type AutomationOutputRuleOp = typeof AutomationOutputRuleOp.Type;

export const AutomationOutputRuleAction = Schema.Literals(["stop", "notify", "silent"]);
export type AutomationOutputRuleAction = typeof AutomationOutputRuleAction.Type;

export const AutomationOutputDecision = Schema.Literals(["stop", "notify", "silent", "continue"]);
export type AutomationOutputDecision = typeof AutomationOutputDecision.Type;

export const AutomationOutputRuleValue = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.Array(AutomationOutputScalar).check(Schema.isMaxLength(AUTOMATION_DAG_MAX_ENUM_VALUES)),
]);
export type AutomationOutputRuleValue = typeof AutomationOutputRuleValue.Type;

export const AutomationOutputRule = Schema.Struct({
  id: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  field: AutomationOutputFieldName,
  op: AutomationOutputRuleOp,
  value: Schema.optional(AutomationOutputRuleValue),
  action: AutomationOutputRuleAction,
  reason: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(300))),
});
export type AutomationOutputRule = typeof AutomationOutputRule.Type;

export const AutomationLinkTriggerOn = Schema.Literals(["notify-only", "always", "on-error"]);
export type AutomationLinkTriggerOn = typeof AutomationLinkTriggerOn.Type;

/**
 * Maps upstream typed output field names (keys) to downstream trigger context field names (values).
 * When omitted on an edge, all validated upstream output fields are forwarded under their original names.
 */
export const AutomationLinkOutputMapping = Schema.Record(
  AutomationOutputFieldName,
  AutomationOutputFieldName,
).check(Schema.isMaxProperties(AUTOMATION_DAG_MAX_OUTPUT_FIELDS));
export type AutomationLinkOutputMapping = typeof AutomationLinkOutputMapping.Type;

export const AutomationLinkEdge = Schema.Struct({
  id: AutomationLinkEdgeId,
  sourceAutomationId: AutomationId,
  targetAutomationId: AutomationId,
  triggerOn: AutomationLinkTriggerOn,
  outputMapping: Schema.optional(AutomationLinkOutputMapping),
  enabled: Schema.optional(Schema.Boolean).pipe(Schema.withDecodingDefault(() => true)),
  createdAt: Schema.optional(DagIsoDateTime),
  updatedAt: Schema.optional(DagIsoDateTime),
});
export type AutomationLinkEdge = typeof AutomationLinkEdge.Type;

export const AutomationCascadeLineage = Schema.Struct({
  cascadeId: AutomationCascadeId,
  rootAutomationId: AutomationId,
  rootRunId: AutomationRunId,
  /** 0 for the root run; increments by 1 per hop and never exceeds `AUTOMATION_DAG_MAX_CASCADE_DEPTH` (8). */
  depth: NonNegativeInt.check(Schema.isLessThanOrEqualTo(AUTOMATION_DAG_MAX_CASCADE_DEPTH)),
  /** Ordered automation IDs already visited in this cascade. */
  visitedAutomationIds: Schema.Array(AutomationId).check(
    Schema.isMaxLength(AUTOMATION_DAG_MAX_CASCADE_DEPTH + 1),
  ),
});
export type AutomationCascadeLineage = typeof AutomationCascadeLineage.Type;
