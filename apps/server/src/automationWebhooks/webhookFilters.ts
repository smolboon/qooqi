// FILE: webhookFilters.ts
// Purpose: Pure, prototype-pollution-safe RFC 6901 JSON Pointer evaluator supporting up to 128
//   filter rules with zero eval and zero ReDoS exposure.
// Layer: Server automation webhooks filter engine

import {
  AUTOMATION_WEBHOOK_FORBIDDEN_POINTER_SEGMENTS,
  AUTOMATION_WEBHOOK_MAX_FILTER_RULES,
  AUTOMATION_WEBHOOK_MAX_POINTER_LENGTH,
  AUTOMATION_WEBHOOK_MAX_POINTER_SEGMENTS,
  unescapeRfc6901Segment,
  type WebhookFilterMatchMode,
  type WebhookJsonPointerFilter,
  type WebhookJsonPointerFilterRule,
} from "@qooqi/contracts";

const STRICT_ARRAY_INDEX_PATTERN = /^(?:0|[1-9]\d*)$/;

export type WebhookFilterErrorCode =
  | "INVALID_POINTER"
  | "FORBIDDEN_POINTER_SEGMENT"
  | "TOO_MANY_FILTER_RULES"
  | "INVALID_FILTER_RULE";

export class WebhookFilterError extends Error {
  readonly code: WebhookFilterErrorCode;

  constructor(code: WebhookFilterErrorCode, message: string) {
    super(message);
    this.name = "WebhookFilterError";
    this.code = code;
  }
}

export interface JsonPointerResolution {
  readonly found: boolean;
  readonly value: unknown;
}

export interface WebhookFilterEvaluationResult {
  readonly matched: boolean;
  readonly matchMode: WebhookFilterMatchMode;
  readonly evaluatedRules: number;
  readonly matchedRules: number;
  readonly failedRuleIndices: readonly number[];
}

function hasAsciiControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Strictly parses an RFC 6901 JSON Pointer into decoded reference tokens (`~1` -> `/`, `~0` -> `~`).
 * Hard-rejects malformed escapes, control characters, excessive depth, and prototype-chain segments
 * (`__proto__`, `constructor`, `prototype`).
 */
export function parseJsonPointer(pointer: string): readonly string[] {
  if (typeof pointer !== "string") {
    throw new WebhookFilterError("INVALID_POINTER", "JSON Pointer must be a string.");
  }
  if (pointer.length > AUTOMATION_WEBHOOK_MAX_POINTER_LENGTH) {
    throw new WebhookFilterError(
      "INVALID_POINTER",
      `JSON Pointer exceeds maximum length of ${AUTOMATION_WEBHOOK_MAX_POINTER_LENGTH} characters.`,
    );
  }
  if (hasAsciiControlChar(pointer)) {
    throw new WebhookFilterError(
      "INVALID_POINTER",
      "JSON Pointer must not contain ASCII control characters.",
    );
  }
  if (pointer === "") {
    return [];
  }
  if (!pointer.startsWith("/")) {
    throw new WebhookFilterError(
      "INVALID_POINTER",
      'Non-empty RFC 6901 JSON Pointer must start with "/".',
    );
  }

  let hasTilde = false;
  for (let index = 0; index < pointer.length; index += 1) {
    if (pointer[index] === "~") {
      hasTilde = true;
      const next = pointer[index + 1];
      if (next !== "0" && next !== "1") {
        throw new WebhookFilterError(
          "INVALID_POINTER",
          `Invalid RFC 6901 escape sequence in JSON Pointer "${pointer}".`,
        );
      }
      index += 1;
    }
  }

  const rawSegments = pointer.slice(1).split("/");
  if (rawSegments.length > AUTOMATION_WEBHOOK_MAX_POINTER_SEGMENTS) {
    throw new WebhookFilterError(
      "INVALID_POINTER",
      `JSON Pointer exceeds maximum depth of ${AUTOMATION_WEBHOOK_MAX_POINTER_SEGMENTS} segments.`,
    );
  }

  const decodedSegments: string[] = [];
  for (const rawSegment of rawSegments) {
    const decoded = hasTilde ? unescapeRfc6901Segment(rawSegment) : rawSegment;
    if (AUTOMATION_WEBHOOK_FORBIDDEN_POINTER_SEGMENTS.has(decoded)) {
      throw new WebhookFilterError(
        "FORBIDDEN_POINTER_SEGMENT",
        `Refusing prototype-chain segment "${decoded}" in JSON Pointer.`,
      );
    }
    decodedSegments.push(decoded);
  }
  return decodedSegments;
}

function resolveParsedPointer(
  document: unknown,
  segments: readonly string[],
): JsonPointerResolution {
  let current: unknown = document;
  for (const segment of segments) {
    if (AUTOMATION_WEBHOOK_FORBIDDEN_POINTER_SEGMENTS.has(segment)) {
      throw new WebhookFilterError(
        "FORBIDDEN_POINTER_SEGMENT",
        `Refusing prototype-chain segment "${segment}" during pointer traversal.`,
      );
    }
    if (current === null || typeof current !== "object") {
      return { found: false, value: undefined };
    }
    if (Array.isArray(current)) {
      if (!STRICT_ARRAY_INDEX_PATTERN.test(segment)) {
        return { found: false, value: undefined };
      }
      const index = Number.parseInt(segment, 10);
      if (!Number.isSafeInteger(index) || index < 0 || index >= current.length) {
        return { found: false, value: undefined };
      }
      if (!Object.hasOwn(current, index)) {
        return { found: false, value: undefined };
      }
      current = current[index];
      continue;
    }

    if (!Object.hasOwn(current, segment)) {
      return { found: false, value: undefined };
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return { found: true, value: current };
}

/**
 * Safely resolves an RFC 6901 JSON Pointer against an arbitrary parsed JSON value.
 * Never traverses object prototypes (`Object.hasOwn` only).
 */
export function resolveJsonPointer(document: unknown, pointer: string): JsonPointerResolution {
  const segments = parseJsonPointer(pointer);
  return resolveParsedPointer(document, segments);
}

function evaluateParsedRule(
  document: unknown,
  rule: WebhookJsonPointerFilterRule,
  segments: readonly string[],
): boolean {
  const { found, value } = resolveParsedPointer(document, segments);

  switch (rule.operator) {
    case "equals":
      return found && value === rule.value;
    case "notEquals":
      return !(found && value === rule.value);
    case "in":
      return found && rule.values.some((candidate) => value === candidate);
    case "exists": {
      const expected = rule.expected ?? true;
      return found === expected;
    }
    case "prefix":
      return found && typeof value === "string" && value.startsWith(rule.value);
    case "contains": {
      if (!found) return false;
      if (typeof value === "string" && typeof rule.value === "string") {
        return value.includes(rule.value);
      }
      if (Array.isArray(value)) {
        return value.some((item) => item === rule.value);
      }
      return false;
    }
    default: {
      const exhaustive: never = rule;
      throw new WebhookFilterError(
        "INVALID_FILTER_RULE",
        `Unsupported webhook filter rule: ${String(exhaustive)}`,
      );
    }
  }
}

/** Evaluates a single JSON Pointer filter rule against a parsed JSON document. */
export function evaluateWebhookFilterRule(
  document: unknown,
  rule: WebhookJsonPointerFilterRule,
): boolean {
  const segments = parseJsonPointer(rule.pointer);
  return evaluateParsedRule(document, rule, segments);
}

function normalizeFilterInput(
  filter: WebhookJsonPointerFilter | readonly WebhookJsonPointerFilterRule[],
): {
  readonly matchMode: WebhookFilterMatchMode;
  readonly rules: readonly WebhookJsonPointerFilterRule[];
} {
  if (Array.isArray(filter)) {
    return { matchMode: "all", rules: filter };
  }
  const structured = filter as WebhookJsonPointerFilter;
  return {
    matchMode: structured.match ?? "all",
    rules: structured.rules,
  };
}

/**
 * Evaluates a webhook JSON Pointer filter set (`<= 128` rules) against a parsed JSON document.
 * All pointers are validated up front before evaluation so invalid or prototype-pollution rules
 * are never masked by short-circuiting.
 */
export function evaluateWebhookFilters(
  document: unknown,
  filter: WebhookJsonPointerFilter | readonly WebhookJsonPointerFilterRule[],
): WebhookFilterEvaluationResult {
  const { matchMode, rules } = normalizeFilterInput(filter);

  if (rules.length > AUTOMATION_WEBHOOK_MAX_FILTER_RULES) {
    throw new WebhookFilterError(
      "TOO_MANY_FILTER_RULES",
      `Webhook filter exceeds maximum of ${AUTOMATION_WEBHOOK_MAX_FILTER_RULES} rules (received ${rules.length}).`,
    );
  }

  // Up-front validation of every rule pointer before executing any comparisons.
  const compiled = rules.map((rule) => ({
    rule,
    segments: parseJsonPointer(rule.pointer),
  }));

  if (compiled.length === 0) {
    return {
      matched: true,
      matchMode,
      evaluatedRules: 0,
      matchedRules: 0,
      failedRuleIndices: [],
    };
  }

  let matchedRules = 0;
  const failedRuleIndices: number[] = [];

  for (let index = 0; index < compiled.length; index += 1) {
    const entry = compiled[index]!;
    if (evaluateParsedRule(document, entry.rule, entry.segments)) {
      matchedRules += 1;
    } else {
      failedRuleIndices.push(index);
    }
  }

  const matched = matchMode === "any" ? matchedRules > 0 : failedRuleIndices.length === 0;
  return {
    matched,
    matchMode,
    evaluatedRules: compiled.length,
    matchedRules,
    failedRuleIndices,
  };
}
