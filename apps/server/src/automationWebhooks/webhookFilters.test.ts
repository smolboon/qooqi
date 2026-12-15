import { describe, expect, it } from "vitest";

import {
  AUTOMATION_WEBHOOK_MAX_FILTER_RULES,
  type WebhookJsonPointerFilterRule,
} from "@qooqi/contracts";

import {
  WebhookFilterError,
  evaluateWebhookFilterRule,
  evaluateWebhookFilters,
  parseJsonPointer,
  resolveJsonPointer,
} from "./webhookFilters.ts";

describe("webhookFilters (RFC 6901)", () => {
  it("unescapes ~1 before ~0 per RFC 6901 §4 and resolves nested objects & arrays", () => {
    expect(parseJsonPointer("")).toEqual([]);
    expect(parseJsonPointer("/a~1b/c~0d/~01")).toEqual(["a/b", "c~d", "~1"]);

    const doc = {
      "a/b": { "c~d": { "~1": "exact-match" } },
      items: [{ name: "alpha" }, { name: "beta" }],
      "": "empty-key",
    };

    expect(resolveJsonPointer(doc, "")).toEqual({ found: true, value: doc });
    expect(resolveJsonPointer(doc, "/a~1b/c~0d/~01")).toEqual({
      found: true,
      value: "exact-match",
    });
    expect(resolveJsonPointer(doc, "/items/1/name")).toEqual({ found: true, value: "beta" });
    expect(resolveJsonPointer(doc, "/")).toEqual({ found: true, value: "empty-key" });
    // Leading zero array index is invalid per RFC 6901
    expect(resolveJsonPointer(doc, "/items/01/name")).toEqual({ found: false, value: undefined });
  });

  it("hard-rejects prototype-pollution pointers and never traverses inherited Object.prototype properties", () => {
    const payload = JSON.parse('{"safe":"ok","__proto__":{"polluted":true}}') as Record<
      string,
      unknown
    >;

    for (const malicious of [
      "/__proto__/polluted",
      "/__proto__",
      "/constructor/prototype",
      "/safe/constructor",
      "/nested/prototype/x",
    ]) {
      expect(() => parseJsonPointer(malicious)).toThrow(WebhookFilterError);
      try {
        resolveJsonPointer(payload, malicious);
      } catch (error) {
        expect(error).toBeInstanceOf(WebhookFilterError);
        expect((error as WebhookFilterError).code).toBe("FORBIDDEN_POINTER_SEGMENT");
      }
    }

    // Even harmless-looking Object.prototype method names do not resolve on plain objects.
    expect(resolveJsonPointer({ safe: 1 }, "/toString")).toEqual({
      found: false,
      value: undefined,
    });
    expect(resolveJsonPointer({ safe: 1 }, "/hasOwnProperty")).toEqual({
      found: false,
      value: undefined,
    });
    expect(resolveJsonPointer({ safe: 1 }, "/valueOf")).toEqual({
      found: false,
      value: undefined,
    });
  });

  it("evaluates all 6 operators cleanly with zero eval/regex", () => {
    const doc = {
      action: "opened",
      draft: false,
      ref: "refs/heads/release/v2",
      title: "Fix webhook signing edge case",
      labels: ["security", "backend"],
      count: 3,
      empty: null,
    };

    expect(
      evaluateWebhookFilterRule(doc, { pointer: "/action", operator: "equals", value: "opened" }),
    ).toBe(true);
    expect(
      evaluateWebhookFilterRule(doc, { pointer: "/empty", operator: "equals", value: null }),
    ).toBe(true);
    expect(
      evaluateWebhookFilterRule(doc, { pointer: "/missing", operator: "equals", value: null }),
    ).toBe(false);

    expect(
      evaluateWebhookFilterRule(doc, {
        pointer: "/action",
        operator: "notEquals",
        value: "closed",
      }),
    ).toBe(true);
    expect(
      evaluateWebhookFilterRule(doc, {
        pointer: "/action",
        operator: "notEquals",
        value: "opened",
      }),
    ).toBe(false);
    expect(
      evaluateWebhookFilterRule(doc, {
        pointer: "/missing",
        operator: "notEquals",
        value: "opened",
      }),
    ).toBe(true);

    expect(
      evaluateWebhookFilterRule(doc, {
        pointer: "/action",
        operator: "in",
        values: ["opened", "reopened"],
      }),
    ).toBe(true);
    expect(
      evaluateWebhookFilterRule(doc, { pointer: "/count", operator: "in", values: [1, 2] }),
    ).toBe(false);

    expect(
      evaluateWebhookFilterRule(doc, { pointer: "/draft", operator: "exists", expected: true }),
    ).toBe(true);
    expect(
      evaluateWebhookFilterRule(doc, { pointer: "/missing", operator: "exists", expected: false }),
    ).toBe(true);
    expect(
      evaluateWebhookFilterRule(doc, { pointer: "/missing", operator: "exists", expected: true }),
    ).toBe(false);

    expect(
      evaluateWebhookFilterRule(doc, {
        pointer: "/ref",
        operator: "prefix",
        value: "refs/heads/release/",
      }),
    ).toBe(true);
    expect(
      evaluateWebhookFilterRule(doc, { pointer: "/count", operator: "prefix", value: "3" }),
    ).toBe(false);

    expect(
      evaluateWebhookFilterRule(doc, { pointer: "/title", operator: "contains", value: "signing" }),
    ).toBe(true);
    expect(
      evaluateWebhookFilterRule(doc, {
        pointer: "/labels",
        operator: "contains",
        value: "security",
      }),
    ).toBe(true);
    expect(
      evaluateWebhookFilterRule(doc, { pointer: "/labels", operator: "contains", value: "ui" }),
    ).toBe(false);
  });

  it("supports up to 128 rules and hard-rejects >128 rules", () => {
    const doc = Object.fromEntries(Array.from({ length: 130 }, (_, i) => [`k${i}`, i]));
    const maxRules: WebhookJsonPointerFilterRule[] = Array.from(
      { length: AUTOMATION_WEBHOOK_MAX_FILTER_RULES },
      (_, i) => ({
        pointer: `/k${i}`,
        operator: "equals",
        value: i,
      }),
    );

    const ok = evaluateWebhookFilters(doc, { match: "all", rules: maxRules });
    expect(ok.matched).toBe(true);
    expect(ok.evaluatedRules).toBe(128);

    const overflowRules: WebhookJsonPointerFilterRule[] = [
      ...maxRules,
      { pointer: "/k128", operator: "equals", value: 128 },
    ];
    expect(() => evaluateWebhookFilters(doc, { match: "all", rules: overflowRules })).toThrow(
      WebhookFilterError,
    );
    try {
      evaluateWebhookFilters(doc, overflowRules);
    } catch (error) {
      expect((error as WebhookFilterError).code).toBe("TOO_MANY_FILTER_RULES");
    }
  });

  it("rejects malicious pointers even when earlier rules would match in 'any' mode", () => {
    const rules = [
      { pointer: "/action", operator: "equals", value: "opened" },
      { pointer: "/__proto__/polluted", operator: "exists", expected: true },
    ] as unknown as WebhookJsonPointerFilterRule[];

    expect(() => evaluateWebhookFilters({ action: "opened" }, { match: "any", rules })).toThrow(
      WebhookFilterError,
    );
  });
});
