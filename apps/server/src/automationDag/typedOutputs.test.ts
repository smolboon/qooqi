import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  AUTOMATION_DAG_MAX_OUTPUT_RULES,
  type AutomationOutputFieldSchema,
  type AutomationOutputRule,
} from "@qooqi/contracts";

import { clearRegisteredSecrets, registerSecretValue } from "../secrets/runtimeSecretRedaction.ts";
import { AutomationDagError } from "./errors.ts";
import { AUTOMATION_DAG_REDACTED_PLACEHOLDER } from "./secretRedaction.ts";
import {
  evaluateAutomationOutputRules,
  validateAndEvaluateAutomationOutput,
  validateTypedAutomationOutput,
} from "./typedOutputs.ts";

describe("typedOutputs validation and zero-LLM rule evaluator", () => {
  beforeEach(() => {
    clearRegisteredSecrets();
  });

  afterEach(() => {
    clearRegisteredSecrets();
  });

  const standardFields: readonly AutomationOutputFieldSchema[] = [
    { name: "status", type: "enum", required: true, enumValues: ["healthy", "degraded", "down"] },
    { name: "errorCount", type: "number", required: true },
    { name: "resolved", type: "boolean", required: false },
    { name: "summary", type: "string", required: false, maxLength: 120 },
    { name: "tags", type: "string-list", required: false, maxItems: 5, maxLength: 32 },
  ];

  it("validates all supported typed field kinds cleanly", () => {
    const result = validateTypedAutomationOutput({
      fields: standardFields,
      rawOutput: {
        status: "degraded",
        errorCount: 7,
        resolved: false,
        summary: "Elevated 5xx errors in us-east",
        tags: ["api", "us-east"],
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output).toEqual({
      status: "degraded",
      errorCount: 7,
      resolved: false,
      summary: "Elevated 5xx errors in us-east",
      tags: ["api", "us-east"],
    });
    expect(result.redactedFields).toEqual([]);
  });

  it("rejects unknown fields, missing required fields, bad types, oversized strings, and invalid enums", () => {
    const missingReq = validateTypedAutomationOutput({
      fields: standardFields,
      rawOutput: { status: "healthy" },
    });
    expect(missingReq.ok).toBe(false);
    if (!missingReq.ok) {
      expect(missingReq.errors.map((e) => e.code)).toContain("MISSING_REQUIRED_FIELD");
    }

    const unknownKey = validateTypedAutomationOutput({
      fields: standardFields,
      rawOutput: { status: "healthy", errorCount: 0, extra: "nope" },
    });
    expect(unknownKey.ok).toBe(false);
    if (!unknownKey.ok) {
      expect(unknownKey.errors.map((e) => e.code)).toContain("UNKNOWN_FIELD");
    }

    const invalidTypes = validateTypedAutomationOutput({
      fields: standardFields,
      rawOutput: {
        status: "unknown-state",
        errorCount: "7",
        resolved: "true",
        summary: "x".repeat(121),
        tags: ["ok", 42],
      },
    });
    expect(invalidTypes.ok).toBe(false);
    if (!invalidTypes.ok) {
      const codes = invalidTypes.errors.map((e) => e.code);
      expect(codes).toContain("INVALID_ENUM_VALUE");
      expect(codes).toContain("INVALID_TYPE");
      expect(codes).toContain("MAX_LENGTH_EXCEEDED");
    }

    const nonFinite = validateTypedAutomationOutput({
      fields: standardFields,
      rawOutput: { status: "healthy", errorCount: Number.NaN },
    });
    expect(nonFinite.ok).toBe(false);

    const tooManyListItems = validateTypedAutomationOutput({
      fields: standardFields,
      rawOutput: {
        status: "healthy",
        errorCount: 0,
        tags: ["1", "2", "3", "4", "5", "6"],
      },
    });
    expect(tooManyListItems.ok).toBe(false);
    if (!tooManyListItems.ok) {
      expect(tooManyListItems.errors[0]?.code).toBe("MAX_ITEMS_EXCEEDED");
    }
  });

  it("rejects prototype-pollution keys in both schema definitions and raw output payloads", () => {
    const badSchema = validateTypedAutomationOutput({
      fields: [{ name: "constructor", type: "string", required: false }],
      rawOutput: {},
    });
    expect(badSchema.ok).toBe(false);
    if (!badSchema.ok) {
      expect(badSchema.errors[0]?.code).toBe("FORBIDDEN_FIELD_NAME");
    }

    const pollutedPayload = JSON.parse(
      '{"status":"healthy","errorCount":0,"__proto__":{"polluted":true}}',
    ) as unknown;
    const badPayload = validateTypedAutomationOutput({
      fields: standardFields,
      rawOutput: pollutedPayload,
    });
    expect(badPayload.ok).toBe(false);
    if (!badPayload.ok) {
      expect(badPayload.errors.map((e) => e.code)).toContain("FORBIDDEN_FIELD_NAME");
    }
  });

  it("redacts static credentials, registered runtime secrets, and sensitive field names without breaking benign metrics", () => {
    const dynamicSecret = "super-secret-runtime-token-987654";
    registerSecretValue(dynamicSecret);

    const fields: readonly AutomationOutputFieldSchema[] = [
      { name: "summary", type: "string", required: true, maxLength: 500 },
      { name: "notes", type: "string-list", required: false, maxLength: 200 },
      { name: "api_key", type: "string", required: false, maxLength: 200 },
      { name: "tokenCount", type: "number", required: true },
    ];

    const result = validateTypedAutomationOutput({
      fields,
      rawOutput: {
        summary: `Failed using ghp_1234567890abcdefghij1234 and ${dynamicSecret}`,
        notes: [
          "Auth header Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk12345",
          "Safe note",
        ],
        api_key: "opaque-value-without-prefix",
        tokenCount: 1420,
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.redactedFields).toEqual(["summary", "notes", "api_key"]);
    expect(result.output.summary).not.toContain("ghp_");
    expect(result.output.summary).not.toContain(dynamicSecret);
    expect(result.output.summary).toContain(AUTOMATION_DAG_REDACTED_PLACEHOLDER);
    expect(result.output.notes).toEqual([
      `Auth header Bearer ${AUTOMATION_DAG_REDACTED_PLACEHOLDER}`,
      "Safe note",
    ]);
    expect(result.output.api_key).toBe(AUTOMATION_DAG_REDACTED_PLACEHOLDER);
    expect(result.output.tokenCount).toBe(1420);
  });

  it("evaluates zero-LLM changed, numeric (gt/gte/lt/lte), enum (equals/notEquals/in), and truthy rules deterministically", () => {
    const rules: readonly AutomationOutputRule[] = [
      { field: "resolved", op: "truthy", action: "stop" },
      { field: "status", op: "changed", action: "notify" },
      { field: "errorCount", op: "gt", value: 5, action: "notify" },
      { field: "status", op: "in", value: ["degraded", "down"], action: "notify" },
      { field: "status", op: "equals", value: "healthy", action: "silent" },
    ];

    // Baseline run (no previousOutput): `changed` does not fire; healthy -> silent.
    const baseline = evaluateAutomationOutputRules({
      rules,
      currentOutput: { status: "healthy", errorCount: 0, resolved: false },
      previousOutput: null,
    });
    expect(baseline.decision).toBe("silent");
    expect(baseline.matchedRules.map((m) => m.rule.op)).toEqual(["equals"]);

    // Status transitions from healthy -> degraded and errorCount > 5: notify overrides silent.
    const degraded = evaluateAutomationOutputRules({
      rules,
      currentOutput: { status: "degraded", errorCount: 9, resolved: false },
      previousOutput: { status: "healthy", errorCount: 0, resolved: false },
    });
    expect(degraded.decision).toBe("notify");
    expect(degraded.matchedRules.map((m) => `${m.rule.field}:${m.rule.op}`)).toEqual([
      "status:changed",
      "errorCount:gt",
      "status:in",
    ]);

    // When `resolved` becomes truthy alongside notify & silent matches, `stop` takes precedence.
    const stopped = evaluateAutomationOutputRules({
      rules,
      currentOutput: { status: "healthy", errorCount: 10, resolved: true },
      previousOutput: { status: "degraded", errorCount: 9, resolved: false },
    });
    expect(stopped.decision).toBe("stop");
    expect(stopped.matchedRules.some((m) => m.rule.action === "stop")).toBe(true);
    expect(stopped.matchedRules.some((m) => m.rule.action === "notify")).toBe(true);
    expect(stopped.matchedRules.some((m) => m.rule.action === "silent")).toBe(true);

    // No rule matches -> continue.
    const noMatch = evaluateAutomationOutputRules({
      rules: [
        { field: "errorCount", op: "gte", value: 10, action: "notify" },
        { field: "errorCount", op: "lt", value: 1, action: "silent" },
        { field: "errorCount", op: "lte", value: 2, action: "silent" },
        { field: "status", op: "notEquals", value: "healthy", action: "notify" },
      ],
      currentOutput: { status: "healthy", errorCount: 5 },
    });
    expect(noMatch.decision).toBe("continue");
    expect(noMatch.matchedRules).toEqual([]);
  });

  it("compares string-list equality structurally for changed and supports in on string-list", () => {
    const unchanged = evaluateAutomationOutputRules({
      rules: [{ field: "tags", op: "changed", action: "notify" }],
      currentOutput: { tags: ["ci", "lint"] },
      previousOutput: { tags: ["ci", "lint"] },
    });
    expect(unchanged.decision).toBe("continue");

    const mutated = evaluateAutomationOutputRules({
      rules: [
        { field: "tags", op: "changed", action: "notify" },
        { field: "tags", op: "in", value: ["blocker", "urgent"], action: "stop" },
      ],
      currentOutput: { tags: ["ci", "urgent"] },
      previousOutput: { tags: ["ci", "lint"] },
    });
    expect(mutated.decision).toBe("stop");
    expect(mutated.matchedRules).toHaveLength(2);
  });

  it("rejects rule sets exceeding AUTOMATION_DAG_MAX_OUTPUT_RULES", () => {
    const tooManyRules: AutomationOutputRule[] = Array.from(
      { length: AUTOMATION_DAG_MAX_OUTPUT_RULES + 1 },
      (_, idx) => ({
        id: `r-${idx}`,
        field: "errorCount",
        op: "gt",
        value: idx,
        action: "notify",
      }),
    );

    expect(() =>
      evaluateAutomationOutputRules({
        rules: tooManyRules,
        currentOutput: { errorCount: 0 },
      }),
    ).toThrow(AutomationDagError);
  });

  it("validates and evaluates in one combined call", () => {
    const combined = validateAndEvaluateAutomationOutput({
      fields: standardFields,
      rules: [{ field: "errorCount", op: "gte", value: 3, action: "notify" }],
      rawOutput: { status: "degraded", errorCount: 3 },
    });
    expect(combined.ok).toBe(true);
    if (!combined.ok) return;
    expect(combined.evaluation.decision).toBe("notify");
  });
});
