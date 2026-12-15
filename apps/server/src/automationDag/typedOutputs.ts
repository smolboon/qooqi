// FILE: typedOutputs.ts
// Purpose: Validates structured automation run outputs against `AutomationOutputFieldSchema`
//          (with mandatory secret redaction) and deterministically evaluates zero-LLM
//          `AutomationOutputRule` policies into stop / notify / silent / continue decisions.
// Layer: Server automation DAG pure domain logic (zero LLM calls, zero I/O)

import {
  AUTOMATION_DAG_DEFAULT_STRING_MAX_LENGTH,
  AUTOMATION_DAG_MAX_ENUM_VALUES,
  AUTOMATION_DAG_MAX_OUTPUT_FIELDS,
  AUTOMATION_DAG_MAX_OUTPUT_RULES,
  AUTOMATION_DAG_MAX_STRING_LIST_ITEMS,
  AUTOMATION_DAG_MAX_STRING_MAX_LENGTH,
  type AutomationOutputDecision,
  type AutomationOutputFieldSchema,
  type AutomationOutputRecord,
  type AutomationOutputRule,
  type AutomationOutputRuleValue,
  type AutomationOutputValue,
} from "@qooqi/contracts";

import { AutomationDagError } from "./errors.ts";
import {
  AUTOMATION_DAG_REDACTED_PLACEHOLDER,
  isSensitiveOutputFieldName,
  redactAutomationDagText,
} from "./secretRedaction.ts";

const FIELD_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type TypedOutputValidationIssueCode =
  | "INVALID_SCHEMA"
  | "INVALID_PAYLOAD"
  | "FORBIDDEN_FIELD_NAME"
  | "UNKNOWN_FIELD"
  | "MISSING_REQUIRED_FIELD"
  | "INVALID_TYPE"
  | "MAX_LENGTH_EXCEEDED"
  | "MAX_ITEMS_EXCEEDED"
  | "INVALID_ENUM_VALUE";

export interface TypedOutputValidationIssue {
  readonly code: TypedOutputValidationIssueCode;
  readonly field: string | null;
  readonly message: string;
}

export type TypedOutputValidationResult =
  | {
      readonly ok: true;
      readonly output: AutomationOutputRecord;
      readonly redactedFields: readonly string[];
    }
  | {
      readonly ok: false;
      readonly errors: readonly TypedOutputValidationIssue[];
    };

export interface MatchedAutomationOutputRule {
  readonly ruleIndex: number;
  readonly rule: AutomationOutputRule;
  readonly actualValue: AutomationOutputValue | undefined;
  readonly previousValue: AutomationOutputValue | undefined;
}

export interface AutomationOutputEvaluationResult {
  readonly decision: AutomationOutputDecision;
  readonly matchedRules: readonly MatchedAutomationOutputRule[];
  readonly summary: string;
}

export type ValidateAndEvaluateOutputResult =
  | {
      readonly ok: true;
      readonly output: AutomationOutputRecord;
      readonly redactedFields: readonly string[];
      readonly evaluation: AutomationOutputEvaluationResult;
    }
  | {
      readonly ok: false;
      readonly errors: readonly TypedOutputValidationIssue[];
    };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

export function validateOutputFieldSchemas(
  fields: readonly AutomationOutputFieldSchema[],
): readonly TypedOutputValidationIssue[] {
  const issues: TypedOutputValidationIssue[] = [];
  if (fields.length > AUTOMATION_DAG_MAX_OUTPUT_FIELDS) {
    issues.push({
      code: "INVALID_SCHEMA",
      field: null,
      message: `Output schema declares ${fields.length} fields; maximum allowed is ${AUTOMATION_DAG_MAX_OUTPUT_FIELDS}.`,
    });
  }
  const seenNames = new Set<string>();
  for (const field of fields) {
    if (FORBIDDEN_KEYS.has(field.name)) {
      issues.push({
        code: "FORBIDDEN_FIELD_NAME",
        field: field.name,
        message: `Field name "${field.name}" is reserved and forbidden.`,
      });
      continue;
    }
    if (!FIELD_NAME_PATTERN.test(field.name)) {
      issues.push({
        code: "INVALID_SCHEMA",
        field: field.name,
        message: `Field name "${field.name}" must match ${FIELD_NAME_PATTERN.source}.`,
      });
      continue;
    }
    if (seenNames.has(field.name)) {
      issues.push({
        code: "INVALID_SCHEMA",
        field: field.name,
        message: `Duplicate output field name "${field.name}".`,
      });
      continue;
    }
    seenNames.add(field.name);

    if (field.maxLength !== undefined) {
      if (
        !Number.isInteger(field.maxLength) ||
        field.maxLength < 1 ||
        field.maxLength > AUTOMATION_DAG_MAX_STRING_MAX_LENGTH
      ) {
        issues.push({
          code: "INVALID_SCHEMA",
          field: field.name,
          message: `Field "${field.name}" maxLength must be an integer in [1, ${AUTOMATION_DAG_MAX_STRING_MAX_LENGTH}].`,
        });
      }
    }
    if (field.maxItems !== undefined) {
      if (
        !Number.isInteger(field.maxItems) ||
        field.maxItems < 1 ||
        field.maxItems > AUTOMATION_DAG_MAX_STRING_LIST_ITEMS
      ) {
        issues.push({
          code: "INVALID_SCHEMA",
          field: field.name,
          message: `Field "${field.name}" maxItems must be an integer in [1, ${AUTOMATION_DAG_MAX_STRING_LIST_ITEMS}].`,
        });
      }
    }
    if (field.type === "enum") {
      if (!field.enumValues || field.enumValues.length === 0) {
        issues.push({
          code: "INVALID_SCHEMA",
          field: field.name,
          message: `Enum field "${field.name}" must define at least one allowed value.`,
        });
      } else if (field.enumValues.length > AUTOMATION_DAG_MAX_ENUM_VALUES) {
        issues.push({
          code: "INVALID_SCHEMA",
          field: field.name,
          message: `Enum field "${field.name}" exceeds maximum of ${AUTOMATION_DAG_MAX_ENUM_VALUES} enumValues.`,
        });
      }
    }
  }
  return issues;
}

function scrubFieldString(
  fieldName: string,
  rawValue: string,
  maxLength: number,
): { readonly value: string; readonly redacted: boolean } {
  if (isSensitiveOutputFieldName(fieldName)) {
    const replacement =
      AUTOMATION_DAG_REDACTED_PLACEHOLDER.length <= maxLength
        ? AUTOMATION_DAG_REDACTED_PLACEHOLDER
        : AUTOMATION_DAG_REDACTED_PLACEHOLDER.slice(0, maxLength);
    return { value: replacement, redacted: true };
  }
  const scrubbed = redactAutomationDagText(rawValue);
  if (!scrubbed.redacted) {
    return scrubbed;
  }
  const bounded =
    scrubbed.value.length <= maxLength ? scrubbed.value : scrubbed.value.slice(0, maxLength);
  return { value: bounded, redacted: true };
}

/**
 * Validates raw structured output produced by an automation run against declared `fields`.
 * - Rejects unknown keys, prototype-pollution keys, invalid types, oversized strings/lists,
 *   invalid enum values, and missing required fields.
 * - Redacts secrets (registered runtime secrets, static credential patterns, and sensitive field names)
 *   before the output can be evaluated, persisted, or passed to downstream DAG edges.
 */
export function validateTypedAutomationOutput(input: {
  readonly fields: readonly AutomationOutputFieldSchema[];
  readonly rawOutput: unknown;
}): TypedOutputValidationResult {
  const schemaIssues = validateOutputFieldSchemas(input.fields);
  if (schemaIssues.length > 0) {
    return { ok: false, errors: schemaIssues };
  }

  if (!isPlainRecord(input.rawOutput)) {
    return {
      ok: false,
      errors: [
        {
          code: "INVALID_PAYLOAD",
          field: null,
          message: "Typed automation output must be a plain JSON object.",
        },
      ],
    };
  }

  const errors: TypedOutputValidationIssue[] = [];
  const fieldByName = new Map<string, AutomationOutputFieldSchema>(
    input.fields.map((field) => [field.name, field]),
  );

  for (const key of Object.getOwnPropertyNames(input.rawOutput)) {
    if (FORBIDDEN_KEYS.has(key)) {
      errors.push({
        code: "FORBIDDEN_FIELD_NAME",
        field: key,
        message: `Output payload must not contain forbidden property "${key}".`,
      });
      continue;
    }
    if (!fieldByName.has(key)) {
      errors.push({
        code: "UNKNOWN_FIELD",
        field: key,
        message: `Unexpected output field "${key}" is not declared in outputFields.`,
      });
    }
  }

  const validatedEntries: Array<[string, AutomationOutputValue]> = [];
  const redactedFields: string[] = [];

  for (const field of input.fields) {
    const hasOwn = Object.prototype.hasOwnProperty.call(input.rawOutput, field.name);
    const rawValue = hasOwn ? input.rawOutput[field.name] : undefined;

    if (rawValue === undefined || rawValue === null) {
      if (field.required) {
        errors.push({
          code: "MISSING_REQUIRED_FIELD",
          field: field.name,
          message: `Required output field "${field.name}" is missing.`,
        });
      }
      continue;
    }

    switch (field.type) {
      case "string": {
        if (typeof rawValue !== "string") {
          errors.push({
            code: "INVALID_TYPE",
            field: field.name,
            message: `Field "${field.name}" must be a string.`,
          });
          break;
        }
        const maxLength = field.maxLength ?? AUTOMATION_DAG_DEFAULT_STRING_MAX_LENGTH;
        if (rawValue.length > maxLength) {
          errors.push({
            code: "MAX_LENGTH_EXCEEDED",
            field: field.name,
            message: `Field "${field.name}" exceeds maxLength of ${maxLength} characters.`,
          });
          break;
        }
        const scrubbed = scrubFieldString(field.name, rawValue, maxLength);
        if (scrubbed.redacted) redactedFields.push(field.name);
        validatedEntries.push([field.name, scrubbed.value]);
        break;
      }

      case "number": {
        if (typeof rawValue !== "number" || !Number.isFinite(rawValue)) {
          errors.push({
            code: "INVALID_TYPE",
            field: field.name,
            message: `Field "${field.name}" must be a finite number.`,
          });
          break;
        }
        validatedEntries.push([field.name, rawValue]);
        break;
      }

      case "boolean": {
        if (typeof rawValue !== "boolean") {
          errors.push({
            code: "INVALID_TYPE",
            field: field.name,
            message: `Field "${field.name}" must be a boolean.`,
          });
          break;
        }
        validatedEntries.push([field.name, rawValue]);
        break;
      }

      case "enum": {
        if (typeof rawValue !== "string") {
          errors.push({
            code: "INVALID_TYPE",
            field: field.name,
            message: `Enum field "${field.name}" must be a string.`,
          });
          break;
        }
        const allowed = field.enumValues ?? [];
        if (!allowed.includes(rawValue)) {
          errors.push({
            code: "INVALID_ENUM_VALUE",
            field: field.name,
            message: `Field "${field.name}" must be one of [${allowed.join(", ")}].`,
          });
          break;
        }
        const maxLength = field.maxLength ?? AUTOMATION_DAG_DEFAULT_STRING_MAX_LENGTH;
        const scrubbed = scrubFieldString(field.name, rawValue, maxLength);
        if (scrubbed.redacted) redactedFields.push(field.name);
        validatedEntries.push([field.name, scrubbed.value]);
        break;
      }

      case "string-list": {
        if (!Array.isArray(rawValue)) {
          errors.push({
            code: "INVALID_TYPE",
            field: field.name,
            message: `Field "${field.name}" must be an array of strings.`,
          });
          break;
        }
        const maxItems = field.maxItems ?? AUTOMATION_DAG_MAX_STRING_LIST_ITEMS;
        if (rawValue.length > maxItems) {
          errors.push({
            code: "MAX_ITEMS_EXCEEDED",
            field: field.name,
            message: `Field "${field.name}" exceeds maxItems of ${maxItems}.`,
          });
          break;
        }
        const maxLength = field.maxLength ?? AUTOMATION_DAG_DEFAULT_STRING_MAX_LENGTH;
        const cleanedItems: string[] = [];
        let listInvalid = false;
        let listRedacted = false;
        for (let index = 0; index < rawValue.length; index += 1) {
          const item: unknown = rawValue[index];
          if (typeof item !== "string") {
            errors.push({
              code: "INVALID_TYPE",
              field: field.name,
              message: `Field "${field.name}[${index}]" must be a string.`,
            });
            listInvalid = true;
            break;
          }
          if (item.length > maxLength) {
            errors.push({
              code: "MAX_LENGTH_EXCEEDED",
              field: field.name,
              message: `Field "${field.name}[${index}]" exceeds maxLength of ${maxLength} characters.`,
            });
            listInvalid = true;
            break;
          }
          const scrubbed = scrubFieldString(field.name, item, maxLength);
          if (scrubbed.redacted) listRedacted = true;
          cleanedItems.push(scrubbed.value);
        }
        if (!listInvalid) {
          if (listRedacted) redactedFields.push(field.name);
          validatedEntries.push([field.name, cleanedItems]);
        }
        break;
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const output = Object.fromEntries(validatedEntries) as AutomationOutputRecord;
  return {
    ok: true,
    output,
    redactedFields,
  };
}

function outputValuesEqual(
  left: AutomationOutputValue | undefined,
  right: AutomationOutputValue | AutomationOutputRuleValue | undefined,
): boolean {
  if (left === undefined || right === undefined) {
    return left === right;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => item === right[index]);
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    return false;
  }
  return left === right;
}

function isOutputValueTruthy(value: AutomationOutputValue | undefined): boolean {
  if (value === undefined) return false;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) && value !== 0;
  if (typeof value === "string") return value.trim().length > 0;
  return value.length > 0;
}

function readOwnOutputValue(
  record: AutomationOutputRecord | null | undefined,
  field: string,
): AutomationOutputValue | undefined {
  if (!record || FORBIDDEN_KEYS.has(field)) return undefined;
  return Object.prototype.hasOwnProperty.call(record, field) ? record[field] : undefined;
}

function matchesRule(
  rule: AutomationOutputRule,
  currentValue: AutomationOutputValue | undefined,
  previousValue: AutomationOutputValue | undefined,
  hasPreviousOutput: boolean,
): boolean {
  switch (rule.op) {
    case "equals":
      if (currentValue === undefined || rule.value === undefined) return false;
      return outputValuesEqual(currentValue, rule.value);

    case "notEquals":
      if (currentValue === undefined || rule.value === undefined) return false;
      return !outputValuesEqual(currentValue, rule.value);

    case "gt":
      return (
        typeof currentValue === "number" &&
        Number.isFinite(currentValue) &&
        typeof rule.value === "number" &&
        Number.isFinite(rule.value) &&
        currentValue > rule.value
      );

    case "gte":
      return (
        typeof currentValue === "number" &&
        Number.isFinite(currentValue) &&
        typeof rule.value === "number" &&
        Number.isFinite(rule.value) &&
        currentValue >= rule.value
      );

    case "lt":
      return (
        typeof currentValue === "number" &&
        Number.isFinite(currentValue) &&
        typeof rule.value === "number" &&
        Number.isFinite(rule.value) &&
        currentValue < rule.value
      );

    case "lte":
      return (
        typeof currentValue === "number" &&
        Number.isFinite(currentValue) &&
        typeof rule.value === "number" &&
        Number.isFinite(rule.value) &&
        currentValue <= rule.value
      );

    case "in": {
      if (currentValue === undefined || !Array.isArray(rule.value)) return false;
      const candidates: ReadonlyArray<string | number | boolean> = rule.value;
      if (
        typeof currentValue === "string" ||
        typeof currentValue === "number" ||
        typeof currentValue === "boolean"
      ) {
        return candidates.includes(currentValue);
      }
      return currentValue.some((item) => candidates.includes(item));
    }

    case "changed": {
      // Without a previous run baseline, a field has not transitioned yet.
      if (!hasPreviousOutput) return false;
      return !outputValuesEqual(currentValue, previousValue);
    }

    case "truthy":
      return isOutputValueTruthy(currentValue);
  }
}

const ACTION_PRIORITY: Readonly<Record<AutomationOutputRule["action"], number>> = {
  silent: 1,
  notify: 2,
  stop: 3,
};

/**
 * Deterministically evaluates declarative zero-LLM output rules against
 * `(currentOutput, previousOutput)`.
 *
 * Precedence when multiple rules match: `"stop"` > `"notify"` > `"silent"`.
 * When no rule matches, returns `"continue"`.
 */
export function evaluateAutomationOutputRules(input: {
  readonly rules: readonly AutomationOutputRule[];
  readonly currentOutput: AutomationOutputRecord;
  readonly previousOutput?: AutomationOutputRecord | null | undefined;
}): AutomationOutputEvaluationResult {
  if (input.rules.length > AUTOMATION_DAG_MAX_OUTPUT_RULES) {
    throw new AutomationDagError({
      code: "INVALID_INPUT",
      message: `Output rule count (${input.rules.length}) exceeds maximum allowed (${AUTOMATION_DAG_MAX_OUTPUT_RULES}).`,
      details: {
        ruleCount: input.rules.length,
        maxRules: AUTOMATION_DAG_MAX_OUTPUT_RULES,
      },
    });
  }
  const hasPreviousOutput = input.previousOutput !== null && input.previousOutput !== undefined;
  const matchedRules: MatchedAutomationOutputRule[] = [];
  let decision: AutomationOutputDecision = "continue";
  let bestPriority = 0;

  for (let index = 0; index < input.rules.length; index += 1) {
    const rule = input.rules[index]!;
    const currentValue = readOwnOutputValue(input.currentOutput, rule.field);
    const previousValue = readOwnOutputValue(input.previousOutput, rule.field);
    if (!matchesRule(rule, currentValue, previousValue, hasPreviousOutput)) {
      continue;
    }
    matchedRules.push({
      ruleIndex: index,
      rule,
      actualValue: currentValue,
      previousValue,
    });
    const priority = ACTION_PRIORITY[rule.action];
    if (priority > bestPriority) {
      bestPriority = priority;
      decision = rule.action;
    }
  }

  const summary =
    matchedRules.length === 0
      ? "No typed output rules matched (decision: continue)."
      : `Matched ${matchedRules.length} typed output rule(s) -> ${decision}: ${matchedRules
          .map((match) => `${match.rule.field} ${match.rule.op} => ${match.rule.action}`)
          .join("; ")}.`;

  return {
    decision,
    matchedRules,
    summary,
  };
}

export function validateAndEvaluateAutomationOutput(input: {
  readonly fields: readonly AutomationOutputFieldSchema[];
  readonly rules: readonly AutomationOutputRule[];
  readonly rawOutput: unknown;
  readonly previousOutput?: AutomationOutputRecord | null | undefined;
}): ValidateAndEvaluateOutputResult {
  const validated = validateTypedAutomationOutput({
    fields: input.fields,
    rawOutput: input.rawOutput,
  });
  if (!validated.ok) {
    return validated;
  }
  const evaluation = evaluateAutomationOutputRules({
    rules: input.rules,
    currentOutput: validated.output,
    previousOutput: input.previousOutput,
  });
  return {
    ok: true,
    output: validated.output,
    redactedFields: validated.redactedFields,
    evaluation,
  };
}
