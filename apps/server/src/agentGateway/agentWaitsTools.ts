// FILE: agentWaitsTools.ts
// Purpose: Agent Gateway MCP tools (`qooqi_await_event`, `qooqi_list_waits`, `qooqi_cancel_wait`)
//          backed by `AutomationDagService`. Strictly permits only safe built-in conditions
//          (`timer`, `thread-settled`, and Qooqi's built-in watch-gate probes `pr-checks`/
//          `branch-head`/`url`), hard-rejects shell/command/script fields, enforces caller
//          thread/project ownership, and gates behind `BETA_ONLY_FEATURES` ("automationDag").
// Layer: Agent gateway tools

import {
  AUTOMATION_DAG_DEFAULT_POLL_INTERVAL_SECONDS,
  AUTOMATION_DAG_MAX_POLL_INTERVAL_SECONDS,
  AUTOMATION_DAG_MAX_WAIT_TIMEOUT_SECONDS,
  AUTOMATION_DAG_MIN_POLL_INTERVAL_SECONDS,
  AUTOMATION_DAG_TOOL_NAME_AWAIT_EVENT,
  AgentWaitId,
  AgentWaitStatus,
  AgentWaitThreadExpectedStatus,
  AgentWaitWatchGateMode,
  AutomationWatchGate,
  ThreadId,
  type AgentWaitCondition,
  type AgentWaitRecord,
  type AgentWaitStatus as AgentWaitStatusType,
  type AutomationWatchGate as AutomationWatchGateType,
  type OrchestrationThreadShell,
} from "@qooqi/contracts";
import {
  AUTOMATION_DAG_BETA_FEATURE,
  desktopFlavorFromBundleId,
  isBetaFeatureEnabled,
} from "@qooqi/shared/betaFeatures";
import { QOOQI_DESKTOP_BUNDLE_ID_ENV } from "@qooqi/shared/desktopIdentity";
import { Effect, Option, Schema } from "effect";

import type { AutomationDagServiceShape } from "../automationDag/Services/AutomationDagService.ts";
import { AutomationDagError } from "../automationDag/errors.ts";
import {
  redactNullableText,
  redactStringRecord,
  redactText,
} from "../automationDag/secretRedaction.ts";
import { isServerBetaFeatureEnabled } from "../betaFeatureGate.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { mcpToolResultJson } from "./protocol.ts";
import { errorText, readNumberArg, readRecordArg, readStringArg } from "./toolInput.ts";
import {
  GatewayToolError,
  READ_ONLY_TOOL_ANNOTATIONS,
  WRITE_TOOL_ANNOTATIONS,
  gatewayToolErrorResult,
  type ToolContext,
  type ToolEntry,
} from "./toolRuntime.ts";

export const QOOQI_AWAIT_EVENT_TOOL_NAME = AUTOMATION_DAG_TOOL_NAME_AWAIT_EVENT;
export const QOOQI_LIST_WAITS_TOOL_NAME = "qooqi_list_waits" as const;
export const QOOQI_CANCEL_WAIT_TOOL_NAME = "qooqi_cancel_wait" as const;

export const AGENT_WAITS_TOOL_NAMES = [
  QOOQI_AWAIT_EVENT_TOOL_NAME,
  QOOQI_LIST_WAITS_TOOL_NAME,
  QOOQI_CANCEL_WAIT_TOOL_NAME,
] as const;

const DEFAULT_LIST_WAITS_LIMIT = 100;
const MAX_LIST_WAITS_LIMIT = 200;
const MAX_WATCH_GATE_VALUE_ENTRIES = 64;
const MAX_WATCH_GATE_VALUE_LENGTH = 200;

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_CALLER_IDENTITY_KEYS = new Set([
  "ownerThreadId",
  "ownerAutomationId",
  "ownerRunId",
  "projectId",
]);

const FORBIDDEN_SHELL_KEY_SET = new Set([
  "command",
  "commands",
  "cmd",
  "shell",
  "script",
  "scripts",
  "exec",
  "eval",
  "code",
  "bash",
  "sh",
  "zsh",
  "powershell",
  "pwsh",
  "argv",
  "args",
  "binary",
  "program",
  "spawn",
  "process",
  "runcommand",
  "shellcommand",
  "checkcommand",
  "checkscript",
  "pollcommand",
  "pollscript",
]);

const FORBIDDEN_SHELL_KEY_PATTERN =
  /(?:^|[_-])(command|commands|cmd|shell|script|scripts|exec|eval|bash|powershell|pwsh|spawn|binary)(?:$|[_-])/i;

const AWAIT_EVENT_ALLOWED_KEYS = new Set([
  "condition",
  "label",
  "reason",
  "pollIntervalSeconds",
  "deadlineAt",
  "timeoutSeconds",
]);
const LIST_WAITS_ALLOWED_KEYS = new Set(["status", "scope", "limit", "offset"]);
const CANCEL_WAIT_ALLOWED_KEYS = new Set(["waitId", "reason"]);

const TIMER_CONDITION_KEYS = new Set(["type", "wakeAt"]);
const THREAD_SETTLED_CONDITION_KEYS = new Set(["type", "threadId", "expectedStatus"]);
const WATCH_GATE_CONDITION_KEYS = new Set([
  "type",
  "projectId",
  "gate",
  "mode",
  "baseline",
  "expectedFields",
]);
const PR_CHECKS_GATE_KEYS = new Set(["type", "repository", "number"]);
const BRANCH_HEAD_GATE_KEYS = new Set(["type", "branch", "remote", "projectId"]);
const URL_GATE_KEYS = new Set(["type", "url"]);

const WATCH_GATE_INPUT_SCHEMA = {
  oneOf: [
    {
      type: "object",
      properties: {
        type: { const: "pr-checks" },
        repository: { type: "string", description: '"owner/name" on GitHub.' },
        number: { type: "integer", minimum: 1 },
      },
      required: ["type", "repository", "number"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        type: { const: "branch-head" },
        branch: { type: "string", maxLength: 255 },
        remote: {
          type: "string",
          maxLength: 100,
          description: "Configured git remote name (e.g. origin); omitted checks the local branch.",
        },
      },
      required: ["type", "branch"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        type: { const: "url" },
        url: { type: "string", description: "Public https:// URL without embedded credentials." },
      },
      required: ["type", "url"],
      additionalProperties: false,
    },
  ],
} as const;

const WAIT_CONDITION_INPUT_SCHEMA = {
  oneOf: [
    {
      type: "object",
      properties: {
        type: { const: "timer" },
        wakeAt: {
          type: "string",
          format: "date-time",
          description: "UTC ISO-8601 timestamp when the timer wait becomes satisfied.",
        },
      },
      required: ["type", "wakeAt"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        type: { const: "thread-settled" },
        threadId: {
          type: "string",
          description: "Target thread ID in your current project to wait for settlement.",
        },
        expectedStatus: {
          type: "string",
          enum: [...AgentWaitThreadExpectedStatus.literals],
          description:
            'Required settlement status ("any", "completed", or "failed"). Defaults to "any".',
        },
      },
      required: ["type", "threadId"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        type: { const: "watch-gate" },
        gate: WATCH_GATE_INPUT_SCHEMA,
        mode: {
          type: "string",
          enum: [...AgentWaitWatchGateMode.literals],
          description:
            '"changed" wakes when the probe value differs from baseline; "match" wakes when observed fields match expectedFields.',
        },
        baseline: {
          type: ["object", "null"],
          additionalProperties: { type: "string", maxLength: MAX_WATCH_GATE_VALUE_LENGTH },
          description:
            'Optional baseline key-value map for mode="changed". Omitted records the first probe as baseline.',
        },
        expectedFields: {
          type: ["object", "null"],
          additionalProperties: { type: "string", maxLength: MAX_WATCH_GATE_VALUE_LENGTH },
          description: 'Required non-empty key-value subset to match when mode="match".',
        },
      },
      required: ["type", "gate"],
      additionalProperties: false,
    },
  ],
  description:
    "Strictly safe built-in wait condition (timer, thread-settled, or watch-gate with pr-checks/branch-head/url). Arbitrary shell commands and scripts are never accepted.",
} as const;

export interface AgentWaitsToolsDependencies {
  readonly automationDag: AutomationDagServiceShape;
  readonly snapshotQuery: Pick<ProjectionSnapshotQueryShape, "getThreadShellById">;
  readonly requireThreadShell: (
    threadId: string,
  ) => Effect.Effect<OrchestrationThreadShell, unknown>;
  /**
   * Optional thread-read authorizer for `thread-settled` conditions (in addition to
   * strict same-project ownership checks).
   */
  readonly authorizeThreadRead?: (
    context: ToolContext,
    targetThreadId: string,
  ) => Effect.Effect<void, unknown>;
  /**
   * Optional override for beta feature evaluation (primarily for tests).
   * Defaults to checking `BETA_ONLY_FEATURES` for `"automationDag"`.
   */
  readonly isFeatureEnabled?: () => boolean;
}

/**
 * Authoritatively determines whether durable agent wait tools are enabled on this host.
 * Delegates strictly to `BETA_ONLY_FEATURES` (`"automationDag"`) and the service's own enabled flag.
 */
export function isAgentWaitsGatewayEnabled(
  service: Pick<AutomationDagServiceShape, "enabled">,
  override?: () => boolean,
): boolean {
  if (!service.enabled) return false;
  if (override !== undefined) return override();
  const dynamicFlavor = desktopFlavorFromBundleId(process.env[QOOQI_DESKTOP_BUNDLE_ID_ENV]);
  return (
    isServerBetaFeatureEnabled(AUTOMATION_DAG_BETA_FEATURE) &&
    isBetaFeatureEnabled(AUTOMATION_DAG_BETA_FEATURE, dynamicFlavor)
  );
}

function createAutomationDagDisabledError(): GatewayToolError {
  return new GatewayToolError(
    "FEATURE_DISABLED",
    "Durable agent waits are disabled on Stable builds.",
    { feature: AUTOMATION_DAG_BETA_FEATURE },
  );
}

function isForbiddenShellKey(key: string): boolean {
  const lower = key.toLowerCase();
  return FORBIDDEN_SHELL_KEY_SET.has(lower) || FORBIDDEN_SHELL_KEY_PATTERN.test(key);
}

function assertObjectKeysAllowed(
  record: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  options?: {
    readonly rejectCallerIdentityKeys?: boolean;
    readonly pathLabel?: string;
  },
): void {
  const prefix = options?.pathLabel ? `${options.pathLabel}.` : "";
  for (const key of Object.keys(record)) {
    const value = record[key];
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      throw new GatewayToolError("INVALID_INPUT", `Forbidden argument "${prefix}${key}".`);
    }
    if (isForbiddenShellKey(key) && value !== undefined) {
      throw new GatewayToolError(
        "UNSAFE_CONDITION",
        `Argument "${prefix}${key}" is forbidden: durable waits only support safe built-in conditions (timer, thread-settled, watch-gate) and never accept shell commands or scripts.`,
      );
    }
    if (
      options?.rejectCallerIdentityKeys === true &&
      FORBIDDEN_CALLER_IDENTITY_KEYS.has(key) &&
      value !== undefined
    ) {
      throw new GatewayToolError(
        "INVALID_INPUT",
        `Argument "${prefix}${key}" is derived strictly from the authenticated caller session and cannot be supplied.`,
      );
    }
    if (!allowedKeys.has(key) && value !== undefined) {
      throw new GatewayToolError("INVALID_INPUT", `Unknown argument "${prefix}${key}".`);
    }
  }
}

function assertNoNestedShellKeys(value: unknown, depth = 0): void {
  if (depth > 8 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) assertNoNestedShellKeys(item, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      throw new GatewayToolError("INVALID_INPUT", `Forbidden property "${key}".`);
    }
    if (isForbiddenShellKey(key) && record[key] !== undefined) {
      throw new GatewayToolError(
        "UNSAFE_CONDITION",
        `Property "${key}" is forbidden: durable waits never accept shell commands or scripts.`,
      );
    }
    assertNoNestedShellKeys(record[key], depth + 1);
  }
}

function readRequiredString(args: Record<string, unknown>, name: string): string {
  try {
    return readStringArg(args, name, { required: true })!;
  } catch (error) {
    throw new GatewayToolError("INVALID_INPUT", errorText(error));
  }
}

function readOptionalString(args: Record<string, unknown>, name: string): string | undefined {
  try {
    return readStringArg(args, name);
  } catch (error) {
    throw new GatewayToolError("INVALID_INPUT", errorText(error));
  }
}

function readOptionalBoundedInt(
  args: Record<string, unknown>,
  name: string,
  min: number,
  max: number,
): number | undefined {
  let value: number | undefined;
  try {
    value = readNumberArg(args, name);
  } catch (error) {
    throw new GatewayToolError("INVALID_INPUT", errorText(error));
  }
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new GatewayToolError(
      "INVALID_INPUT",
      `Argument "${name}" must be an integer between ${min} and ${max}.`,
    );
  }
  return value;
}

function readNormalizedIsoTimestamp(
  args: Record<string, unknown>,
  name: string,
  required: boolean,
): string | undefined {
  const raw = required ? readRequiredString(args, name) : readOptionalString(args, name);
  if (raw === undefined) return undefined;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) {
    throw new GatewayToolError(
      "INVALID_INPUT",
      `Argument "${name}" must be a valid ISO-8601 timestamp.`,
    );
  }
  return new Date(parsed).toISOString();
}

function readOptionalStringMap(
  record: Record<string, unknown>,
  name: string,
): Record<string, string> | null | undefined {
  if (!(name in record) || record[name] === undefined) return undefined;
  if (record[name] === null) return null;
  let mapRecord: Record<string, unknown> | undefined;
  try {
    mapRecord = readRecordArg(record, name);
  } catch (error) {
    throw new GatewayToolError("INVALID_INPUT", errorText(error));
  }
  if (!mapRecord) {
    throw new GatewayToolError(
      "INVALID_INPUT",
      `Argument "condition.${name}" must be an object or null.`,
    );
  }
  const entries = Object.entries(mapRecord);
  if (entries.length > MAX_WATCH_GATE_VALUE_ENTRIES) {
    throw new GatewayToolError(
      "INVALID_INPUT",
      `Argument "condition.${name}" may contain at most ${MAX_WATCH_GATE_VALUE_ENTRIES} entries.`,
    );
  }
  const clean: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      throw new GatewayToolError("INVALID_INPUT", `Forbidden key "${key}" in condition.${name}.`);
    }
    if (isForbiddenShellKey(key)) {
      throw new GatewayToolError(
        "UNSAFE_CONDITION",
        `Forbidden shell/command key "${key}" in condition.${name}.`,
      );
    }
    if (typeof value !== "string" || value.length > MAX_WATCH_GATE_VALUE_LENGTH) {
      throw new GatewayToolError(
        "INVALID_INPUT",
        `Values in "condition.${name}" must be strings of at most ${MAX_WATCH_GATE_VALUE_LENGTH} characters.`,
      );
    }
    clean[key] = value;
  }
  return clean;
}

const decodeAutomationWatchGate = Schema.decodeUnknownSync(AutomationWatchGate);

function parseSafeWatchGate(
  rawGate: unknown,
  callerProjectId: OrchestrationThreadShell["projectId"],
): AutomationWatchGateType {
  if (typeof rawGate !== "object" || rawGate === null || Array.isArray(rawGate)) {
    throw new GatewayToolError("INVALID_INPUT", 'Argument "condition.gate" must be an object.');
  }
  const gateRecord = rawGate as Record<string, unknown>;
  assertNoNestedShellKeys(gateRecord);

  const gateType = readRequiredString(gateRecord, "type");
  switch (gateType) {
    case "pr-checks": {
      assertObjectKeysAllowed(gateRecord, PR_CHECKS_GATE_KEYS, { pathLabel: "condition.gate" });
      break;
    }
    case "branch-head": {
      assertObjectKeysAllowed(gateRecord, BRANCH_HEAD_GATE_KEYS, { pathLabel: "condition.gate" });
      const suppliedProjectId = readOptionalString(gateRecord, "projectId");
      if (suppliedProjectId !== undefined && suppliedProjectId !== callerProjectId) {
        throw new GatewayToolError(
          "PERMISSION_DENIED",
          "Watch-gate branch-head waits must belong to the caller's project.",
        );
      }
      break;
    }
    case "url": {
      assertObjectKeysAllowed(gateRecord, URL_GATE_KEYS, { pathLabel: "condition.gate" });
      const rawUrl = readRequiredString(gateRecord, "url");
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        throw new GatewayToolError("UNSAFE_CONDITION", "Watch-gate URL is not a valid URL.");
      }
      if (parsedUrl.protocol !== "https:") {
        throw new GatewayToolError("UNSAFE_CONDITION", "Watch-gate URL must use https.");
      }
      if (parsedUrl.username !== "" || parsedUrl.password !== "") {
        throw new GatewayToolError(
          "UNSAFE_CONDITION",
          "Watch-gate URL must not contain embedded credentials.",
        );
      }
      break;
    }
    default:
      throw new GatewayToolError(
        "UNSAFE_CONDITION",
        `Watch-gate type "${gateType}" is not allowed; only built-in probes (pr-checks, branch-head, url) are permitted.`,
      );
  }

  try {
    const decoded = decodeAutomationWatchGate(
      gateType === "branch-head" ? { ...gateRecord, projectId: callerProjectId } : gateRecord,
    );
    return decoded;
  } catch (error) {
    throw new GatewayToolError("INVALID_INPUT", `Invalid watch gate: ${errorText(error)}`);
  }
}

function sanitizeWaitRecord(record: AgentWaitRecord): AgentWaitRecord {
  return {
    ...record,
    label: redactNullableText(record.label),
    reason: redactNullableText(record.reason),
    baselineValue: record.baselineValue ? redactStringRecord(record.baselineValue) : null,
    lastProbeResult: record.lastProbeResult
      ? {
          ...record.lastProbeResult,
          summary: redactNullableText(record.lastProbeResult.summary),
          observedValue: record.lastProbeResult.observedValue
            ? redactStringRecord(record.lastProbeResult.observedValue)
            : null,
          error: redactNullableText(record.lastProbeResult.error),
        }
      : null,
    wakeupPayload: record.wakeupPayload
      ? {
          ...record.wakeupPayload,
          summary: redactText(record.wakeupPayload.summary),
          observedValue: record.wakeupPayload.observedValue
            ? redactStringRecord(record.wakeupPayload.observedValue)
            : null,
        }
      : null,
  };
}

function toGatewayToolError(error: unknown): GatewayToolError {
  if (error instanceof GatewayToolError) {
    return new GatewayToolError(error.code, redactText(error.message), error.details);
  }
  if (error instanceof AutomationDagError) {
    return new GatewayToolError(error.code, redactText(error.message), error.details);
  }
  return new GatewayToolError("OPERATION_FAILED", redactText(errorText(error)));
}

export function makeAgentGatewayWaitsTools(
  dependencies: AgentWaitsToolsDependencies,
): ReadonlyArray<ToolEntry> {
  const {
    automationDag,
    snapshotQuery,
    requireThreadShell,
    authorizeThreadRead,
    isFeatureEnabled,
  } = dependencies;

  const unavailable = (): GatewayToolError | null =>
    isAgentWaitsGatewayEnabled(automationDag, isFeatureEnabled)
      ? null
      : createAutomationDagDisabledError();

  const requireEnabled = () => {
    const disabled = unavailable();
    return disabled ? Effect.fail(disabled) : Effect.void;
  };

  const resolveCaller = (context: ToolContext) =>
    requireThreadShell(context.callerThreadId).pipe(
      Effect.mapError((error) => new GatewayToolError("CALLER_UNAVAILABLE", errorText(error))),
    );

  const wrapHandler = (
    run: (args: Record<string, unknown>, context: ToolContext) => Effect.Effect<unknown, unknown>,
  ): ToolEntry["handler"] => {
    return (args, context) =>
      Effect.gen(function* () {
        yield* requireEnabled();
        const payload = yield* run(args, context);
        return mcpToolResultJson(payload);
      }).pipe(
        Effect.catch((error) => Effect.succeed(gatewayToolErrorResult(toGatewayToolError(error)))),
      );
  };

  const awaitEvent: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    unavailable,
    definition: {
      name: QOOQI_AWAIT_EVENT_TOOL_NAME,
      description:
        "Register a durable, non-blocking wait owned by your current thread and release the active session until the condition is satisfied or times out. Only safe built-in conditions are permitted: timer, thread-settled (within your project), and watch-gate (pr-checks, branch-head, url). Arbitrary shell commands and scripts are rejected.",
      inputSchema: {
        type: "object",
        properties: {
          condition: WAIT_CONDITION_INPUT_SCHEMA,
          label: {
            type: "string",
            maxLength: 200,
            description: "Short human-readable label describing what this wait is watching.",
          },
          reason: {
            type: "string",
            maxLength: 500,
            description: "Optional context explaining what to do once the wait wakes.",
          },
          pollIntervalSeconds: {
            type: "integer",
            minimum: AUTOMATION_DAG_MIN_POLL_INTERVAL_SECONDS,
            maximum: AUTOMATION_DAG_MAX_POLL_INTERVAL_SECONDS,
            description: `Polling cadence in seconds (${AUTOMATION_DAG_MIN_POLL_INTERVAL_SECONDS}-${AUTOMATION_DAG_MAX_POLL_INTERVAL_SECONDS}, default ${AUTOMATION_DAG_DEFAULT_POLL_INTERVAL_SECONDS}).`,
          },
          deadlineAt: {
            type: "string",
            format: "date-time",
            description:
              "Optional absolute UTC ISO-8601 timeout deadline. Mutually exclusive with timeoutSeconds.",
          },
          timeoutSeconds: {
            type: "integer",
            minimum: 1,
            maximum: AUTOMATION_DAG_MAX_WAIT_TIMEOUT_SECONDS,
            description: `Optional relative timeout in seconds (1-${AUTOMATION_DAG_MAX_WAIT_TIMEOUT_SECONDS}). Mutually exclusive with deadlineAt.`,
          },
        },
        required: ["condition"],
        additionalProperties: false,
      },
      annotations: {
        title: "Await a durable event",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    handler: wrapHandler((args, context) =>
      Effect.gen(function* () {
        // Validate top-level arguments and check for forbidden shell/script keys before any I/O.
        const preflight = yield* Effect.try({
          try: () => {
            assertObjectKeysAllowed(args, AWAIT_EVENT_ALLOWED_KEYS, {
              rejectCallerIdentityKeys: true,
            });
            assertNoNestedShellKeys(args);
            const rawCondition = readRecordArg(args, "condition");
            if (!rawCondition) {
              throw new GatewayToolError("INVALID_INPUT", 'Missing required argument "condition".');
            }
            const conditionType = readRequiredString(rawCondition, "type");
            if (
              conditionType !== "timer" &&
              conditionType !== "thread-settled" &&
              conditionType !== "watch-gate"
            ) {
              throw new GatewayToolError(
                "UNSAFE_CONDITION",
                `Wait condition type "${conditionType}" is not allowed; only safe built-in conditions (timer, thread-settled, watch-gate) are permitted.`,
              );
            }
            const label = readOptionalString(args, "label");
            if (label !== undefined && label.length > 200) {
              throw new GatewayToolError(
                "INVALID_INPUT",
                'Argument "label" must be at most 200 characters.',
              );
            }
            const reason = readOptionalString(args, "reason");
            if (reason !== undefined && reason.length > 500) {
              throw new GatewayToolError(
                "INVALID_INPUT",
                'Argument "reason" must be at most 500 characters.',
              );
            }
            const pollIntervalSeconds = readOptionalBoundedInt(
              args,
              "pollIntervalSeconds",
              AUTOMATION_DAG_MIN_POLL_INTERVAL_SECONDS,
              AUTOMATION_DAG_MAX_POLL_INTERVAL_SECONDS,
            );
            const deadlineAt = readNormalizedIsoTimestamp(args, "deadlineAt", false);
            const timeoutSeconds = readOptionalBoundedInt(
              args,
              "timeoutSeconds",
              1,
              AUTOMATION_DAG_MAX_WAIT_TIMEOUT_SECONDS,
            );
            if (deadlineAt !== undefined && timeoutSeconds !== undefined) {
              throw new GatewayToolError(
                "INVALID_INPUT",
                'Arguments "deadlineAt" and "timeoutSeconds" are mutually exclusive.',
              );
            }
            return {
              rawCondition,
              conditionType,
              label,
              reason,
              pollIntervalSeconds,
              deadlineAt,
              timeoutSeconds,
            };
          },
          catch: toGatewayToolError,
        });

        yield* context.assertCallerTurnActive();
        const caller = yield* resolveCaller(context);

        let condition: AgentWaitCondition;
        if (preflight.conditionType === "timer") {
          condition = yield* Effect.try({
            try: () => {
              assertObjectKeysAllowed(preflight.rawCondition, TIMER_CONDITION_KEYS, {
                pathLabel: "condition",
              });
              const wakeAt = readNormalizedIsoTimestamp(preflight.rawCondition, "wakeAt", true)!;
              return { type: "timer" as const, wakeAt };
            },
            catch: toGatewayToolError,
          });
        } else if (preflight.conditionType === "thread-settled") {
          const parsedThreadCondition = yield* Effect.try({
            try: () => {
              assertObjectKeysAllowed(preflight.rawCondition, THREAD_SETTLED_CONDITION_KEYS, {
                pathLabel: "condition",
              });
              const targetThreadId = readRequiredString(preflight.rawCondition, "threadId");
              const expectedStatusRaw =
                readOptionalString(preflight.rawCondition, "expectedStatus") ?? "any";
              if (
                expectedStatusRaw !== "any" &&
                expectedStatusRaw !== "completed" &&
                expectedStatusRaw !== "failed"
              ) {
                throw new GatewayToolError(
                  "INVALID_INPUT",
                  'Argument "condition.expectedStatus" must be "any", "completed", or "failed".',
                );
              }
              const expectedStatus: "any" | "completed" | "failed" = expectedStatusRaw;
              return { targetThreadId, expectedStatus };
            },
            catch: toGatewayToolError,
          });

          const targetThread = yield* requireThreadShell(parsedThreadCondition.targetThreadId).pipe(
            Effect.mapError((error) => new GatewayToolError("NOT_FOUND", errorText(error))),
          );
          if (targetThread.projectId !== caller.projectId) {
            return yield* Effect.fail(
              new GatewayToolError(
                "PERMISSION_DENIED",
                "Cannot await a thread belonging to a different project.",
              ),
            );
          }
          if (authorizeThreadRead) {
            yield* authorizeThreadRead(context, targetThread.id).pipe(
              Effect.mapError(
                (error) => new GatewayToolError("PERMISSION_DENIED", errorText(error)),
              ),
            );
          }
          condition = {
            type: "thread-settled",
            threadId: ThreadId.makeUnsafe(targetThread.id),
            expectedStatus: parsedThreadCondition.expectedStatus,
          };
        } else {
          condition = yield* Effect.try({
            try: () => {
              assertObjectKeysAllowed(preflight.rawCondition, WATCH_GATE_CONDITION_KEYS, {
                pathLabel: "condition",
              });
              const suppliedProjectId = readOptionalString(preflight.rawCondition, "projectId");
              if (suppliedProjectId !== undefined && suppliedProjectId !== caller.projectId) {
                throw new GatewayToolError(
                  "PERMISSION_DENIED",
                  "Watch-gate waits are scoped strictly to the caller's project.",
                );
              }
              const gate = parseSafeWatchGate(preflight.rawCondition.gate, caller.projectId);
              const modeRaw = readOptionalString(preflight.rawCondition, "mode") ?? "changed";
              if (modeRaw !== "changed" && modeRaw !== "match") {
                throw new GatewayToolError(
                  "INVALID_INPUT",
                  'Argument "condition.mode" must be "changed" or "match".',
                );
              }
              const mode: "changed" | "match" = modeRaw;
              const baseline = readOptionalStringMap(preflight.rawCondition, "baseline") ?? null;
              const expectedFields =
                readOptionalStringMap(preflight.rawCondition, "expectedFields") ?? null;
              if (
                mode === "match" &&
                (expectedFields === null || Object.keys(expectedFields).length === 0)
              ) {
                throw new GatewayToolError(
                  "INVALID_INPUT",
                  'Watch-gate wait with mode "match" requires non-empty expectedFields.',
                );
              }
              return {
                type: "watch-gate" as const,
                projectId: caller.projectId,
                gate,
                mode,
                baseline,
                expectedFields,
              };
            },
            catch: toGatewayToolError,
          });
        }

        const created = yield* automationDag.createWait({
          ownerThreadId: caller.id,
          ...(preflight.label !== undefined ? { label: preflight.label } : {}),
          ...(preflight.reason !== undefined ? { reason: preflight.reason } : {}),
          condition,
          ...(preflight.pollIntervalSeconds !== undefined
            ? { pollIntervalSeconds: preflight.pollIntervalSeconds }
            : {}),
          ...(preflight.deadlineAt !== undefined ? { deadlineAt: preflight.deadlineAt } : {}),
          ...(preflight.timeoutSeconds !== undefined
            ? { timeoutSeconds: preflight.timeoutSeconds }
            : {}),
        });

        return {
          wait: sanitizeWaitRecord(created.wait),
          releaseSession: created.releaseSession,
        };
      }),
    ),
  };

  const listWaits: ToolEntry = {
    requiredCapability: "thread:read",
    unavailable,
    definition: {
      name: QOOQI_LIST_WAITS_TOOL_NAME,
      description:
        'List durable agent waits scoped to your current thread (default scope="thread") or your current project (scope="project"). Waits belonging to other projects are never visible.',
      inputSchema: {
        type: "object",
        properties: {
          status: {
            type: "string",
            enum: [...AgentWaitStatus.literals],
            description: "Optional wait status filter.",
          },
          scope: {
            type: "string",
            enum: ["thread", "project"],
            description:
              'Visibility scope: "thread" (default, only your own thread\'s waits) or "project" (waits owned by threads in your current project).',
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: MAX_LIST_WAITS_LIMIT,
            description: `Maximum waits to return (1-${MAX_LIST_WAITS_LIMIT}, default ${DEFAULT_LIST_WAITS_LIMIT}).`,
          },
          offset: {
            type: "integer",
            minimum: 0,
            description: "Zero-based pagination offset.",
          },
        },
        additionalProperties: false,
      },
      annotations: { title: "List durable agent waits", ...READ_ONLY_TOOL_ANNOTATIONS },
    },
    handler: wrapHandler((args, context) =>
      Effect.gen(function* () {
        const parsed = yield* Effect.try({
          try: () => {
            assertObjectKeysAllowed(args, LIST_WAITS_ALLOWED_KEYS, {
              rejectCallerIdentityKeys: true,
            });
            const statusRaw = readOptionalString(args, "status");
            if (
              statusRaw !== undefined &&
              statusRaw !== "waiting" &&
              statusRaw !== "satisfied" &&
              statusRaw !== "timed-out" &&
              statusRaw !== "cancelled"
            ) {
              throw new GatewayToolError(
                "INVALID_INPUT",
                'Argument "status" must be "waiting", "satisfied", "timed-out", or "cancelled".',
              );
            }
            const scopeRaw = readOptionalString(args, "scope") ?? "thread";
            if (scopeRaw !== "thread" && scopeRaw !== "project") {
              throw new GatewayToolError(
                "INVALID_INPUT",
                'Argument "scope" must be "thread" or "project".',
              );
            }
            const limit =
              readOptionalBoundedInt(args, "limit", 1, MAX_LIST_WAITS_LIMIT) ??
              DEFAULT_LIST_WAITS_LIMIT;
            const offset = readOptionalBoundedInt(args, "offset", 0, Number.MAX_SAFE_INTEGER) ?? 0;
            return {
              status: statusRaw as AgentWaitStatusType | undefined,
              scope: scopeRaw as "thread" | "project",
              limit,
              offset,
            };
          },
          catch: toGatewayToolError,
        });

        const caller = yield* resolveCaller(context);

        let visible: AgentWaitRecord[];
        if (parsed.scope === "thread") {
          const raw = yield* automationDag.listWaits({
            ownerThreadId: caller.id,
            ...(parsed.status !== undefined ? { status: parsed.status } : {}),
          });
          visible = raw.filter(
            (wait) =>
              wait.ownerThreadId === caller.id &&
              (wait.condition.type !== "watch-gate" ||
                wait.condition.projectId === caller.projectId),
          );
        } else {
          const raw = yield* automationDag.listWaits(
            parsed.status !== undefined ? { status: parsed.status } : undefined,
          );
          const ownerProjectCache = new Map<string, string | null>([[caller.id, caller.projectId]]);
          visible = [];
          for (const wait of raw) {
            if (wait.ownerThreadId === null) continue;
            if (
              wait.condition.type === "watch-gate" &&
              wait.condition.projectId !== caller.projectId
            ) {
              continue;
            }
            let ownerProjectId = ownerProjectCache.get(wait.ownerThreadId);
            if (ownerProjectId === undefined) {
              const shellOpt = yield* snapshotQuery
                .getThreadShellById(wait.ownerThreadId)
                .pipe(Effect.orElseSucceed(() => Option.none<OrchestrationThreadShell>()));
              ownerProjectId = Option.isSome(shellOpt) ? shellOpt.value.projectId : null;
              ownerProjectCache.set(wait.ownerThreadId, ownerProjectId);
            }
            if (ownerProjectId === caller.projectId) {
              visible.push(wait);
            }
          }
        }

        const totalCount = visible.length;
        const page = visible
          .slice(parsed.offset, parsed.offset + parsed.limit)
          .map(sanitizeWaitRecord);
        const truncated = parsed.offset + page.length < totalCount;

        return {
          scope: parsed.scope,
          callerThreadId: caller.id,
          projectId: caller.projectId,
          waits: page,
          totalCount,
          truncated,
          ...(truncated ? { nextOffset: parsed.offset + page.length } : {}),
        };
      }),
    ),
  };

  const cancelWait: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    unavailable,
    definition: {
      name: QOOQI_CANCEL_WAIT_TOOL_NAME,
      description:
        "Cancel a durable agent wait owned by your current thread. Waits belonging to other threads or projects cannot be cancelled.",
      inputSchema: {
        type: "object",
        properties: {
          waitId: {
            type: "string",
            maxLength: 128,
            description: "Exact wait ID returned by qooqi_await_event or qooqi_list_waits.",
          },
          reason: {
            type: "string",
            maxLength: 500,
            description: "Optional cancellation reason.",
          },
        },
        required: ["waitId"],
        additionalProperties: false,
      },
      annotations: { title: "Cancel a durable agent wait", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: wrapHandler((args, context) =>
      Effect.gen(function* () {
        const parsed = yield* Effect.try({
          try: () => {
            assertObjectKeysAllowed(args, CANCEL_WAIT_ALLOWED_KEYS, {
              rejectCallerIdentityKeys: true,
            });
            const waitId = readRequiredString(args, "waitId");
            if (waitId.length > 128) {
              throw new GatewayToolError(
                "INVALID_INPUT",
                'Argument "waitId" must be at most 128 characters.',
              );
            }
            const reason = readOptionalString(args, "reason");
            if (reason !== undefined && reason.length > 500) {
              throw new GatewayToolError(
                "INVALID_INPUT",
                'Argument "reason" must be at most 500 characters.',
              );
            }
            return { waitId: AgentWaitId.makeUnsafe(waitId), reason };
          },
          catch: toGatewayToolError,
        });

        yield* context.assertCallerTurnActive();
        const caller = yield* resolveCaller(context);

        const existing = yield* automationDag.getWait(parsed.waitId);
        if (existing === null) {
          return yield* Effect.fail(
            new GatewayToolError(
              "WAIT_NOT_FOUND",
              `Durable wait "${parsed.waitId}" was not found.`,
            ),
          );
        }

        // Enforce strict caller thread and project ownership before cancelling.
        if (
          existing.ownerThreadId !== caller.id ||
          (existing.condition.type === "watch-gate" &&
            existing.condition.projectId !== caller.projectId)
        ) {
          return yield* Effect.fail(
            new GatewayToolError(
              "PERMISSION_DENIED",
              "You are not authorized to cancel this durable wait.",
            ),
          );
        }

        const result = yield* automationDag.cancelWait(existing.id, parsed.reason);
        return {
          wait: sanitizeWaitRecord(result.wait),
          cancelled: result.cancelled,
        };
      }),
    ),
  };

  return [awaitEvent, listWaits, cancelWait];
}
