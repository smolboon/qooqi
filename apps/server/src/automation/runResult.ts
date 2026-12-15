// FILE: runResult.ts
// Purpose: Builds and normalizes automation run-history result payloads, plus beta-gated
//          typed `outputFields` validation and zero-LLM rule merging for automation DAG runs.
// Layer: Server automation helper
// Exports: summary/reason normalizers, AI completion-evaluation result builders, and
//          beta-gated typed output validation helpers (strictly inert on Stable).
// Depends on: automation run-result contracts shared with the web app, and pure automationDag helpers.

import {
  AUTOMATION_DAG_DEFAULT_STRING_MAX_LENGTH,
  AUTOMATION_DAG_MAX_OUTPUT_FIELDS,
  AUTOMATION_DAG_MAX_STRING_LIST_ITEMS,
  type AutomationOutputDecision,
  type AutomationOutputFieldSchema,
  type AutomationOutputRecord,
  type AutomationOutputRule,
  type AutomationRunResult,
} from "@qooqi/contracts";

import {
  isAutomationDagBetaEnabled,
  type AutomationDagDesktopFlavor,
} from "../automationDag/betaGate.ts";
import { redactText } from "../automationDag/secretRedaction.ts";
import {
  evaluateAutomationOutputRules,
  validateTypedAutomationOutput,
  type AutomationOutputEvaluationResult,
  type TypedOutputValidationIssue,
} from "../automationDag/typedOutputs.ts";

const AUTOMATION_RUN_RESULT_SUMMARY_MAX_CHARS = 2_000;
const AUTOMATION_COMPLETION_REASON_MAX_CHARS = 1_000;

export type AutomationCompletionEvaluation = NonNullable<
  AutomationRunResult["completionEvaluation"]
>;

export function automationRunResultSummary(
  value: string | null | undefined,
  fallback?: string,
): string | null {
  const summary = value ?? fallback ?? null;
  const trimmed = summary?.trim();
  return trimmed ? trimmed.slice(0, AUTOMATION_RUN_RESULT_SUMMARY_MAX_CHARS) : null;
}

export function automationRunResultSummaryWithNotice(
  baseSummary: string | null | undefined,
  notice: string,
): string | null {
  const normalizedBase = baseSummary?.trim();
  if (!normalizedBase) {
    return automationRunResultSummary(notice);
  }
  const separator = "\n\n";
  const availableBaseChars = Math.max(
    0,
    AUTOMATION_RUN_RESULT_SUMMARY_MAX_CHARS - notice.length - separator.length,
  );
  const truncatedBase = normalizedBase.slice(0, availableBaseChars).trimEnd();
  return automationRunResultSummary(`${truncatedBase}${separator}${notice}`);
}

export function normalizeAutomationCompletionReason(value: string | null | undefined): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, AUTOMATION_COMPLETION_REASON_MAX_CHARS) : "No reason given.";
}

export function failedAutomationCompletionEvaluation(
  reason: string,
): AutomationCompletionEvaluation {
  return {
    stopMatched: false,
    confidence: 0,
    reason: normalizeAutomationCompletionReason(reason),
  };
}

// Merges a stop-check evaluation into the latest run result without clobbering read/archive state.
export function automationCompletionRunResult(input: {
  readonly baseResult: AutomationRunResult | null;
  readonly evaluation: AutomationCompletionEvaluation;
  readonly matched: boolean;
  readonly summary?: string;
  readonly severity?: NonNullable<AutomationRunResult["severity"]>;
  readonly unread?: boolean;
}): AutomationRunResult {
  const base = input.baseResult ?? {
    outcome: "unknown" as const,
    summary: null,
    unread: true,
    archivedAt: null,
  };

  return {
    ...base,
    outcome: input.matched ? "no-findings" : base.outcome,
    summary: input.matched
      ? automationRunResultSummary(`Stopped: ${input.evaluation.reason}`)
      : input.summary !== undefined
        ? automationRunResultSummary(input.summary)
        : automationRunResultSummary(input.evaluation.reason),
    severity: input.matched ? "info" : (input.severity ?? base.severity),
    unread: input.unread ?? base.unread,
    completionEvaluation: input.evaluation,
  };
}

const AD_HOC_FIELD_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const AD_HOC_FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface AutomationRunTypedOutputConfig {
  readonly fields: readonly AutomationOutputFieldSchema[];
  readonly rules?: readonly AutomationOutputRule[] | undefined;
  readonly previousOutput?: AutomationOutputRecord | null | undefined;
}

export interface ValidateRunTypedOutputInput {
  readonly rawOutputFields: unknown;
  readonly config?: AutomationRunTypedOutputConfig | undefined;
  /** Explicit enable override; defaults to authoritative `isAutomationDagBetaEnabled(desktopFlavor)`. */
  readonly enabled?: boolean | undefined;
  readonly desktopFlavor?: AutomationDagDesktopFlavor | undefined;
}

export type ValidateRunTypedOutputResult =
  | {
      readonly ok: true;
      readonly output: AutomationOutputRecord;
      readonly redactedFields: readonly string[];
      readonly evaluation: AutomationOutputEvaluationResult | null;
    }
  | {
      readonly ok: false;
      readonly code: "FEATURE_DISABLED" | "INVALID_TYPED_OUTPUT";
      readonly message: string;
      readonly issues: readonly TypedOutputValidationIssue[];
    };

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function inferAdHocOutputFieldSchemas(
  rawOutput: Record<string, unknown>,
):
  | { readonly ok: true; readonly fields: readonly AutomationOutputFieldSchema[] }
  | { readonly ok: false; readonly issues: readonly TypedOutputValidationIssue[] } {
  const keys = Object.getOwnPropertyNames(rawOutput);
  const issues: TypedOutputValidationIssue[] = [];

  if (keys.length > AUTOMATION_DAG_MAX_OUTPUT_FIELDS) {
    issues.push({
      code: "INVALID_PAYLOAD",
      field: null,
      message: `Typed output declares ${keys.length} fields; maximum allowed is ${AUTOMATION_DAG_MAX_OUTPUT_FIELDS}.`,
    });
  }

  const fields: AutomationOutputFieldSchema[] = [];
  for (const key of keys) {
    if (AD_HOC_FORBIDDEN_KEYS.has(key)) {
      issues.push({
        code: "FORBIDDEN_FIELD_NAME",
        field: key,
        message: `Output payload must not contain forbidden property "${key}".`,
      });
      continue;
    }
    if (!AD_HOC_FIELD_NAME_PATTERN.test(key)) {
      issues.push({
        code: "INVALID_SCHEMA",
        field: key,
        message: `Output field name "${key}" must match ${AD_HOC_FIELD_NAME_PATTERN.source}.`,
      });
      continue;
    }
    const value = rawOutput[key];
    if (value === undefined || value === null) {
      continue;
    }
    if (typeof value === "string") {
      fields.push({
        name: key,
        type: "string",
        required: false,
        maxLength: AUTOMATION_DAG_DEFAULT_STRING_MAX_LENGTH,
      });
    } else if (typeof value === "number") {
      fields.push({ name: key, type: "number", required: false });
    } else if (typeof value === "boolean") {
      fields.push({ name: key, type: "boolean", required: false });
    } else if (Array.isArray(value)) {
      fields.push({
        name: key,
        type: "string-list",
        required: false,
        maxItems: AUTOMATION_DAG_MAX_STRING_LIST_ITEMS,
        maxLength: AUTOMATION_DAG_DEFAULT_STRING_MAX_LENGTH,
      });
    } else {
      issues.push({
        code: "INVALID_TYPE",
        field: key,
        message: `Field "${key}" must be a string, finite number, boolean, or array of strings.`,
      });
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }
  return { ok: true, fields };
}

/**
 * Authoritatively validates optional typed `outputFields` on automation run completion and
 * evaluates any configured zero-LLM output rules.
 *
 * Strictly refuses on Stable (`production`) builds with zero I/O or mutation.
 */
export function validateAutomationRunTypedOutput(
  input: ValidateRunTypedOutputInput,
): ValidateRunTypedOutputResult {
  // Authoritative Stable ("production") refusal: `input.enabled` is disable-only and can never
  // bypass `isAutomationDagBetaEnabled(...)`.
  const enabled = input.enabled !== false && isAutomationDagBetaEnabled(input.desktopFlavor);
  if (!enabled) {
    return {
      ok: false,
      code: "FEATURE_DISABLED",
      message: "Typed automation outputFields are disabled on Stable builds.",
      issues: [],
    };
  }

  let fields: readonly AutomationOutputFieldSchema[];
  if (input.config !== undefined) {
    fields = input.config.fields;
  } else {
    if (!isPlainJsonObject(input.rawOutputFields)) {
      const issue: TypedOutputValidationIssue = {
        code: "INVALID_PAYLOAD",
        field: null,
        message: "Typed automation outputFields must be a plain JSON object.",
      };
      return {
        ok: false,
        code: "INVALID_TYPED_OUTPUT",
        message: issue.message,
        issues: [issue],
      };
    }
    const inferred = inferAdHocOutputFieldSchemas(input.rawOutputFields);
    if (!inferred.ok) {
      return {
        ok: false,
        code: "INVALID_TYPED_OUTPUT",
        message: inferred.issues.map((item) => item.message).join("; "),
        issues: inferred.issues,
      };
    }
    fields = inferred.fields;
  }

  const validated = validateTypedAutomationOutput({
    fields,
    rawOutput: input.rawOutputFields,
  });
  if (!validated.ok) {
    return {
      ok: false,
      code: "INVALID_TYPED_OUTPUT",
      message: validated.errors.map((item) => item.message).join("; "),
      issues: validated.errors,
    };
  }

  const rules = input.config?.rules;
  let evaluation: AutomationOutputEvaluationResult | null = null;
  if (rules !== undefined && rules.length > 0) {
    try {
      evaluation = evaluateAutomationOutputRules({
        rules,
        currentOutput: validated.output,
        previousOutput: input.config?.previousOutput,
      });
    } catch (error) {
      const message = error instanceof Error ? redactText(error.message) : String(error);
      return {
        ok: false,
        code: "INVALID_TYPED_OUTPUT",
        message,
        issues: [{ code: "INVALID_SCHEMA", field: null, message }],
      };
    }
  }

  return {
    ok: true,
    output: validated.output,
    redactedFields: validated.redactedFields,
    evaluation,
  };
}

/**
 * Resolves the effective run decision (`"notify" | "silent"`) and full DAG decision
 * (`"stop" | "notify" | "silent" | "continue"`) from a caller-reported decision plus
 * an optional zero-LLM typed output rule evaluation.
 */
export function resolveTypedOutputRunDecision(input: {
  readonly callerDecision: "notify" | "silent";
  readonly evaluation: AutomationOutputEvaluationResult | null;
}): {
  readonly reportDecision: "notify" | "silent";
  readonly dagDecision: AutomationOutputDecision;
  readonly stopMatched: boolean;
} {
  const evaluatedDecision = input.evaluation?.decision ?? "continue";
  switch (evaluatedDecision) {
    case "stop":
      return {
        reportDecision: "silent",
        dagDecision: "stop",
        stopMatched: true,
      };
    case "notify":
      return {
        reportDecision: "notify",
        dagDecision: "notify",
        stopMatched: false,
      };
    case "silent":
      return {
        reportDecision: "silent",
        dagDecision: "silent",
        stopMatched: false,
      };
    case "continue":
      return {
        reportDecision: input.callerDecision,
        dagDecision: input.callerDecision,
        stopMatched: false,
      };
  }
}

/**
 * Merges a zero-LLM typed-output rule evaluation cleanly into an `AutomationRunResult`
 * while preserving the wire/persistence `AutomationRunResult` contract and redacting secrets.
 */
export function mergeTypedOutputEvaluationIntoRunResult(input: {
  readonly baseResult: AutomationRunResult | null;
  readonly callerDecision: "notify" | "silent";
  readonly evaluation: AutomationOutputEvaluationResult | null;
  readonly title?: string | undefined;
  readonly summary?: string | undefined;
}): AutomationRunResult {
  const { reportDecision, stopMatched } = resolveTypedOutputRunDecision({
    callerDecision: input.callerDecision,
    evaluation: input.evaluation,
  });

  const base: AutomationRunResult = input.baseResult ?? {
    outcome: "unknown",
    summary: null,
    unread: false,
    archivedAt: null,
  };

  const safeTitle =
    input.title !== undefined ? redactText(input.title).trim().slice(0, 160) : undefined;
  const safeSummary =
    input.summary !== undefined
      ? automationRunResultSummary(redactText(input.summary))
      : base.summary;

  if (stopMatched && input.evaluation !== null) {
    const reason = normalizeAutomationCompletionReason(redactText(input.evaluation.summary));
    const merged = automationCompletionRunResult({
      baseResult: {
        ...base,
        decision: reportDecision,
        ...(safeTitle ? { title: safeTitle } : {}),
        summary: safeSummary,
      },
      evaluation: {
        stopMatched: true,
        confidence: 1,
        reason,
      },
      matched: true,
      unread: false,
    });
    return {
      ...merged,
      decision: reportDecision,
      ...(safeTitle ? { title: safeTitle } : {}),
    };
  }

  return {
    ...base,
    decision: reportDecision,
    ...(safeTitle ? { title: safeTitle } : {}),
    summary: safeSummary,
  };
}
