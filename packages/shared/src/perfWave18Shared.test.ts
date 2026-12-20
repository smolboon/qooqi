// FILE: perfWave18Shared.test.ts
// Purpose: Deterministic, shuffle-safe parity, ReDoS, leak, and micro-benchmark
//          regression tests for Wave 18 shared runtime & contracts optimizations.
// Layer: Shared runtime & contracts algorithmic and hardening tests

import * as Http from "node:http";
import { performance } from "node:perf_hooks";

import {
  DEFAULT_SERVER_SETTINGS,
  ModelSelection,
  ReliabilityDay,
  TodoDueDate,
  UsageMinute,
  isProviderDriverKind,
  isValidRfc6901JsonPointer,
  unescapeRfc6901Segment,
  type DesignFrame,
  type DesignLayer,
  type EventId,
  type MessageId,
} from "@qooqi/contracts";
import { AnonymousProductRecord } from "@qooqi/contracts/productAnalytics";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createAccountClient } from "./account";
import {
  buildBrowserAnnotationsPromptBlock,
  normalizeBrowserAnnotations,
  type BrowserAnnotationDraft,
} from "./browserAnnotationPrompt";
import {
  sanitizeBrowserAnnotationPageTitle,
  sanitizeBrowserAnnotationUrl,
} from "./browserAnnotations";
import { canonicalizeJson, stableJsonStringify } from "./browserAutomationCatalogue";
import { browserInputErrorCode, makeBrowserAutomationError } from "./browserAutomationErrors";
import { encodeBrowserMcpToolError } from "./browserAutomationMcpError";
import { deriveChromeUserAgent } from "./browserSession";
import { canvasNodeToReact } from "./designCanvasCode";
import {
  designTextEditOperations,
  normalizeDesignTextRuns,
  type DesignTextRun,
} from "./designCanvasText";
import {
  sanitizeDesktopUpdateFailureReason,
  sanitizeDiagnosticError,
} from "./diagnosticsRedaction";
import { createBatchExecutableResolver } from "./executable";
import { parseKeybindingWhenExpression } from "./keybindingRules";
import {
  findMcpConnectorCatalogEntry,
  findMcpConnectorCatalogEntryByUrl,
  findMcpConnectorPreset,
  MCP_CONNECTOR_CATALOG,
} from "./mcpConnectors";
import {
  getClaudeContextWindowSuffix,
  normalizeModelSlug,
  resolveSelectableModel,
  stripClaudeContextWindowSuffix,
  type SelectableModelOption,
} from "./model";
import { NetService } from "./Net";
import { decodeOutboundText, encodeOutboundMultipart, outboundHttp } from "./outboundHttp";
import {
  deriveProviderInstances,
  isProviderKind,
  resolveProviderInstance,
} from "./providerInstances";
import { decodeRemoteResourceReference, remoteResourceRoute } from "./remoteResources";
import { derivePendingThreadRequestIds } from "./threadSummary";
import { classifyUserError, encodeErrorRefCarrier } from "./userErrors";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function measureMedianMs(fn: () => void, warmup = 1, runs = 5): number {
  for (let i = 0; i < warmup; i += 1) fn();
  const samples: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)]!;
}

async function measureMedianAsyncMs(
  fn: () => Promise<void>,
  warmup = 1,
  runs = 5,
): Promise<number> {
  for (let i = 0; i < warmup; i += 1) await fn();
  const samples: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    const start = performance.now();
    await fn();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)]!;
}

function logBench(label: string, ms: number): void {
  if (process.env.WAVE18_BENCH === "1") {
    console.log(`[WAVE18_BENCH][shared] ${label}: ${ms.toFixed(3)}ms`);
  }
}

describe("Wave 18 contracts & shared hot paths", () => {
  it("contracts: UsageMinute, calendar-day schemas, RFC 6901 pointer, ModelSelection, isProviderDriverKind", () => {
    const isUsageMinute = Schema.is(UsageMinute);
    const isTodoDueDate = Schema.is(TodoDueDate);
    const isReliabilityDay = Schema.is(ReliabilityDay);
    const isAnonRecord = Schema.is(AnonymousProductRecord);
    const decodeModelSelection = Schema.decodeUnknownSync(ModelSelection);

    // Exhaustive calendar parity edge cases
    const validDays = [
      "2024-02-29",
      "2000-02-29",
      "2026-01-31",
      "2026-04-30",
      "2026-12-31",
      "0100-01-01",
      "9999-12-31",
    ];
    const invalidDays = [
      "2025-02-29",
      "2100-02-29",
      "1900-02-29",
      "2026-00-10",
      "2026-13-01",
      "2026-04-31",
      "2026-02-30",
      "2026-06-00",
    ];
    for (const day of validDays) {
      expect(isTodoDueDate(day)).toBe(true);
      expect(isReliabilityDay(day)).toBe(true);
      expect(isUsageMinute(`${day}T23:59:00Z`)).toBe(true);
      expect(isUsageMinute(`${day}T00:00:00.000Z`)).toBe(true);
      expect(
        isAnonRecord({
          id: "11111111-1111-4111-8111-111111111111",
          ts: day,
          event: "app.crash",
          channel: "stable",
        }),
      ).toBe(true);
    }
    for (const day of invalidDays) {
      expect(isTodoDueDate(day)).toBe(false);
      expect(isReliabilityDay(day)).toBe(false);
      expect(isUsageMinute(`${day}T12:00:00Z`)).toBe(false);
      expect(
        isAnonRecord({
          id: "11111111-1111-4111-8111-111111111111",
          ts: day,
          event: "app.crash",
          channel: "stable",
        }),
      ).toBe(false);
    }
    expect(isUsageMinute("2026-06-15T24:00:00Z")).toBe(false);
    expect(isUsageMinute("2026-06-15T12:60:00Z")).toBe(false);
    // Date.UTC(50, 0, 1) maps 00..99 to 1900..1999 in TodoDueDate whereas ISO parsing preserves 0050
    expect(isTodoDueDate("0050-01-01")).toBe(false);
    expect(isReliabilityDay("0050-01-01")).toBe(true);
    expect(isUsageMinute("0050-01-01T00:00:00Z")).toBe(true);

    // RFC 6901 pointer edge cases
    expect(isValidRfc6901JsonPointer("")).toBe(true);
    expect(isValidRfc6901JsonPointer("/data/event/type")).toBe(true);
    expect(isValidRfc6901JsonPointer("/a~1b/c~0d/e~01f")).toBe(true);
    expect(unescapeRfc6901Segment("plain")).toBe("plain");
    expect(unescapeRfc6901Segment("a~1b~0c~01d")).toBe("a/b~c~1d");
    expect(isValidRfc6901JsonPointer("no-leading-slash")).toBe(false);
    expect(isValidRfc6901JsonPointer("/bad~2escape")).toBe(false);
    expect(isValidRfc6901JsonPointer("/trailing~")).toBe(false);
    expect(isValidRfc6901JsonPointer("/data/__proto__/pollute")).toBe(false);
    expect(isValidRfc6901JsonPointer("/data/constructor")).toBe(false);
    expect(isValidRfc6901JsonPointer("/data/prototype")).toBe(false);
    expect(isValidRfc6901JsonPointer("/a\x00b")).toBe(false);

    // ProviderDriverKind & ModelSelection
    expect(isProviderDriverKind("codex")).toBe(true);
    expect(isProviderDriverKind("claudeAgent")).toBe(true);
    expect(isProviderDriverKind("  codex")).toBe(false);
    expect(isProviderDriverKind("123bad")).toBe(false);
    expect(isProviderDriverKind("a".repeat(65))).toBe(false);
    expect(isProviderDriverKind(42)).toBe(false);

    const decoded = decodeModelSelection({
      provider: "claudeAgent",
      instanceId: "claudeAgent",
      model: "claude-sonnet-4-6",
    });
    expect(decoded.provider).toBe("claudeAgent");

    const usageMinutes = Array.from({ length: 500 }, (_, i) => {
      const hour = String(Math.floor(i / 60)).padStart(2, "0");
      const min = String(i % 60).padStart(2, "0");
      return `2026-08-11T${hour}:${min}:00Z`;
    });
    const usageMs = measureMedianMs(() => {
      let ok = 0;
      for (let r = 0; r < 40; r += 1) {
        for (let i = 0; i < usageMinutes.length; i += 1) {
          if (isUsageMinute(usageMinutes[i]!)) ok += 1;
        }
      }
      expect(ok).toBe(20_000);
    });
    logBench("contracts.UsageMinute(20k)", usageMs);

    const daysMs = measureMedianMs(() => {
      let ok = 0;
      for (let i = 0; i < 20_000; i += 1) {
        if (isTodoDueDate("2026-06-15") && isReliabilityDay("2026-06-15")) ok += 1;
      }
      expect(ok).toBe(20_000);
    });
    logBench("contracts.CalendarDay(40k)", daysMs);

    const pointers = [
      "/repository/full_name",
      "/pull_request/head/ref",
      "/data/items/0/a~1b",
      "/issue/labels/0/name",
      "/workflow_run/conclusion",
    ];
    const pointerMs = measureMedianMs(() => {
      let ok = 0;
      for (let r = 0; r < 4_000; r += 1) {
        for (let i = 0; i < pointers.length; i += 1) {
          if (isValidRfc6901JsonPointer(pointers[i]!)) ok += 1;
        }
      }
      expect(ok).toBe(20_000);
    });
    logBench("contracts.isValidRfc6901JsonPointer(20k)", pointerMs);

    const driverKindMs = measureMedianMs(() => {
      let ok = 0;
      for (let i = 0; i < 50_000; i += 1) {
        if (isProviderDriverKind("claudeAgent")) ok += 1;
      }
      expect(ok).toBe(50_000);
    });
    logBench("contracts.isProviderDriverKind(50k)", driverKindMs);

    const modelSelMs = measureMedianMs(() => {
      let ok = 0;
      for (let i = 0; i < 5_000; i += 1) {
        if (
          decodeModelSelection({
            provider: "claudeAgent",
            instanceId: "claudeAgent",
            model: "claude-sonnet-4-6",
          }).provider === "claudeAgent"
        ) {
          ok += 1;
        }
      }
      expect(ok).toBe(5_000);
    });
    logBench("contracts.ModelSelection.decode(5k)", modelSelMs);
  });

  it("shared: hoisted Schema guards/decoders across providerInstances, browserAutomation*, diagnosticsRedaction, remoteResources, account", async () => {
    // providerInstances
    expect(isProviderKind("codex")).toBe(true);
    expect(isProviderKind("claudeAgent")).toBe(true);
    expect(isProviderKind("custom")).toBe(false);
    expect(isProviderKind(null)).toBe(false);
    const resolved = resolveProviderInstance(DEFAULT_SERVER_SETTINGS, { provider: "claudeAgent" });
    expect(resolved?.driver).toBe("claudeAgent");

    const providerKindMs = measureMedianMs(() => {
      let ok = 0;
      for (let i = 0; i < 50_000; i += 1) {
        if (isProviderKind("claudeAgent")) ok += 1;
      }
      expect(ok).toBe(50_000);
    });
    logBench("shared.isProviderKind(50k)", providerKindMs);

    const deriveInstancesMs = measureMedianMs(() => {
      let count = 0;
      for (let i = 0; i < 2_000; i += 1) {
        count += deriveProviderInstances(DEFAULT_SERVER_SETTINGS).length;
      }
      expect(count).toBeGreaterThan(0);
    });
    logBench("shared.deriveProviderInstances(2k)", deriveInstancesMs);

    const resolveInstanceMs = measureMedianMs(() => {
      let hits = 0;
      for (let i = 0; i < 2_000; i += 1) {
        if (resolveProviderInstance(DEFAULT_SERVER_SETTINGS, { provider: "claudeAgent" })) {
          hits += 1;
        }
      }
      expect(hits).toBe(2_000);
    });
    logBench("shared.resolveProviderInstance(2k)", resolveInstanceMs);

    // browserAutomationErrors + browserAutomationMcpError
    const browserErrMs = measureMedianMs(() => {
      let count = 0;
      for (let i = 0; i < 2_000; i += 1) {
        browserInputErrorCode({ timeoutMs: 5_000 });
        const err = makeBrowserAutomationError({ code: "BrowserInvalidTimeout" });
        const res = encodeBrowserMcpToolError(err);
        if (res.isError) count += 1;
      }
      expect(count).toBe(2_000);
    });
    logBench("shared.browserAutomationErrors+McpEncode(2k)", browserErrMs);

    // diagnosticsRedaction
    const diagMs = measureMedianMs(() => {
      let count = 0;
      for (let i = 0; i < 5_000; i += 1) {
        if (sanitizeDesktopUpdateFailureReason("timeout") === "timeout") count += 1;
        const sanitized = sanitizeDiagnosticError({
          source: "main",
          message: "Handled issue: git.request.failed (timeout)",
          stack: "durationMs=150",
        });
        if (sanitized.stack === "durationMs=150") count += 1;
      }
      expect(count).toBe(10_000);
    });
    logBench("shared.diagnosticsRedaction.schemaChecks(5k)", diagMs);

    // remoteResources
    const encodedRef = JSON.stringify({
      environmentId: "env-local",
      resource: { kind: "attachment", attachmentId: "att-123" },
    });
    expect(remoteResourceRoute({ kind: "attachment", attachmentId: "att-123" }).path).toBe(
      "/attachments/att-123",
    );
    const remoteResMs = measureMedianMs(() => {
      let count = 0;
      for (let i = 0; i < 5_000; i += 1) {
        const ref = decodeRemoteResourceReference(encodedRef);
        if (remoteResourceRoute(ref.resource).path === "/attachments/att-123") count += 1;
      }
      expect(count).toBe(5_000);
    });
    logBench("shared.decodeRemoteResourceReference(5k)", remoteResMs);

    // account client cached schema decoder + error decoding
    const okPayload = JSON.stringify({
      version: "2.1.0",
      authMode: "workos",
      remoteBillingEnforced: false,
      clientId: "client_test",
      workosApiUrl: "https://api.workos.com",
    });
    const errPayload = JSON.stringify({ error: "unauthorized", message: "expired" });
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/v1/instance")) {
        return new Response(okPayload, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(errPayload, {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    };
    const client = createAccountClient({ baseUrl: "https://example.invalid", fetch: mockFetch });
    const accountMs = await measureMedianAsyncMs(async () => {
      for (let i = 0; i < 300; i += 1) {
        const info = await client.instance();
        expect(info.version).toBe("2.1.0");
      }
      for (let i = 0; i < 100; i += 1) {
        await client.me("tok").catch(() => undefined);
      }
    });
    logBench("shared.accountClient.instance+err(400)", accountMs);
  });

  it("shared: O(N^2) eliminations in threadSummary, designCanvasCode, designCanvasText, keybindingRules", () => {
    // 1. threadSummary: 1500 open approval requests + 1500 resolves
    const activities: Array<
      Parameters<typeof derivePendingThreadRequestIds>[0]["activities"][number]
    > = [];
    for (let i = 0; i < 1_500; i += 1) {
      activities.push({
        id: `act-req-${i}` as EventId,
        createdAt: "2026-06-15T10:00:00.000Z",
        kind: "approval.requested",
        sequence: i + 1,
        payload: {
          requestId: `req-${i}`,
          requestKind: "command",
          lifecycleGeneration: "gen-1",
        },
      });
    }
    for (let i = 0; i < 1_200; i += 1) {
      activities.push({
        id: `act-res-${i}` as EventId,
        createdAt: "2026-06-15T10:01:00.000Z",
        kind: "approval.resolved",
        sequence: 1_500 + i + 1,
        payload: { requestId: `req-${i}` },
      });
    }
    const threadSummaryResult = derivePendingThreadRequestIds({ activities });
    expect(threadSummaryResult.approvalRequestIds.length).toBe(300);
    expect(threadSummaryResult.approvalRequestIds[0]).toBe("req-1200");
    expect(threadSummaryResult.approvalRequestIds[299]).toBe("req-1499");

    const threadSummaryMs = measureMedianMs(() => {
      const res = derivePendingThreadRequestIds({ activities });
      expect(res.approvalRequestIds.length).toBe(300);
    });
    logBench("shared.derivePendingThreadRequestIds(2700 acts)", threadSummaryMs);

    // 2. designCanvasCode: element with 80 CSS properties exported in CSS and Tailwind flavors
    const cssProps = [
      "display: flex",
      "flex-direction: column",
      "align-items: center",
      "justify-content: space-between",
      "gap: 12px",
      "padding: 16px",
      "margin: 8px",
      "width: 320px",
      "height: 240px",
      "color: #111111",
      "background-color: #ffffff",
      "border-radius: 8px",
      "font-size: 14px",
      "font-weight: 600",
      "line-height: 20px",
      "letter-spacing: 0.02em",
      "opacity: 0.95",
      "z-index: 10",
      ...Array.from({ length: 65 }, (_, i) => `--custom-token-${i}: ${i}px`),
    ].join("; ");
    const nodes: DesignLayer[] = [];
    const roots: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      const elId = `el-${i}`;
      const txtId = `txt-${i}`;
      roots.push(elId);
      nodes.push(
        {
          id: elId,
          type: "element",
          tag: "div",
          attributes: { style: cssProps },
          children: [txtId],
        },
        { id: txtId, type: "text", text: `Card ${i}` },
      );
    }
    const frame: Pick<DesignFrame, "width" | "height" | "style" | "layers"> = {
      width: 1280,
      height: 800,
      style: "background-color: #fafafa",
      layers: { roots, nodes },
    };
    const date = new Date("2026-06-15T00:00:00Z");
    const canvasCodeMs = measureMedianMs(() => {
      const outCss = canvasNodeToReact({
        frame,
        layerId: null,
        flavor: "css",
        title: "Bench",
        date,
      });
      const outTw = canvasNodeToReact({
        frame,
        layerId: null,
        flavor: "tailwind",
        title: "Bench",
        date,
      });
      expect(outCss).toContain("Card 29");
      expect(outTw).toContain("Card 29");
    });
    logBench("shared.canvasNodeToReact(30x83props css+tw)", canvasCodeMs);

    // 3. designCanvasText: 300 runs in normalizeDesignTextRuns + designTextEditOperations
    const textNodes = new Map<string, DesignLayer>();
    const childIds: string[] = [];
    const desiredRuns: DesignTextRun[] = [];
    for (let i = 0; i < 300; i += 1) {
      const textId = `t-${i}`;
      const spanId = `s-${i}`;
      const spanTextId = `st-${i}`;
      childIds.push(textId, spanId);
      textNodes.set(textId, { id: textId, type: "text", text: `plain-${i} ` });
      textNodes.set(spanId, {
        id: spanId,
        type: "element",
        tag: "span",
        attributes: { style: "font-weight:700;color:#111" },
        children: [spanTextId],
      });
      textNodes.set(spanTextId, { id: spanTextId, type: "text", text: `bold-${i}` });
      desiredRuns.push(
        { text: `updated-${i} `, style: "" },
        { text: `bold-${i}`, style: "font-weight:700;color:#222", source: spanId },
      );
    }
    textNodes.set("container", {
      id: "container",
      type: "element",
      tag: "p",
      attributes: {},
      children: childIds,
    });
    let seq = 0;
    const designTextMs = measureMedianMs(() => {
      const norm = normalizeDesignTextRuns(desiredRuns);
      expect(norm.length).toBe(600);
      const ops = designTextEditOperations(textNodes, "container", desiredRuns, () => `n-${++seq}`);
      expect(ops && ops.length).toBeGreaterThan(0);
    });
    logBench("shared.designCanvasText(600 runs)", designTextMs);

    // 4. keybindingRules: long `when` expression
    const longWhen = Array.from(
      { length: 120 },
      (_, i) => `panel_${i}.focused && !modal_${i}`,
    ).join(" || ");
    const whenMs = measureMedianMs(() => {
      for (let i = 0; i < 200; i += 1) {
        const ast = parseKeybindingWhenExpression(longWhen);
        expect(ast?.type).toBe("or");
      }
    });
    logBench("shared.parseKeybindingWhenExpression(200x240tok)", whenMs);
  });

  it("shared: mcpConnectors, model, browserAutomationCatalogue, browserSession, browserAnnotationPrompt, userErrors ReDoS, executable", async () => {
    // mcpConnectors O(1) lookup
    const lastEntry = MCP_CONNECTOR_CATALOG.connectors.at(-1)!;
    const lastRemote = MCP_CONNECTOR_CATALOG.connectors.findLast(
      (entry) => entry.transport.kind === "remote-http",
    )!;
    const lastRemoteUrl =
      lastRemote.transport.kind === "remote-http" ? lastRemote.transport.url : "";
    const mcpMs = measureMedianMs(() => {
      let hits = 0;
      for (let i = 0; i < 20_000; i += 1) {
        if (findMcpConnectorPreset("huggingface")) hits += 1;
        if (findMcpConnectorCatalogEntry(lastEntry.id)) hits += 1;
        if (findMcpConnectorCatalogEntryByUrl(lastRemoteUrl)) hits += 1;
      }
      expect(hits).toBe(60_000);
    });
    logBench("shared.mcpConnectors.lookup(60k)", mcpMs);

    // model.ts normalizeModelSlug + resolveSelectableModel
    const options: SelectableModelOption[] = Array.from({ length: 60 }, (_, i) => ({
      slug: `provider/model-${i}`,
      name: `Model Display ${i}`,
      aliases: [`alias-${i}`],
    }));
    const modelMs = measureMedianMs(() => {
      let hits = 0;
      for (let i = 0; i < 10_000; i += 1) {
        if (normalizeModelSlug("claude-sonnet-4-6", "claudeAgent")) hits += 1;
        if (resolveSelectableModel("opencode", "Model Display 55", options)) hits += 1;
      }
      expect(hits).toBe(20_000);
    });
    logBench("shared.model.normalize+resolve(20k)", modelMs);

    // stableJsonStringify
    const sampleObj = {
      z: 1,
      m: { d: true, a: [1, 2, { y: "hello", b: null }] },
      a: "first",
      c: { k3: 3, k1: 1, k2: 2 },
    };
    const stableJsonMs = measureMedianMs(() => {
      let len = 0;
      for (let i = 0; i < 10_000; i += 1) {
        len += stableJsonStringify(sampleObj).length;
      }
      expect(len).toBeGreaterThan(0);
    });
    logBench("shared.stableJsonStringify(10k)", stableJsonMs);

    // browserSession deriveChromeUserAgent
    const baseUa =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Qooqi/2.1.0 Chrome/134.0.0.0 Electron/35.0.0 Safari/537.36";
    const uaMs = measureMedianMs(() => {
      let len = 0;
      for (let i = 0; i < 10_000; i += 1) {
        len += deriveChromeUserAgent(baseUa, ["Qooqi", "QooqiRemote"]).length;
      }
      expect(len).toBeGreaterThan(0);
    });
    logBench("shared.deriveChromeUserAgent(10k)", uaMs);

    // browserAnnotationPrompt
    const rawAnnotations: BrowserAnnotationDraft[] = Array.from({ length: 32 }, (_, i) => ({
      id: `ann-${i}`,
      ordinal: 1,
      tabId: "tab-1",
      source: { url: "https://example.com/dashboard", pageTitle: "Dashboard" },
      selector: `button.item-${i}`,
      tagName: "button",
      role: "button",
      name: `Item ${i}`,
      text: `Click item ${i}`,
      fingerprint: `fp-${i}`,
      comment: `Fix spacing on <item ${i}> & align`,
      capturedAt: "2026-06-15T10:00:00Z",
    }));
    const annMs = measureMedianMs(() => {
      let len = 0;
      for (let i = 0; i < 500; i += 1) {
        const norm = normalizeBrowserAnnotations(rawAnnotations);
        expect(norm.length).toBe(32);
        len += buildBrowserAnnotationsPromptBlock(norm, "msg-1" as MessageId).length;
      }
      expect(len).toBeGreaterThan(0);
    });
    logBench("shared.browserAnnotationPrompt(500x32)", annMs);

    // userErrors ReDoS check (pathological inputs must complete in linear time)
    expect(classifyUserError(new Error("OAuth token has expired")).code).toBe("AUTH_EXPIRED");
    expect(classifyUserError(new Error("OAuth token\nexpired")).code).toBe("INTERNAL_ERROR");
    expect(classifyUserError({ code: "toString", message: "boom" }).code).toBe("INTERNAL_ERROR");
    expect(
      encodeErrorRefCarrier("ref_pem", "prefix -----BEGIN RSA PRIVATE KEY-----\nabc"),
    ).not.toContain("PRIVATE KEY");

    const adversarialOauth = new Error(`${"oauth ".repeat(12_000)}failure`);
    const adversarialPem = `${"-----BEGIN ".repeat(4_000)}tail`;
    const userErrMs = measureMedianMs(() => {
      const classified = classifyUserError(adversarialOauth, { refId: "ref_bench" });
      expect(classified.code).toBe("INTERNAL_ERROR");
      const encoded = encodeErrorRefCarrier("ref_bench", adversarialPem);
      expect(encoded.startsWith("Error[ref:ref_bench]:")).toBe(true);
    });
    expect(userErrMs).toBeLessThan(1_000);
    logBench("shared.userErrors.adversarial(72KB+44KB)", userErrMs);

    // model.ts Claude context suffix parity edge cases
    expect(getClaudeContextWindowSuffix("claude-sonnet-4-6")).toBeNull();
    expect(getClaudeContextWindowSuffix("claude-sonnet-4-6[1M]")).toBe("1m");
    expect(getClaudeContextWindowSuffix("foo[a[b]")).toBe("a[b");
    expect(getClaudeContextWindowSuffix("foo[]")).toBeNull();
    expect(stripClaudeContextWindowSuffix("claude-sonnet-4-6[1m]")).toBe("claude-sonnet-4-6");
    expect(stripClaudeContextWindowSuffix("claude-sonnet-4-6")).toBe("claude-sonnet-4-6");

    // stableJsonStringify / canonicalizeJson edge cases (array-index keys + __proto__)
    const numericKeyObj = { "10": 1, "2": 2, a: 3, "01": 4 };
    expect(stableJsonStringify(numericKeyObj)).toBe(
      JSON.stringify(canonicalizeJson(numericKeyObj)),
    );
    const protoObj = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(protoObj, "__proto__", {
      value: { safe: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    protoObj.alpha = 1;
    expect(stableJsonStringify(protoObj)).toBe('{"__proto__":{"safe":true},"alpha":1}');
    expect(JSON.stringify(canonicalizeJson(protoObj))).toBe(
      '{"__proto__":{"safe":true},"alpha":1}',
    );
    expect(() => stableJsonStringify(Number.NaN)).toThrow("Canonical JSON numbers must be finite");
    expect(() => stableJsonStringify(new Date())).toThrow(
      "Canonical JSON objects must be plain objects",
    );

    // browserAnnotations parity checks
    expect(sanitizeBrowserAnnotationUrl("https://example.com/dashboard?tab=overview")).toBe(
      "https://example.com/dashboard?tab=overview",
    );
    expect(sanitizeBrowserAnnotationUrl("https://example.com/dashboard?")).toBe(
      "https://example.com/dashboard",
    );
    expect(sanitizeBrowserAnnotationUrl("https://example.com/dashboard#")).toBe(
      "https://example.com/dashboard",
    );
    expect(
      sanitizeBrowserAnnotationUrl("https://example.com/users/alice@example.com?token=abc"),
    ).toBe("https://example.com/users/REDACTED");
    expect(sanitizeBrowserAnnotationPageTitle("Dashboard Overview")).toBe("Dashboard Overview");
    expect(sanitizeBrowserAnnotationPageTitle("Account user@example.com")).toBe("");
    expect(sanitizeBrowserAnnotationPageTitle("Session 550e8400-e29b-41d4-a716-446655440000")).toBe(
      "",
    );

    // executable createBatchExecutableResolver
    const fakePath = Array.from({ length: 40 }, (_, i) => `/nonexistent-wave18-dir-${i}`).join(":");
    const resolver = createBatchExecutableResolver({
      platform: "darwin",
      env: { PATH: fakePath },
    });
    const execMs = await measureMedianAsyncMs(async () => {
      for (let i = 0; i < 50; i += 1) {
        expect(await resolver(`missing-tool-${i}`)).toBeNull();
      }
    });
    logBench("shared.createBatchExecutableResolver(50x40PATH)", execMs);
  });

  it("shared: NetService.reserveLoopbackPort and outboundHttp multi-chunk + abort listener cleanup", async () => {
    const port = await Effect.runPromise(
      Effect.gen(function* () {
        const net = yield* NetService;
        return yield* net.reserveLoopbackPort("127.0.0.1");
      }).pipe(Effect.provide(NetService.layer)),
    );
    expect(port).toBeGreaterThan(0);

    const multipart = encodeOutboundMultipart(
      [
        { name: "meta", body: "hello" },
        {
          name: "file",
          filename: "test.txt",
          contentType: "text/plain",
          body: new Uint8Array([65, 66]),
        },
      ],
      { maxBytes: 4096 },
    );
    expect(multipart.contentType).toMatch(/^multipart\/form-data; boundary=Qooqi-/);
    expect(new TextDecoder().decode(multipart.body)).toContain("AB\r\n");

    const server = Http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("chunk-one-");
      res.write(Buffer.from("chunk-two-"));
      res.end("chunk-three");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected TCP address");
      }
      const origin = `http://localhost:${address.port}`;
      const addSpy = vi.spyOn(AbortSignal.prototype, "addEventListener");
      const removeSpy = vi.spyOn(AbortSignal.prototype, "removeEventListener");
      const response = await outboundHttp.request({
        url: `${origin}/chunks`,
        policy: {
          service: "wave18-test",
          allowedOrigins: [origin],
          timeoutMs: 5_000,
          maxRequestBytes: 1024,
          maxResponseBytes: 1024,
          maxRedirects: 0,
          maxConcurrent: 4,
          maxQueued: 4,
          requirePublicAddress: false,
          allowLoopbackHttp: true,
        },
      });
      expect(response.status).toBe(200);
      expect(decodeOutboundText(response)).toBe("chunk-one-chunk-two-chunk-three");
      // DNS lookup attached an abort listener and removed it in finally.
      const dnsAddCalls = addSpy.mock.calls.filter(([event]) => event === "abort").length;
      const dnsRemoveCalls = removeSpy.mock.calls.filter(([event]) => event === "abort").length;
      expect(dnsRemoveCalls).toBeGreaterThanOrEqual(dnsAddCalls);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
