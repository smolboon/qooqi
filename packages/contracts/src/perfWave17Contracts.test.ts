import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  getAgentAliasNames,
  getAgentMentionAliases,
  getAgentMentionAutocompleteAliases,
  isValidAgentAlias,
  resolveAgentAlias,
} from "./agentMentions";
import { BoundedUtf8String, utf8ByteLength } from "./browserAutomationBounds";
import { BrowserCssSelector, isBrowserCssSelector } from "./browserAutomationCssSelector";
import { BrowserBoundedJson, browserJsonDepth } from "./browserAutomationJson";
import { SaveInboxRecapRequest } from "./inboxRecaps";
import { isToolLifecycleItemType, TOOL_LIFECYCLE_ITEM_TYPES } from "./providerRuntime";

const logBench = (label: string, ms: number) => {
  if (process.env.WAVE17_BENCH === "1") {
    console.log(`[WAVE17_BENCH][contracts] ${label}: ${ms.toFixed(2)}ms`);
  }
};

const makeRecapSlot = (from: string, to: string) => ({
  from,
  to,
  prompts: 2,
  chats: 1,
  turns: 4,
  failedTurns: 0,
  agentWorkMs: 1200,
  tokens: { user: 100, automation: 0, agent: 50 },
});

describe("Wave 17 contracts perf and parity", () => {
  it("utf8ByteLength matches TextEncoder across ASCII, BMP, astral, and lone surrogates", () => {
    const encoder = new TextEncoder();
    const samples = [
      "",
      "hello world",
      "café naïve résumé",
      "日本語のテスト文字列",
      "🚀🔥✨👨‍👩‍👧‍👦",
      "mixed ascii + é + 中 + 🎉 end",
      String.fromCharCode(0xd800),
      String.fromCharCode(0xdfff),
      `a${String.fromCharCode(0xd800)}b${String.fromCharCode(0xdc00)}c`,
      `a${String.fromCharCode(0xd83d, 0xde00)}${String.fromCharCode(0xd83d)}z`,
      "\u0000\u007f\u0080\u07ff\u0800\uffff",
    ];
    for (const sample of samples) {
      expect(utf8ByteLength(sample)).toBe(encoder.encode(sample).byteLength);
    }

    const bounded = Schema.is(BoundedUtf8String(4_096, 1));
    expect(bounded("")).toBe(false);
    expect(bounded("a")).toBe(true);
    expect(bounded("a".repeat(4_096))).toBe(true);
    expect(bounded("a".repeat(4_097))).toBe(false);
    expect(bounded("中".repeat(1_365))).toBe(true);
    expect(bounded("中".repeat(1_366))).toBe(false);

    const payload = "button.primary[data-testid='submit-order'] > span.label ".repeat(10);
    // Warmup
    for (let i = 0; i < 100; i += 1) bounded(payload);
    const t0 = performance.now();
    let count = 0;
    for (let i = 0; i < 20_000; i += 1) {
      if (bounded(payload)) count += 1;
    }
    const elapsed = performance.now() - t0;
    expect(count).toBe(20_000);
    logBench("BoundedUtf8String(20k x 560B)", elapsed);
  });

  it("browserJsonDepth short-circuits deep wide trees and preserves exact depth <= 21", () => {
    const shallow = { a: [1, { b: [2, 3] }], c: "ok" };
    expect(browserJsonDepth(shallow)).toBe(4);
    expect(browserJsonDepth(null)).toBe(0);
    expect(browserJsonDepth("x")).toBe(0);

    // Exact boundary at depth 20 vs depth 21
    let depth20: unknown = 1;
    for (let i = 0; i < 20; i += 1) {
      depth20 = i % 2 === 0 ? [depth20] : { k: depth20 };
    }
    const depth21 = { outer: depth20 };
    expect(browserJsonDepth(depth20)).toBe(20);
    expect(browserJsonDepth(depth21)).toBe(21);
    const isBounded = Schema.is(BrowserBoundedJson);
    expect(isBounded(depth20)).toBe(true);
    expect(isBounded(depth21)).toBe(false);

    // Wide tree with an early deep branch (> 20) followed by huge siblings
    let deepBranch: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 25; i += 1) {
      deepBranch = { nested: deepBranch };
    }
    const wideWithDeepFirst: Record<string, unknown> = {
      first: deepBranch,
      siblings: Array.from({ length: 500 }, (_, i) => ({ id: i, nested: { a: i, b: [1, 2, 3] } })),
    };
    expect(browserJsonDepth(wideWithDeepFirst)).toBeGreaterThan(20);
    expect(isBounded(wideWithDeepFirst)).toBe(false);

    for (let i = 0; i < 20; i += 1) browserJsonDepth(wideWithDeepFirst);
    const t0 = performance.now();
    let exceeded = 0;
    for (let i = 0; i < 2_000; i += 1) {
      if (browserJsonDepth(wideWithDeepFirst) > 20) exceeded += 1;
    }
    const elapsed = performance.now() - t0;
    expect(exceeded).toBe(2_000);
    logBench("browserJsonDepth(2k deep+wide)", elapsed);
  });

  it("isBrowserCssSelector validates complex selectors rapidly without parity regressions", () => {
    const validSelectors = [
      "div.card > ul.items > li:nth-child(2n + 1):not(.disabled) a[data-id='item-42' i]",
      "main section#hero h1.title::before",
      "form input[type=\"email\"][aria-required='true']:focus-visible",
      "table tr:nth-of-type(even of .visible) > td:first-child",
      ".foo\\:bar > #baz\\20 qux",
    ];
    const invalidSelectors = [
      "div >> span",
      "button:has-text('ok')",
      "css=div",
      "/* comment */ div",
      "/regex/i",
      "div\u0007span",
    ];
    for (const s of validSelectors) {
      expect(isBrowserCssSelector(s)).toBe(true);
    }
    for (const s of invalidSelectors) {
      expect(isBrowserCssSelector(s)).toBe(false);
    }
    const isSelector = Schema.is(BrowserCssSelector);
    expect(isSelector(validSelectors[0])).toBe(true);

    for (let i = 0; i < 50; i += 1) {
      for (const s of validSelectors) isBrowserCssSelector(s);
    }
    const t0 = performance.now();
    let ok = 0;
    for (let i = 0; i < 4_000; i += 1) {
      for (const s of validSelectors) {
        if (isBrowserCssSelector(s)) ok += 1;
      }
    }
    const elapsed = performance.now() - t0;
    expect(ok).toBe(4_000 * validSelectors.length);
    logBench("isBrowserCssSelector(20k complex)", elapsed);
  });

  it("SaveInboxRecapRequest validates timezone/day windows accurately and fast", () => {
    const decodeRecap = Schema.decodeUnknownSync(SaveInboxRecapRequest);
    const validPayload = {
      sourceHostId: "11111111-1111-4111-8111-111111111111",
      day: "2026-06-15",
      timezone: "Europe/Amsterdam",
      recap: {
        generatedAt: "2026-06-16T02:00:00.000Z",
        totals: makeRecapSlot("2026-06-15T02:00:00.000Z", "2026-06-16T02:00:00.000Z"),
        slots: [
          makeRecapSlot("2026-06-15T02:00:00.000Z", "2026-06-15T14:00:00.000Z"),
          makeRecapSlot("2026-06-15T14:00:00.000Z", "2026-06-16T02:00:00.000Z"),
        ],
        projects: [],
        models: [],
        unavailableProviders: [],
      },
    };
    expect(decodeRecap(validPayload).timezone).toBe("Europe/Amsterdam");
    expect(() => decodeRecap({ ...validPayload, timezone: "Not/A_Real_Timezone" })).toThrow();
    expect(() => decodeRecap({ ...validPayload, day: "2026-06-16" })).toThrow();

    // Exercise bounded LRU timezone formatter cache across >128 distinct invalid & valid zones
    for (let i = 0; i < 140; i += 1) {
      expect(() => decodeRecap({ ...validPayload, timezone: `Invalid/Zone_${i}` })).toThrow();
    }
    expect(decodeRecap(validPayload).timezone).toBe("Europe/Amsterdam");
    expect(
      decodeRecap({
        ...validPayload,
        timezone: "UTC",
        recap: {
          ...validPayload.recap,
          totals: makeRecapSlot("2026-06-15T04:00:00.000Z", "2026-06-16T04:00:00.000Z"),
          slots: [
            makeRecapSlot("2026-06-15T04:00:00.000Z", "2026-06-15T16:00:00.000Z"),
            makeRecapSlot("2026-06-15T16:00:00.000Z", "2026-06-16T04:00:00.000Z"),
          ],
        },
      }).timezone,
    ).toBe("UTC");

    for (let i = 0; i < 20; i += 1) decodeRecap(validPayload);
    const t0 = performance.now();
    for (let i = 0; i < 1_000; i += 1) {
      decodeRecap(validPayload);
    }
    const elapsed = performance.now() - t0;
    logBench("SaveInboxRecapRequest(1k decodes)", elapsed);
  });

  it("agentMentions & providerRuntime helpers return exact values rapidly", () => {
    const allAliases = getAgentMentionAliases();
    expect(allAliases.length).toBeGreaterThan(0);
    // Caller mutation must not corrupt cached results
    const codexAliases = getAgentMentionAliases("codex");
    const originalLen = codexAliases.length;
    codexAliases.pop();
    expect(getAgentMentionAliases("codex").length).toBe(originalLen);

    const autoAliases = getAgentMentionAutocompleteAliases("codex");
    const autoLen = autoAliases.length;
    autoAliases.pop();
    expect(getAgentMentionAutocompleteAliases("codex").length).toBe(autoLen);

    const names = getAgentAliasNames("claudeAgent");
    const namesLen = names.length;
    names.pop();
    expect(getAgentAliasNames("claudeAgent").length).toBe(namesLen);

    expect(resolveAgentAlias("5.4", "codex")).not.toBeNull();
    expect(resolveAgentAlias("EXPLORE")).not.toBeNull();
    expect(isValidAgentAlias("explore", "claudeAgent")).toBe(true);
    expect(isValidAgentAlias("unknown-xyz")).toBe(false);

    for (const kind of TOOL_LIFECYCLE_ITEM_TYPES) {
      expect(isToolLifecycleItemType(kind)).toBe(true);
    }
    expect(isToolLifecycleItemType("user_message")).toBe(false);

    const t0 = performance.now();
    let hits = 0;
    for (let i = 0; i < 20_000; i += 1) {
      hits += getAgentMentionAliases("codex").length;
      hits += getAgentMentionAliases().length;
      hits += getAgentMentionAutocompleteAliases("codex").length;
      if (resolveAgentAlias("explore")) hits += 1;
      if (isToolLifecycleItemType("mcp_tool_call")) hits += 1;
    }
    const elapsed = performance.now() - t0;
    expect(hits).toBeGreaterThan(0);
    logBench("agentMentions+toolItemType(20k)", elapsed);
  });
});
