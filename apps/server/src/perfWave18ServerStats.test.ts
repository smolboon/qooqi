// FILE: perfWave18ServerStats.test.ts
// Purpose: Wave 18 Track 5 regression tests, security hardening checks, and Node/V8
//          microbenchmarks for server root stats, pricing, archive, error bridge,
//          preview grants, transcripts, thumbnails, supervisor, lifecycle, and RPCs.
// Layer: Server performance & hardening tests

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { HOST_USAGE_DIRECTORY, HOST_USAGE_POLICY_FILE } from "@qooqi/shared/hostUsage";
import { WS_METHODS, WsRpcError } from "@qooqi/contracts";
import { Effect, Exit, Fiber, Layer, Option, Scope, ServiceMap, Stream } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { writeAccountCredentials, type StoredAccountFile } from "./accountAuth.ts";
import { ServerConfig } from "./config.ts";
import { superviseHostConnectivity } from "./hostConnectivitySupervisor.ts";
import { writeHostUsageSnapshots } from "./hostUsageSnapshot.ts";
import { makeKeepAwake, type KeepAwakeRuntime } from "./keepAwake.ts";
import { createLocalPreviewGrant, resolveLocalPreviewGrantRealPath } from "./localImageFiles.ts";
import {
  managedAttachmentThumbnailPath,
  readManagedAttachmentThumbnail,
} from "./managedAttachmentThumbnails.ts";
import { OrchestrationEngineService } from "./orchestration/Services/OrchestrationEngine.ts";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite.ts";
import { aggregateProfileSkillUsageRows } from "./profileStats.ts";
import {
  aggregateThreadTokenRows,
  aggregateThreadTurnSnapshotRows,
} from "./profileStatsArchive.ts";
import {
  ProviderFailoverService,
  type ProviderFailoverServiceShape,
} from "./providerFailover/Services/ProviderFailoverService.ts";
import { buildRecap, resolveRecapRanges } from "./recapStats.ts";
import { clearRegisteredSecrets, registerSecretValue } from "./secrets/runtimeSecretRedaction.ts";
import { makeServerProviderLayer, makeServerRuntimeServicesLayer } from "./serverLayers.ts";
import { ServerLifecycleEvents, ServerLifecycleEventsLive } from "./serverLifecycleEvents.ts";
import { ServerSettingsService } from "./serverSettings.ts";
import {
  bridgeServerUserError,
  scrubOutgoingRpcErrorMessage,
  scrubServerErrorMessage,
} from "./serverUserErrorBridge.ts";
import { makeTranscriptUsageReader } from "./transcriptUsage.ts";
import {
  initialCodexTranscriptState,
  parseClaudeTranscriptLine,
  parseCodexTranscriptLine,
  parseIsoTimestampMs,
  type TranscriptRecord,
} from "./transcriptUsageParsers.ts";
import {
  buildTranscriptRows,
  buildUsageAnalytics,
  replaceAntigravityRows,
  type ProjectRoot,
} from "./usageAnalyticsStats.ts";
import { lookupRate, makeUsagePricingSource, parseRateTable } from "./usagePricing.ts";
import { CurrentWsSessionRole } from "./wsConnectionSessions.ts";
import { makeVoiceAndVaultsRpcHandlers } from "./wsVoiceAndVaultsRpc.ts";

function measureMedianMs(fn: () => void, warmup = 2, runs = 7): number {
  for (let i = 0; i < warmup; i += 1) fn();
  const times: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    const start = performance.now();
    fn();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)]!;
}

function makeMinimalPng(width = 16, height = 16): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

const cleanups: Array<() => void | Promise<void>> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

beforeEach(() => {
  clearRegisteredSecrets();
});

afterEach(async () => {
  clearRegisteredSecrets();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

describe("Wave 18 Track 5 Node/V8 benchmarks", () => {
  it("measures server root stats, pricing, error bridge, and preview grant hot paths", async () => {
    const litellmDoc: Record<string, Record<string, unknown>> = {};
    const providers = [
      "openai",
      "anthropic",
      "azure",
      "vertex_ai",
      "bedrock",
      "openrouter",
      "gemini",
    ];
    for (let i = 0; i < 3_000; i += 1) {
      const prov = providers[i % providers.length]!;
      const baseName = i < 800 ? `shared-model-${i % 200}` : `model-${i}`;
      const key = i % 3 === 0 ? baseName : `${prov}/${baseName}`;
      const entry: Record<string, unknown> = {
        input_cost_per_token: 1e-6 + (i % 5) * 1e-7,
        output_cost_per_token: 5e-6 + (i % 5) * 1e-7,
        cache_read_input_token_cost: 1e-7,
        max_tokens: 8192,
        max_input_tokens: 128000,
        max_output_tokens: 16384,
        litellm_provider: prov,
        mode: "chat",
        supports_function_calling: true,
        supports_parallel_function_calling: true,
        supports_vision: true,
        supports_prompt_caching: true,
        supports_response_schema: true,
        supports_system_messages: true,
        supports_tool_choice: true,
        deprecation_date: null,
        source: "https://example.com",
      };
      if (i % 20 === 0) {
        entry.input_cost_per_token_above_200k_tokens = 3e-6;
        entry.output_cost_per_token_above_200k_tokens = 1.5e-5;
      }
      litellmDoc[key] = entry;
    }

    const parseRateMs = measureMedianMs(() => {
      parseRateTable(litellmDoc);
    });
    const table = parseRateTable(litellmDoc);
    const lookupModels = [
      "shared-model-10",
      "shared-model-10-20260301",
      "shared-model-10[1m]",
      "gemini-3-flash-preview",
      "model-1234",
      "model-1234-20260501",
      "unknown-xyz",
      "<synthetic>",
    ];
    let matchedRates = 0;
    const lookupRateMs = measureMedianMs(() => {
      matchedRates = 0;
      for (let i = 0; i < 40_000; i += 1) {
        if (lookupRate(table, lookupModels[i & 7]!) !== null) matchedRates += 1;
      }
    });

    const tokenActivityRows = Array.from({ length: 20_000 }, (_, i) => ({
      totalProcessedTokens: i % 10 === 0 ? null : (i + 1) * 100,
      usedTokens: (i + 1) * 50,
      provider: i % 5 === 0 ? "claudeAgent" : "codex",
      instanceId: i % 5 === 0 ? "claudeAgent" : "codex",
      model: i % 2 === 0 ? "gpt-5-codex" : "claude-sonnet-4-5",
      counterProvider: i % 5 === 0 ? "claudeAgent" : "codex",
      usageSessionId: `sess-${i % 4}`,
      dispatchOrigin: "user",
      createdAt: `2026-09-30T${String(Math.floor(i / 1000) % 24).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`,
    }));
    const archiveTokensMs = measureMedianMs(() => {
      aggregateThreadTokenRows(tokenActivityRows, {
        provider: "codex",
        instanceId: "codex",
        model: "gpt-5-codex",
      });
    });

    const turnEvents = Array.from({ length: 5_000 }, (_, i) => ({
      payloadJson:
        i % 5 === 0
          ? JSON.stringify({
              threadId: "th-1",
              messageId: `m-${i}`,
              modelSelection: {
                provider: "codex",
                model: "gpt-5-codex",
                options: [
                  { id: "foo", value: "bar" },
                  { id: "reasoningEffort", value: "high" },
                ],
              },
              text: "x".repeat(400),
            })
          : JSON.stringify({ threadId: "th-1", messageId: `m-${i}`, text: "x".repeat(400) }),
    }));
    const archiveTurnsMs = measureMedianMs(() => {
      aggregateThreadTurnSnapshotRows(turnEvents, '{"provider":"codex","model":"gpt-5-codex"}');
    });

    const projectRoots: ProjectRoot[] = Array.from({ length: 120 }, (_, i) => ({
      path: `/Users/dev/workspaces/org-${i % 10}/project-${i}`,
      project:
        i % 15 === 0
          ? null
          : { projectId: `proj-${i}`, title: `Project ${String(120 - i).padStart(3, "0")}` },
    }));
    const baseMs = Date.parse("2026-09-30T00:00:00.000Z");
    const files: TranscriptRecord[][] = Array.from({ length: 40 }, (_, f) =>
      Array.from({ length: 1_000 }, (_, r) => ({
        kind: "usage",
        provider: f % 2 === 0 ? "codex" : "claudeAgent",
        timestampMs: baseMs + ((f * 1000 + r) % 86_400) * 1000,
        model: f % 2 === 0 ? "gpt-5-codex" : "claude-sonnet-4-5-20260301",
        cwd: `/Users/dev/workspaces/org-${(f + (r % 3)) % 10}/project-${(f * 3 + (r % 3)) % 120}/packages/sub`,
        tokens: {
          inputTokens: 500,
          cacheReadTokens: 2000,
          cacheWrite5mTokens: 100,
          cacheWrite1hTokens: 0,
          outputTokens: 150,
        },
        reportedCostUsd: null,
        fast: false,
        failed: false,
        dedupeKey: f % 2 === 0 ? null : `cl-${f}-${r}`,
      })),
    );
    const analyticsWindow = {
      from: "2026-09-30T00:00:00.000Z",
      to: "2026-10-01T00:00:00.000Z",
    };
    const priceTable = { table, status: "fresh" as const, fetchedAt: "2026-09-30T00:00:00.000Z" };
    const transcriptRowsMs = measureMedianMs(() => {
      buildTranscriptRows({
        scan: { files },
        window: analyticsWindow,
        prices: priceTable,
        projectRoots,
      });
    });

    const tokenRows = Array.from({ length: 10_000 }, (_, i) => ({
      costUsd: null,
      hour: `2026-09-30T${String(i % 24).padStart(2, "0")}:${String((i % 4) * 15).padStart(2, "0")}`,
      origin: i % 7 === 0 ? "automation" : "user",
      provider: i % 2 === 0 ? "codex" : "claudeAgent",
      model: i % 2 === 0 ? "gpt-5-codex" : "claude-sonnet-4-5-20260301",
      projectId: `proj-${i % 150}`,
      title: `Project ${String(150 - (i % 150)).padStart(3, "0")}`,
      tokens: 5000,
      cacheTokens: 2000,
      splitTokens: 5000,
      reported: 0,
      promptTokens: 4500,
      splitCacheTokens: 2000,
      outputTokens: 500,
      cacheWriteTokens: 100,
    }));
    const turnRows = Array.from({ length: 5_000 }, (_, i) => ({
      hour: `2026-09-30T${String(i % 24).padStart(2, "0")}:${String((i % 4) * 15).padStart(2, "0")}`,
      provider: i % 2 === 0 ? "codex" : "claudeAgent",
      model: i % 2 === 0 ? "gpt-5-codex" : "claude-sonnet-4-5",
      projectId: `proj-${i % 150}`,
      title: `Project ${String(150 - (i % 150)).padStart(3, "0")}`,
      turns: 3,
      failedTurns: i % 10 === 0 ? 1 : 0,
      completedTurns: 2,
    }));
    const costRows = Array.from({ length: 2_000 }, (_, i) => ({
      modelUsage:
        i % 2 === 0
          ? '{"claude-sonnet-4-5":{"costUSD":0.02},"claude-haiku-4-5":{"costUSD":0.01}}'
          : null,
      hour: `2026-09-30T${String(i % 24).padStart(2, "0")}:00`,
      provider: "claudeAgent",
      model: "claude-sonnet-4-5",
      projectId: `proj-${i % 150}`,
      title: `Project ${String(150 - (i % 150)).padStart(3, "0")}`,
      costUsd: 0.03,
      turns: 1,
    }));
    const analyticsMs = measureMedianMs(() => {
      buildUsageAnalytics({
        window: analyticsWindow,
        tokenRows,
        turnRows,
        costRows,
        prices: priceTable,
        nowMs: baseMs + 86_400_000,
      });
    });

    const emptyConversations = new Map<string, ReadonlyArray<TranscriptRecord>>();
    const replaceAgyEmptyMs = measureMedianMs(() => {
      replaceAntigravityRows({
        tokenRows,
        conversations: emptyConversations,
        window: analyticsWindow,
        prices: priceTable,
      });
    });

    const hourlyBoundaries = Array.from({ length: 23 }, (_, i) =>
      new Date(baseMs + (i + 1) * 3_600_000).toISOString(),
    );
    const ranges = resolveRecapRanges({
      from: analyticsWindow.from,
      to: analyticsWindow.to,
      slotBoundaries: hourlyBoundaries,
    });
    if ("error" in ranges) throw new Error(ranges.error);
    const recapPrompts = Array.from({ length: 20_000 }, (_, i) => ({
      threadId: `th-${i % 500}`,
      createdAt: new Date(baseMs + ((i * 4_321) % 86_400_000)).toISOString(),
      projectId: `proj-${i % 200}`,
      projectTitle: `Project ${String(200 - (i % 200)).padStart(3, "0")}`,
    }));
    const recapTokenRows = Array.from({ length: 15_000 }, (_, i) => ({
      bucket: i % 25,
      origin: i % 5 === 0 ? "automation" : "user",
      provider: i % 2 === 0 ? "codex" : "claudeAgent",
      model: `model-${i % 150}`,
      projectId: `proj-${i % 200}`,
      title: `Project ${String(200 - (i % 200)).padStart(3, "0")}`,
      tokens: 1000 + (i % 500),
      cacheTokens: 400,
    }));
    const recapTurns = Array.from({ length: 10_000 }, (_, i) => {
      const start = baseMs + ((i * 8_000) % 80_000_000);
      return {
        requestedAt: new Date(start).toISOString(),
        startedAt: new Date(start + 100).toISOString(),
        completedAt: new Date(start + 12_000).toISOString(),
        state: i % 10 === 0 ? "error" : "completed",
        provider: i % 2 === 0 ? "codex" : "claudeAgent",
        model: `model-${i % 150}`,
      };
    });
    const recapMs = measureMedianMs(() => {
      buildRecap({
        ranges,
        promptRows: recapPrompts,
        tokenRows: recapTokenRows,
        turnRows: recapTurns,
        nowMs: baseMs + 86_400_000,
      });
    });

    const sampleErrors = [
      new Error("Connection refused by upstream service"),
      new Error(
        "SQLITE_BUSY: database is locked at /Users/alice/projects/qooqi/state.sqlite\n    at open (/opt/app/db.ts:10:2)",
      ),
      new Error("Auth failed with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig1234567890"),
      new Error(
        "Read failed for C:\\Users\\bob\\secret.env and https://user:pass@api.example.com/v1",
      ),
    ];
    const bridgeErrMs = measureMedianMs(() => {
      for (let i = 0; i < 4_000; i += 1) {
        bridgeServerUserError(sampleErrors[i & 3]!, {
          homeDir: "/Users/alice",
          fallbackMessage: "Request failed unexpectedly.",
          extraSecrets: ["extra-secret-value-12345"],
        });
      }
    });
    const rpcFailureMsg = {
      _tag: "Exit",
      exit: {
        _tag: "Failure",
        cause: [
          {
            _tag: "Fail",
            error: {
              code: "INTERNAL",
              message: "Database error in /Users/alice/work/file.ts",
              detail: "normal detail text without paths",
              stack: "Error: boom\n    at foo (/Users/alice/work/file.ts:1:1)",
            },
          },
        ],
      },
    };
    const rpcScrubMs = measureMedianMs(() => {
      for (let i = 0; i < 4_000; i += 1) {
        scrubOutgoingRpcErrorMessage(rpcFailureMsg);
      }
    });
    const scrubCleanMs = measureMedianMs(() => {
      for (let i = 0; i < 4_000; i += 1) {
        scrubServerErrorMessage("Upstream service timed out after 15000ms", {
          homeDir: "/Users/alice",
        });
      }
    });

    const tmpDir = await makeTempDir("w18-bench-img-");
    const imgFile = path.join(tmpDir, "sample.png");
    await fs.writeFile(imgFile, makeMinimalPng());
    const grantTokens: string[] = [];
    for (let i = 0; i < 2_000; i += 1) {
      const g = await createLocalPreviewGrant({ requestedPath: imgFile });
      grantTokens.push(g.grant);
    }
    const grantLookupMs = measureMedianMs(() => {
      for (let i = 0; i < 10_000; i += 1) {
        resolveLocalPreviewGrantRealPath({ token: grantTokens[i % grantTokens.length]! });
      }
    });

    const claudeLines = Array.from({ length: 10_000 }, (_, i) =>
      JSON.stringify({
        type: "assistant",
        timestamp: `2026-10-01T10:${String(i % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.123Z`,
        requestId: `req-${i}`,
        cwd: "/work/app",
        message: {
          id: `m-${i}`,
          model: "claude-sonnet-4-5",
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 500,
            cache_creation_input_tokens: 50,
            output_tokens: 40,
          },
        },
      }),
    );
    const codexLines = Array.from({ length: 10_000 }, (_, i) =>
      JSON.stringify({
        type: "token_usage_record",
        timestamp: `2026-10-01T10:${String(i % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.456Z`,
        payload: {
          model: "gpt-5-codex",
          session_id: "s1",
          response_id: `resp-${i}`,
          turn_id: `turn-${i % 100}`,
          usage: {
            input_tokens: 1000,
            cached_input_tokens: 800,
            cache_write_input_tokens: 0,
            output_tokens: 50,
          },
        },
      }),
    );
    const parsersMs = measureMedianMs(() => {
      for (const line of claudeLines) parseClaudeTranscriptLine(line);
      const st = initialCodexTranscriptState();
      for (const line of codexLines) parseCodexTranscriptLine(line, st);
    });

    const skillRows = Array.from({ length: 5_000 }, (_, i) => ({
      messageId: `msg-${i}`,
      text:
        i % 3 === 0
          ? `please run $skill:deploy-${i % 300} and /review-${i % 200}`
          : "regular prompt text",
      skillsJson: i % 4 === 0 ? JSON.stringify([{ name: `deploy-${i % 300}` }]) : null,
      mentionsJson: i % 5 === 0 ? JSON.stringify([{ name: `agent-${i % 100}` }]) : null,
    }));
    const profileSkillsMs = measureMedianMs(() => {
      aggregateProfileSkillUsageRows(skillRows);
    });

    const rows: ReadonlyArray<readonly [string, number]> = [
      ["usagePricing.parseRateTable (3k models)", parseRateMs],
      ["usagePricing.lookupRate (40k lookups)", lookupRateMs],
      ["profileStatsArchive.aggregateThreadTokenRows (20k)", archiveTokensMs],
      ["profileStatsArchive.aggregateThreadTurnSnapshotRows (5k)", archiveTurnsMs],
      ["usageAnalyticsStats.buildTranscriptRows (40k recs, 120 roots)", transcriptRowsMs],
      ["usageAnalyticsStats.buildUsageAnalytics (17k rows)", analyticsMs],
      ["usageAnalyticsStats.replaceAntigravityRows (10k rows, 0 usable)", replaceAgyEmptyMs],
      ["recapStats.buildRecap (20k prompts, 15k toks, 10k turns)", recapMs],
      ["serverUserErrorBridge.bridgeServerUserError (4k calls)", bridgeErrMs],
      ["serverUserErrorBridge.scrubOutgoingRpcErrorMessage (4k calls)", rpcScrubMs],
      ["serverUserErrorBridge.scrubServerErrorMessage (4k clean calls)", scrubCleanMs],
      ["localImageFiles.resolveLocalPreviewGrantRealPath (10k w/ 2k)", grantLookupMs],
      ["transcriptUsageParsers (10k claude + 10k codex lines)", parsersMs],
      ["profileStats.aggregateProfileSkillUsageRows (5k msgs)", profileSkillsMs],
    ];
    console.log(`\n=== BENCHMARK (${process.version}) ===`);
    for (const [label, ms] of rows) {
      console.log(`${label.padEnd(66)} ${ms.toFixed(2).padStart(8)} ms`);
    }
    expect(table.size).toBeGreaterThan(2_000);
    expect(matchedRates).toBeGreaterThan(20_000);
  });
});

describe("Wave 18 Track 5 correctness & hardening regressions", () => {
  it("parseIsoTimestampMs matches Date.parse across leap years, boundaries, and fallbacks", () => {
    const cases = [
      "1969-12-31T23:59:59.999Z",
      "1970-01-01T00:00:00.000Z",
      "1970-01-01T00:00:00Z",
      "1900-02-28T12:00:00.000Z",
      "1900-03-01T00:00:00.000Z",
      "2000-02-29T23:59:59.001Z",
      "2024-02-29T00:00:00Z",
      "2026-09-30T14:25:36.789Z",
      "2100-03-01T00:00:00.000Z",
      "2026-02-30T00:00:00.000Z",
      "2026-13-01T00:00:00.000Z",
      "2026-01-32T00:00:00.000Z",
      "2026-01-01T24:00:00.000Z",
      "2026-01-01T12:00:00+02:00",
      "2026-01-01T12:00:00.123456Z",
      "not-a-timestamp",
      "",
    ];
    for (const value of cases) {
      const actual = parseIsoTimestampMs(value);
      const expected = Date.parse(value);
      if (Number.isNaN(expected)) {
        expect(Number.isNaN(actual)).toBe(true);
      } else {
        expect(actual).toBe(expected);
      }
    }
  });

  it("usagePricing structural sameRate resolves tier/multiplier conflicts and rejects symlinked/oversized cache", async () => {
    const table = parseRateTable({
      "openai/agree-model": {
        input_cost_per_token: 2e-6,
        output_cost_per_token: 8e-6,
        input_cost_per_token_above_200k_tokens: 4e-6,
        output_cost_per_token_above_200k_tokens: 1.6e-5,
      },
      "azure/agree-model": {
        input_cost_per_token: 2e-6,
        output_cost_per_token: 8e-6,
        input_cost_per_token_above_200k_tokens: 4e-6,
        output_cost_per_token_above_200k_tokens: 1.6e-5,
      },
      "openai/conflict-tier": {
        input_cost_per_token: 2e-6,
        output_cost_per_token: 8e-6,
        input_cost_per_token_above_200k_tokens: 4e-6,
        output_cost_per_token_above_200k_tokens: 1.6e-5,
      },
      "bedrock/conflict-tier": {
        input_cost_per_token: 2e-6,
        output_cost_per_token: 8e-6,
        input_cost_per_token_above_200k_tokens: 5e-6,
        output_cost_per_token_above_200k_tokens: 1.6e-5,
      },
      "gemini/gemini-test-model": {
        input_cost_per_token: 1e-6,
        output_cost_per_token: 4e-6,
      },
    });
    expect(lookupRate(table, "agree-model")?.tiers).toHaveLength(1);
    expect(lookupRate(table, "agree-model-20260401")?.input).toBe(2e-6);
    expect(lookupRate(table, "conflict-tier")).toBeNull();
    expect(lookupRate(table, "gemini-test-model")?.input).toBe(1e-6);

    const stateDir = await makeTempDir("w18-pricing-symlink-");
    const pricingDir = path.join(stateDir, "usage-pricing");
    await fs.mkdir(pricingDir, { recursive: true });
    const targetFile = path.join(stateDir, "outside-prices.json");
    const validDoc: Record<string, Record<string, number>> = {};
    for (let i = 0; i < 60; i += 1) {
      validDoc[`model-${i}`] = { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 };
    }
    await fs.writeFile(
      targetFile,
      JSON.stringify({ fetchedAt: "2026-09-30T00:00:00.000Z", document: validDoc }),
    );
    await fs.symlink(targetFile, path.join(pricingDir, "litellm-prices.json"));

    const source = makeUsagePricingSource({
      stateDir,
      fetchDocument: async () => {
        throw new Error("offline");
      },
    });
    const loaded = await source.load();
    expect(loaded.status).toBe("unavailable");
    expect(loaded.table.size).toBe(0);
  });

  it("profileStatsArchive aggregates mixed cumulative/used-only rows and escaped turn snapshots accurately", () => {
    const tokenSummary = aggregateThreadTokenRows(
      [
        // Session 1: cumulative grows 100 -> 250 -> reset to 40 (total = 100 + 150 + 40 = 290)
        {
          totalProcessedTokens: 100,
          usedTokens: 80,
          provider: "codex",
          instanceId: "codex",
          model: "gpt-5-codex",
          counterProvider: "codex",
          usageSessionId: "s1",
          dispatchOrigin: "user",
          createdAt: "2026-09-30T10:00:00.000Z",
        },
        {
          totalProcessedTokens: 250,
          usedTokens: 120,
          provider: "codex",
          instanceId: "codex",
          model: "gpt-5-codex",
          counterProvider: "codex",
          usageSessionId: "s1",
          dispatchOrigin: "user",
          createdAt: "2026-09-30T10:01:00.000Z",
        },
        // Non-user dispatchOrigin updates counter baseline without being emitted
        {
          totalProcessedTokens: 300,
          usedTokens: 130,
          provider: "codex",
          instanceId: "codex",
          model: "gpt-5-codex",
          counterProvider: "codex",
          usageSessionId: "s1",
          dispatchOrigin: "automation",
          createdAt: "2026-09-30T10:02:00.000Z",
        },
        // Reset (40 < 300) for user dispatchOrigin counts full 40 -> total = 100 + 150 + 40 = 290
        {
          totalProcessedTokens: 40,
          usedTokens: 40,
          provider: "codex",
          instanceId: "codex",
          model: "gpt-5-codex",
          counterProvider: "codex",
          usageSessionId: "s1",
          dispatchOrigin: "user",
          createdAt: "2026-09-30T10:02:30.000Z",
        },
        // Claude rows are ignored by this counter model
        {
          totalProcessedTokens: 999,
          usedTokens: 999,
          provider: "claudeAgent",
          instanceId: "claudeAgent",
          model: "claude-sonnet-4-5",
          counterProvider: "claudeAgent",
          usageSessionId: "s-claude",
          dispatchOrigin: "user",
          createdAt: "2026-09-30T10:03:00.000Z",
        },
      ],
      { provider: "codex", instanceId: "codex", model: "gpt-5-codex" },
    );
    const totalTokens = tokenSummary.reduce((sum, row) => sum + row.tokens, 0);
    expect(totalTokens).toBe(290);
    expect(
      tokenSummary.every((row) => row.provider === "codex" && row.model === "gpt-5-codex"),
    ).toBe(true);

    // Used-only fallback when no cumulative rows exist
    const usedOnlySummary = aggregateThreadTokenRows(
      [
        {
          totalProcessedTokens: null,
          usedTokens: 50,
          provider: "codex",
          instanceId: "codex",
          model: "gpt-5-codex",
          counterProvider: "codex",
          usageSessionId: "u1",
          dispatchOrigin: "user",
          createdAt: "2026-09-30T11:00:00.000Z",
        },
        {
          totalProcessedTokens: null,
          usedTokens: 175,
          provider: "codex",
          instanceId: "codex",
          model: "gpt-5-codex",
          counterProvider: "codex",
          usageSessionId: "u1",
          dispatchOrigin: "user",
          createdAt: "2026-09-30T11:05:00.000Z",
        },
      ],
      { provider: "codex", instanceId: "codex", model: "gpt-5-codex" },
    );
    expect(usedOnlySummary.reduce((sum, row) => sum + row.tokens, 0)).toBe(175);

    const turnSummary = aggregateThreadTurnSnapshotRows(
      [
        { payloadJson: '{"text":"no selection here"}' },
        { payloadJson: "{malformed-json" },
        {
          payloadJson:
            '{"\\u006dodelSelection":{"provider":"codex","model":"gpt-5-codex","options":[{"id":"effort","value":"low"},{"id":"reasoningEffort","value":"high"}]}}',
        },
      ],
      '{"provider":"codex","model":"gpt-5-codex","options":{"effort":"medium"}}',
    );
    expect(turnSummary.reduce((sum, row) => sum + row.turnCount, 0)).toBe(3);
    expect(turnSummary.find((row) => row.reasoning === "high")?.turnCount).toBe(1);
    expect(turnSummary.find((row) => row.reasoning === "medium")?.turnCount).toBe(2);
  });

  it("usageAnalyticsStats guards malformed modelUsage, indexes project roots, and fast-paths empty agy", () => {
    const window = { from: "2026-09-30T00:00:00.000Z", to: "2026-10-01T00:00:00.000Z" };
    const table = parseRateTable({
      "gpt-5-codex": { input_cost_per_token: 1e-6, output_cost_per_token: 4e-6 },
    });
    const prices = { table, status: "fresh" as const, fetchedAt: window.from };

    const analytics = buildUsageAnalytics({
      window,
      tokenRows: [],
      turnRows: [],
      costRows: [
        {
          modelUsage: "{not-valid-json",
          hour: "2026-09-30T10:00",
          provider: "claudeAgent",
          model: "claude-sonnet-4-5",
          projectId: "p1",
          title: "Alpha",
          costUsd: 0.25,
          turns: 1,
        },
        {
          modelUsage: "[1,2,3]",
          hour: "2026-09-30T10:00",
          provider: "claudeAgent",
          model: "claude-sonnet-4-5",
          projectId: "p1",
          title: "Alpha",
          costUsd: 0.1,
          turns: 1,
        },
      ],
      prices,
      nowMs: Date.parse(window.to),
    });
    const totalCostUsd = analytics.costs.reduce((sum, row) => sum + row.costUsd, 0);
    expect(totalCostUsd).toBeCloseTo(0.35, 6);

    const ts = Date.parse("2026-09-30T10:15:00.000Z");
    const { tokens } = buildTranscriptRows({
      scan: {
        files: [
          [
            {
              kind: "usage",
              provider: "codex",
              timestampMs: ts,
              model: "gpt-5-codex",
              cwd: "/work/repo/sub/dir",
              tokens: {
                inputTokens: 100,
                cacheReadTokens: 0,
                cacheWrite5mTokens: 0,
                cacheWrite1hTokens: 0,
                outputTokens: 50,
              },
              reportedCostUsd: null,
              fast: false,
              failed: false,
              dedupeKey: null,
            },
            {
              kind: "usage",
              provider: "codex",
              timestampMs: ts + 1_000,
              model: "gpt-5-codex",
              cwd: "/work/repo/sub",
              tokens: {
                inputTokens: 200,
                cacheReadTokens: 0,
                cacheWrite5mTokens: 0,
                cacheWrite1hTokens: 0,
                outputTokens: 50,
              },
              reportedCostUsd: null,
              fast: false,
              failed: false,
              dedupeKey: null,
            },
            {
              kind: "usage",
              provider: "codex",
              timestampMs: ts + 2_000,
              model: "gpt-5-codex",
              cwd: "/work/chats",
              tokens: {
                inputTokens: 300,
                cacheReadTokens: 0,
                cacheWrite5mTokens: 0,
                cacheWrite1hTokens: 0,
                outputTokens: 0,
              },
              reportedCostUsd: null,
              fast: false,
              failed: false,
              dedupeKey: null,
            },
            {
              kind: "usage",
              provider: "codex",
              timestampMs: ts + 3_000,
              model: "gpt-5-codex",
              cwd: "/work/chats/thread-1",
              tokens: {
                inputTokens: 125,
                cacheReadTokens: 0,
                cacheWrite5mTokens: 0,
                cacheWrite1hTokens: 0,
                outputTokens: 0,
              },
              reportedCostUsd: null,
              fast: false,
              failed: false,
              dedupeKey: null,
            },
          ],
        ],
      },
      window,
      prices,
      projectRoots: [
        { path: "/work/repo", project: { projectId: "root", title: "Root" } },
        { path: "/work/repo/sub", project: { projectId: "sub", title: "Sub" } },
        { path: "/work/chats", project: null },
      ],
    });
    const subRow = tokens.find((r) => r.projectId === "sub");
    const chatRow = tokens.find((r) => r.projectId === null);
    const nestedChatRow = tokens.find((r) => r.projectId === "folder:thread-1");
    expect(subRow?.tokens).toBe(400);
    expect(chatRow?.tokens).toBe(300);
    expect(nestedChatRow?.tokens).toBe(125);

    const sampleTokenRows = [
      {
        costUsd: null,
        hour: "2026-09-30T10:00",
        origin: "user",
        provider: "codex",
        model: "gpt-5-codex",
        projectId: "sub",
        title: "Sub",
        tokens: 400,
        cacheTokens: 0,
        splitTokens: 400,
        reported: 0,
        promptTokens: 300,
        splitCacheTokens: 0,
        outputTokens: 100,
        cacheWriteTokens: 0,
      },
    ];
    const replaced = replaceAntigravityRows({
      tokenRows: sampleTokenRows,
      conversations: new Map(),
      window,
      prices,
    });
    expect(replaced.tokenRows).toBe(sampleTokenRows);
    expect(replaced.sessionFiles.costs).toHaveLength(0);
  });

  it("recapStats selectTopK preserves exact tie-breaking and profileStats matches $skill prefixes", () => {
    const baseMs = Date.parse("2026-09-30T00:00:00.000Z");
    const ranges = resolveRecapRanges({
      from: "2026-09-30T00:00:00.000Z",
      to: "2026-10-01T00:00:00.000Z",
      slotBoundaries: Array.from({ length: 23 }, (_, i) =>
        new Date(baseMs + (i + 1) * 3_600_000).toISOString(),
      ),
    });
    if ("error" in ranges) throw new Error(ranges.error);

    const recap = buildRecap({
      ranges,
      promptRows: [
        {
          threadId: "thr-1",
          createdAt: "2026-09-30T01:00:00.000Z",
          projectId: "p-z",
          projectTitle: "Zeta",
        },
        {
          threadId: "thr-2",
          createdAt: "2026-09-30T01:00:00.000Z",
          projectId: "p-a",
          projectTitle: "Alpha",
        },
        {
          threadId: "thr-3",
          createdAt: "2026-09-30T01:00:00.000Z",
          projectId: "p-b",
          projectTitle: "Beta",
        },
        {
          threadId: "thr-4",
          createdAt: "2026-09-30T01:00:00.000Z",
          projectId: "p-c",
          projectTitle: "Gamma",
        },
        {
          threadId: "thr-5",
          createdAt: "2026-09-30T01:00:00.000Z",
          projectId: "p-d",
          projectTitle: "Delta",
        },
        {
          threadId: "thr-6",
          createdAt: "2026-09-30T01:00:00.000Z",
          projectId: "p-e",
          projectTitle: "Epsilon",
        },
        {
          threadId: "thr-7",
          createdAt: "2026-09-30T02:00:00.000Z",
          projectId: "p-e",
          projectTitle: "Epsilon",
        },
      ],
      tokenRows: [],
      turnRows: [],
      nowMs: baseMs + 86_400_000,
    });
    expect(recap.projects.map((p) => p.title)).toEqual([
      "Epsilon",
      "Alpha",
      "Beta",
      "Delta",
      "Gamma",
    ]);

    const skills = aggregateProfileSkillUsageRows([
      {
        messageId: "m1",
        text: "run $SKILL:Deploy-App and $skill:alpha-task",
        skillsJson: null,
        mentionsJson: null,
      },
      {
        messageId: "m2",
        text: "run $skill:beta-task",
        skillsJson: JSON.stringify([{ name: "alpha-task" }]),
        mentionsJson: null,
      },
    ]);
    expect(skills.map((s) => [s.name, s.runCount])).toEqual([
      ["alpha-task", 2],
      ["beta-task", 1],
      ["Deploy-App", 1],
    ]);
  });

  it("serverUserErrorBridge guarded redaction catches all secret shapes, paths, and RPC envelopes", () => {
    const skSecret = ["s", "k-", "proj-AbCdEfGhIjKlMnOpQrStUvWx123456"].join("");
    const ghpSecret = ["g", "hp_", "1234567890abcdefghij1234567890abcdef"].join("");
    const ghPatSecret = ["github", "_pat_", "11AABBCCDD0123456789_abcdef1234567890"].join("");
    const slackBotSecret = ["xo", "xb-", "123456789012-123456789012-abcdefghijklmnop"].join("");
    const slackAppSecret = ["xa", "pp-", "1-A0123456789-1234567890123-abcdef1234567890"].join("");
    const awsKey = ["AK", "IA", "IOSFODNN7EXAMPLE"].join("");
    const pem =
      "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQE\n-----END PRIVATE KEY-----";

    const mixed = scrubServerErrorMessage(
      `bEaReR tok123 ${skSecret} ${ghpSecret} ${ghPatSecret} ${slackBotSecret} ${slackAppSecret} ${awsKey} ${pem} https://alice:pw@host.test/x /Users/alice/secret.txt C:\\Users\\bob\\key.txt\u0007`,
      {
        homeDir: "/Users/alice",
        maxLength: 2_000,
        extraSecrets: ["short5", "custom-runtime-secret-token-999"],
      },
    );
    expect(mixed).not.toContain("tok123");
    expect(mixed).not.toContain(skSecret);
    expect(mixed).not.toContain(ghpSecret);
    expect(mixed).not.toContain(ghPatSecret);
    expect(mixed).not.toContain(slackBotSecret);
    expect(mixed).not.toContain(slackAppSecret);
    expect(mixed).not.toContain(awsKey);
    expect(mixed).not.toContain("BEGIN PRIVATE KEY");
    expect(mixed).not.toContain("alice:pw@");
    expect(mixed).not.toContain("/Users/alice");
    expect(mixed).not.toContain("C:\\Users\\bob");
    expect(mixed).not.toContain("\u0007");

    const withExtra = bridgeServerUserError(
      new Error("Failed for short5 and custom-runtime-secret-token-999"),
      {
        homeDir: "/Users/alice",
        extraSecrets: ["short5", "custom-runtime-secret-token-999"],
      },
    );
    expect(withExtra.detail).not.toContain("short5");
    expect(withExtra.detail).not.toContain("custom-runtime-secret-token-999");

    const cleanMsg = { _tag: "Ping", id: 1 };
    expect(scrubOutgoingRpcErrorMessage(cleanMsg)).toBe(cleanMsg);

    const failureMsg = {
      _tag: "Exit",
      exit: {
        _tag: "Failure",
        cause: [{ _tag: "Fail", error: { message: `leaked ${skSecret}` } }],
      },
    };
    const scrubbedRpc = scrubOutgoingRpcErrorMessage(failureMsg) as typeof failureMsg;
    expect(JSON.stringify(scrubbedRpc)).not.toContain(skSecret);
  });

  it("localImageFiles bounds grant capacity, supports O(1) lookup, and tolerates clock jumps", async () => {
    const dir = await makeTempDir("w18-grants-");
    const file = path.join(dir, "img.png");
    await fs.writeFile(file, makeMinimalPng());

    let fakeNow = Date.now() + 60_000;
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    const first = await createLocalPreviewGrant({ requestedPath: file });
    const batch: string[] = [first.grant];
    for (let i = 0; i < 2_055; i += 1) {
      const next = await createLocalPreviewGrant({ requestedPath: file });
      batch.push(next.grant);
    }
    // Bounded at 2,048 entries: oldest entry was evicted, newest stays valid.
    expect(resolveLocalPreviewGrantRealPath({ token: first.grant })).toBeNull();
    expect(resolveLocalPreviewGrantRealPath({ token: batch.at(-1)! })).toBeTruthy();

    // Advance past expiration then simulate a backward clock jump; expired entry is purged.
    const expiring = await createLocalPreviewGrant({ requestedPath: file });
    fakeNow += 11 * 60 * 1000;
    expect(resolveLocalPreviewGrantRealPath({ token: expiring.grant })).toBeNull();

    const freshAfterJump = await createLocalPreviewGrant({ requestedPath: file });
    fakeNow -= 120_000;
    await createLocalPreviewGrant({ requestedPath: file });
    expect(resolveLocalPreviewGrantRealPath({ token: freshAfterJump.grant })).toBeTruthy();
  });

  it("transcriptUsage and managedAttachmentThumbnails refuse symlinked files via lstat/O_NOFOLLOW", async () => {
    const dir = await makeTempDir("w18-symlinks-");
    const outsideDir = await makeTempDir("w18-outside-");

    // 1. Transcript usage reader rejects symlinked .jsonl
    const realJsonl = path.join(outsideDir, "real.jsonl");
    await fs.writeFile(
      realJsonl,
      `${JSON.stringify({
        type: "assistant",
        timestamp: "2026-09-30T10:00:00.000Z",
        requestId: "r1",
        cwd: "/work/app",
        message: {
          id: "m1",
          model: "claude-sonnet-4-5",
          usage: { input_tokens: 100, output_tokens: 20 },
        },
      })}\n`,
    );
    const claudeRoot = path.join(dir, "claude-projects", "proj-a");
    await fs.mkdir(claudeRoot, { recursive: true });
    await fs.symlink(realJsonl, path.join(claudeRoot, "linked.jsonl"));

    const reader = makeTranscriptUsageReader([
      { provider: "claudeAgent", path: path.join(dir, "claude-projects") },
    ]);
    const scan = await reader.scan(0);
    expect(scan.files.flat()).toHaveLength(0);
    expect((await reader.readAntigravityConversations?.(new Set()))?.size ?? 0).toBe(0);

    // 2. Managed attachment thumbnails refuses symlinked .thumb sidecar, reads real PNG
    const outsidePng = path.join(outsideDir, "real.png");
    await fs.writeFile(outsidePng, makeMinimalPng(32, 32));

    const linkedContent = path.join(dir, "linked-image.png");
    await fs.symlink(outsidePng, managedAttachmentThumbnailPath(linkedContent));
    expect(await readManagedAttachmentThumbnail(linkedContent)).toBeNull();

    const realContent = path.join(dir, "real-image.png");
    await fs.writeFile(managedAttachmentThumbnailPath(realContent), makeMinimalPng(32, 32));
    const thumb = await readManagedAttachmentThumbnail(realContent);
    expect(thumb?.mimeType).toBe("image/png");
    expect(thumb?.bytes.byteLength).toBe(24);
  });

  it("hostConnectivitySupervisor and hostUsageSnapshot reject symlinked/oversized files safely", async () => {
    const dir = await makeTempDir("w18-supervisor-");
    const outsideDir = await makeTempDir("w18-sup-out-");

    const linkedCreds: StoredAccountFile = {
      accountUrl: "https://api.example.test",
      workosClientId: "client",
      workosApiUrl: "https://workos.example.test",
      organizationId: "org_1",
      userId: "user_1",
      accessToken: "access",
      refreshToken: "refresh",
      hostId: "host_1",
      hostOwnerUserId: "user_1",
      hostKeyGeneration: 1,
    };
    await writeAccountCredentials(dir, linkedCreds);

    const outsideTls = path.join(outsideDir, "tls-identity.json");
    await fs.writeFile(outsideTls, JSON.stringify({ rootCertificate: "CERT-A" }));
    const symlinkTls = path.join(dir, "tls-identity.json");
    await fs.symlink(outsideTls, symlinkTls);

    let starts = 0;
    const supervisor = await superviseHostConnectivity({
      baseDir: dir,
      tlsIdentityPath: symlinkTls,
      debounceMs: 25,
      pollIntervalMs: 60_000,
      start: async () => {
        starts += 1;
        return () => {};
      },
    });
    cleanups.push(() => supervisor.stop());
    expect(starts).toBe(1);
    // Changing symlink target should NOT trigger restart because symlink TLS is rejected as "unavailable"
    await fs.writeFile(outsideTls, JSON.stringify({ rootCertificate: "CERT-B" }));
    await supervisor.reconcile();
    expect(starts).toBe(1);

    // Oversized TLS identity (>256 KiB) is also treated as unavailable without restart
    await fs.unlink(symlinkTls);
    await fs.writeFile(symlinkTls, JSON.stringify({ rootCertificate: "X".repeat(300 * 1024) }));
    await supervisor.reconcile();
    expect(starts).toBe(1);

    // hostUsageSnapshot rejects symlinked and oversized policy.json
    const homeDir = await makeTempDir("w18-host-usage-");
    const analyticsDir = path.join(homeDir, "product-analytics");
    await fs.mkdir(analyticsDir, { recursive: true });
    const outsidePolicy = path.join(outsideDir, "policy.json");
    await fs.writeFile(
      outsidePolicy,
      JSON.stringify({
        enabled: true,
        policyId: "11111111-1111-4111-8111-111111111111",
        since: "2026-11-01T00:00:00.000Z",
      }),
    );
    await fs.symlink(outsidePolicy, path.join(analyticsDir, HOST_USAGE_POLICY_FILE));

    const layer = Layer.mergeAll(SqlitePersistenceMemory, NodeServices.layer);
    await Effect.runPromise(
      writeHostUsageSnapshots(homeDir, Date.parse("2026-11-10T12:00:00.000Z")).pipe(
        Effect.provide(layer),
        Effect.scoped,
      ),
    );
    const spoolExists = await fs
      .access(path.join(analyticsDir, HOST_USAGE_DIRECTORY))
      .then(() => true)
      .catch(() => false);
    expect(spoolExists).toBe(false);
  });

  it("ServerLifecycleEventsLive and makeKeepAwake shut down PubSub cleanly on scope close", async () => {
    // 1. ServerLifecycleEventsLive delivers events before close, then shuts down its PubSub on close
    const lifecycleResult = await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const services = yield* Layer.buildWithScope(ServerLifecycleEventsLive, scope);
        const lifecycle = ServiceMap.get(services, ServerLifecycleEvents);
        const firstEventFiber = yield* Effect.forkChild(
          lifecycle.stream.pipe(Stream.take(1), Stream.runCollect),
        );
        yield* Effect.sleep("10 millis");
        yield* lifecycle.publish({
          type: "ready",
          payload: { at: "2026-09-30T00:00:00.000Z" },
        });
        const received = yield* Fiber.join(firstEventFiber).pipe(Effect.timeoutOption("1 second"));
        yield* Scope.close(scope, Exit.void);
        const publishAfterClose = yield* Effect.exit(
          lifecycle.publish({
            type: "ready",
            payload: { at: "2026-09-30T00:01:00.000Z" },
          }),
        );
        return {
          receivedCount: Option.isSome(received) ? [...received.value].length : -1,
          closedPubSub: Exit.isFailure(publishAfterClose),
        };
      }),
    );
    expect(lifecycleResult.receivedCount).toBe(1);
    expect(lifecycleResult.closedPubSub).toBe(true);

    // 2. makeKeepAwake + start cleanly tears down its PubSub on scope close (LIFO finalizers)
    const fakeRuntime: KeepAwakeRuntime = {
      platform: "linux",
      isBinaryAvailable: Effect.succeed(false),
      spawnCaffeinate: () => {
        throw new Error("should not spawn on linux");
      },
      restartDelay: () => "10 millis" as never,
    };
    const fakeOrchestration = Layer.succeed(OrchestrationEngineService, {
      getReadModel: () =>
        Effect.succeed({ snapshotSequence: 0, projects: [], threads: [], updatedAt: "" }),
      subscribeDomainEvents: Effect.succeed(Stream.empty),
      streamDomainEvents: Stream.empty,
    } as never);
    const keepAwakeLayer = Layer.mergeAll(ServerSettingsService.layerTest(), fakeOrchestration);

    const keepAwakeCloseExit = await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const svc = yield* makeKeepAwake(fakeRuntime).pipe(
          Scope.provide(scope),
          Effect.provide(keepAwakeLayer),
        );
        yield* svc.start.pipe(Scope.provide(scope));
        const stateBefore = yield* svc.getState;
        const closeExit = yield* Effect.exit(Scope.close(scope, Exit.void));
        return { available: stateBefore.available, closedCleanly: Exit.isSuccess(closeExit) };
      }),
    );
    expect(keepAwakeCloseExit.available).toBe(false);
    expect(keepAwakeCloseExit.closedCleanly).toBe(true);
  });

  it("serverLayers lazy proxy caches method wrappers and fails cleanly after scope disposal", async () => {
    const serverConfigLayer = ServerConfig.layerTest(process.cwd(), {
      prefix: "w18-lazy-proxy-",
    }).pipe(Layer.provide(NodeServices.layer));
    const fullLayer = Layer.empty.pipe(
      Layer.provideMerge(makeServerRuntimeServicesLayer({ desktopFlavor: "canary" })),
      Layer.provideMerge(makeServerProviderLayer({ desktopFlavor: "canary" })),
      Layer.provideMerge(SqlitePersistenceMemory),
      Layer.provideMerge(serverConfigLayer),
      Layer.provideMerge(NodeServices.layer),
      Layer.provideMerge(ServerSettingsService.layerTest()),
    );

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const ctx = yield* Layer.buildWithScope(fullLayer, scope);
        const failover = ServiceMap.get(ctx, ProviderFailoverService);
        const firstRef = failover.listPools;
        const secondRef = failover.listPools;
        const pools1 = yield* failover.listPools();
        const pools2 = yield* failover.listPools();
        yield* Scope.close(scope, Exit.void);
        const afterClose = yield* Effect.exit(failover.listPools());
        return {
          sameWrapper: firstRef === secondRef,
          pools1Len: pools1.length,
          pools2Len: pools2.length,
          disposedDied: Exit.isFailure(afterClose),
        };
      }),
    );
    expect(result.sameWrapper).toBe(true);
    expect(result.pools1Len).toBe(result.pools2Len);
    expect(result.disposedDied).toBe(true);
  });

  it("wsVoiceAndVaultsRpc redacts registered secrets in pass-through WsRpcError and clamps auditLimit", async () => {
    const registeredSecret = "w18-super-secret-failover-token-987654";
    registerSecretValue(registeredSecret);

    const requestedLimits: number[] = [];
    const mockFailover = {
      enabled: true,
      desktopFlavor: "canary" as const,
      betaFeatureKey: "providerAccountPools" as const,
      listPools: () => Effect.succeed([]),
      getAuditEvents: (limit?: number) => {
        requestedLimits.push(limit ?? -1);
        return Effect.succeed([]);
      },
    } as unknown as ProviderFailoverServiceShape;

    const handlers = makeVoiceAndVaultsRpcHandlers({
      providerFailover: mockFailover,
      desktopFlavor: "canary",
    });
    const runOwner = <A, E>(eff: Effect.Effect<A, E, never>) =>
      Effect.runPromise(eff.pipe(Effect.provideService(CurrentWsSessionRole, "owner")));

    await runOwner(handlers[WS_METHODS.providerFailoverStatus]({ auditLimit: 99_999 }));
    await runOwner(handlers[WS_METHODS.providerFailoverStatus]({ auditLimit: -10 }));
    await runOwner(handlers[WS_METHODS.providerFailoverStatus]({ auditLimit: Number.NaN }));
    await runOwner(handlers[WS_METHODS.providerFailoverStatus]({ auditLimit: 25.9 }));
    expect(requestedLimits).toEqual([500, 50, 50, 25]);

    const leakingFailover = {
      ...mockFailover,
      listPools: () =>
        Effect.fail(
          new WsRpcError({
            message: `Pool read failed with ${registeredSecret}`,
            code: "INTERNAL",
            retryable: false,
          }),
        ),
    } as unknown as ProviderFailoverServiceShape;
    const leakingHandlers = makeVoiceAndVaultsRpcHandlers({
      providerFailover: leakingFailover,
      desktopFlavor: "canary",
    });
    const failed = await runOwner(
      leakingHandlers[WS_METHODS.providerFailoverStatus]({}).pipe(Effect.flip),
    );
    expect(failed.message).not.toContain(registeredSecret);
    expect(failed.message).toContain("[redacted]");
    expect(failed.code).toBe("INTERNAL");
  });
});
