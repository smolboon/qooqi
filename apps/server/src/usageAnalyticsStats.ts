// FILE: usageAnalyticsStats.ts
// Purpose: Usage analytics for Settings → Usage → Analytics from Qooqi's local
// projection DB: token deltas, turns, and cost at API rates as UTC-hour rows by
// provider, model, project, and origin. Cost is the provider's own figure when it
// reports one (Claude's SDK, Cursor, OpenCode); otherwise (Codex) the tokens are
// priced at API list prices (usagePricing.ts). The "This Mac" scope reads Claude
// Code and Codex from their own session files instead (transcriptUsage.ts), so
// sessions run outside Qooqi count too, and adds the agy conversations Qooqi did
// not start. Antigravity reports only its context size to Qooqi, so both scopes take
// each of its threads' tokens from agy's own record of that conversation when this
// machine has it. The client buckets the rows into its own local days and hours.
// Shares the token SQL with profileStats.ts and the model naming with recapStats.ts.
// Available in all builds.
// Layer: server stats query service (SqlClient).

import {
  type ProviderKind,
  STATS_USAGE_ANALYTICS_MAX_WINDOW_MS,
  type StatsGetUsageAnalyticsInput,
  type StatsGetUsageAnalyticsResult,
  type StatsUsageAnalyticsCostRow,
  type StatsUsageAnalyticsOrigin,
  type StatsUsageAnalyticsProject,
  type StatsUsageAnalyticsScope,
  type StatsUsageAnalyticsTokenRow,
  type StatsUsageAnalyticsTurnRow,
  WsRpcError,
} from "@qooqi/contracts";
import { Effect, Layer, ServiceMap } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  nonEmptyString,
  normalizeProviderKind,
  num,
  tokenDeltaCtes,
  turnModelSelectionCte,
} from "./profileStats";
import nodePath from "node:path";

import { antigravityUsageModel } from "./antigravityConversationUsage";
import { recapModelName } from "./recapStats";
import { antigravitySessionDigest } from "./provider/antigravityCli";
import { ServerConfig } from "./config";
import {
  defaultTranscriptRoots,
  makeTranscriptUsageReader,
  type TranscriptScan,
  type TranscriptUsageReader,
} from "./transcriptUsage";
import {
  type TranscriptRecord,
  type TranscriptUsageRecord,
  transcriptTokenTotal,
} from "./transcriptUsageParsers";
import {
  lookupRate,
  makeUsagePricingSource,
  type ModelRate,
  type PriceTable,
  priceTokens,
  priceTokensWithRate,
  priceTranscriptUsageWithRate,
  type UsagePricingSource,
} from "./usagePricing";

const DAY_MS = 86_400_000;
const LOCALE_COLLATOR = new Intl.Collator();
const EMPTY_SESSION_FILE_ROWS: SessionFileRows = {
  providers: [],
  listedProviders: [],
  tokens: [],
  turns: [],
  costs: [],
  projects: [],
};

interface AnalyticsWindow {
  readonly from: string;
  readonly to: string;
}

interface TokenHourRow {
  readonly costUsd: null;
  readonly hour: string | null;
  readonly origin: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly projectId: string | null;
  readonly title: string | null;
  readonly tokens: number;
  readonly cacheTokens: number;
  /** Tokens whose output part is known, and that part's cache reads. */
  readonly splitTokens: number;
  readonly reported: number;
  readonly promptTokens: number | null;
  readonly splitCacheTokens: number;
  readonly outputTokens: number;
  readonly cacheWriteTokens: number;
  /** The agy conversation of an Antigravity thread, from its resume cursor. */
  readonly conversationId?: string | null;
  readonly archivedAntigravityDigest?: string | null;
  readonly hasLegacyAntigravityArchive?: number;
}

interface TurnHourRow {
  readonly hour: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly projectId: string | null;
  readonly title: string | null;
  readonly turns: number;
  readonly failedTurns: number;
  readonly completedTurns: number;
}

interface CostHourRow {
  readonly modelUsage: string | null;
  readonly hour: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly projectId: string | null;
  readonly title: string | null;
  readonly costUsd: number;
  readonly turns: number;
}

/** Rows read from providers' own session files. */
export interface SessionFileRows {
  /** Providers whose session files replace Qooqi's rows for them. */
  readonly providers: ReadonlyArray<ProviderKind>;
  /** Providers with rows from session files, listed as such ("This Mac" only). */
  readonly listedProviders: ReadonlyArray<ProviderKind>;
  readonly tokens: ReadonlyArray<StatsUsageAnalyticsTokenRow>;
  readonly turns: ReadonlyArray<StatsUsageAnalyticsTurnRow>;
  readonly costs: ReadonlyArray<StatsUsageAnalyticsCostRow>;
  readonly projects: ReadonlyArray<StatsUsageAnalyticsProject>;
}

// ── Pure helpers ───────────────────────────────────────────────────────

/** The window as canonical ISO instants, or why it is refused. */
export function resolveUsageAnalyticsWindow(
  input: StatsGetUsageAnalyticsInput,
): AnalyticsWindow | { readonly error: string } {
  const fromMs = Date.parse(input.from);
  const toMs = Date.parse(input.to);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) {
    return { error: "The analytics window must start before it ends." };
  }
  if (toMs - fromMs > STATS_USAGE_ANALYTICS_MAX_WINDOW_MS) {
    return {
      error: `The analytics window can span at most ${STATS_USAGE_ANALYTICS_MAX_WINDOW_MS / DAY_MS} days.`,
    };
  }
  return { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() };
}

function analyticsOrigin(value: string | null): StatsUsageAnalyticsOrigin {
  return value === "automation" || value === "agent" ? value : "user";
}

/**
 * Rows are bucketed by UTC quarter hour: every time zone's offset is a multiple
 * of 15 minutes, so a client in UTC+5:30 can still split them at its own midnight.
 */
const QUARTER_HOUR = (column: string) =>
  `substr(${column}, 1, 14) || printf('%02d', (CAST(substr(${column}, 15, 2) AS INTEGER) / 15) * 15)`;

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

/** `YYYY-MM-DDTHH:MM` (see QUARTER_HOUR) to the quarter hour's start instant. */
function hourInstant(value: string | null): string | null {
  if (typeof value !== "string") return null;
  const slot =
    value.length === 16 && value.charCodeAt(0) > 32 && value.charCodeAt(15) > 32
      ? value
      : value.trim();
  if (
    slot.length !== 16 ||
    slot.charCodeAt(4) !== 45 ||
    slot.charCodeAt(7) !== 45 ||
    slot.charCodeAt(10) !== 84 ||
    slot.charCodeAt(13) !== 58 ||
    !isAsciiDigit(slot.charCodeAt(0)) ||
    !isAsciiDigit(slot.charCodeAt(1)) ||
    !isAsciiDigit(slot.charCodeAt(2)) ||
    !isAsciiDigit(slot.charCodeAt(3)) ||
    !isAsciiDigit(slot.charCodeAt(5)) ||
    !isAsciiDigit(slot.charCodeAt(6)) ||
    !isAsciiDigit(slot.charCodeAt(8)) ||
    !isAsciiDigit(slot.charCodeAt(9)) ||
    !isAsciiDigit(slot.charCodeAt(11)) ||
    !isAsciiDigit(slot.charCodeAt(12)) ||
    !isAsciiDigit(slot.charCodeAt(14)) ||
    !isAsciiDigit(slot.charCodeAt(15))
  ) {
    return null;
  }
  return `${slot}:00.000Z`;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/**
 * API list-price cost of one token row. Only tokens with a known output part
 * are priced: without it, output (the dearest part) would be priced as input.
 */
export function estimateCost(
  prices: PriceTable,
  model: string,
  total: number,
  row: Pick<
    TokenHourRow,
    "splitTokens" | "splitCacheTokens" | "outputTokens" | "cacheWriteTokens" | "promptTokens"
  >,
): { readonly costUsd: number; readonly unpricedTokens: number; readonly unsplitTokens: number } {
  const split = Math.min(total, Math.max(0, Math.round(num(row.splitTokens))));
  const cacheRead = Math.min(split, Math.max(0, Math.round(num(row.splitCacheTokens))));
  const output = Math.min(split - cacheRead, Math.max(0, Math.round(num(row.outputTokens))));
  const cacheWrite = Math.min(
    split - cacheRead - output,
    Math.max(0, Math.round(num(row.cacheWriteTokens))),
  );
  const costUsd =
    split > 0
      ? priceTokens(
          prices.table,
          model,
          {
            inputTokens: split - cacheRead - output - cacheWrite,
            cacheReadTokens: cacheRead,
            cacheWriteTokens: cacheWrite,
            outputTokens: output,
          },
          row.promptTokens,
        )
      : null;
  return {
    costUsd: costUsd ?? 0,
    unpricedTokens: costUsd === null ? split : 0,
    unsplitTokens: total - split,
  };
}

// Keep the total authoritative. Older multi-model turns have only one amount,
// so never invent a split from token shares or today's rates.
function reportedModelCosts(row: CostHourRow, fallback: string): Array<readonly [string, number]> {
  if (row.modelUsage) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.modelUsage);
    } catch {
      return [[fallback, row.costUsd]];
    }
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, { costUSD?: number } | null>;
      const keys = Object.keys(record);
      if (keys.length === 1) return [[keys[0]!, row.costUsd]];
      if (keys.length > 1) {
        const parts: Array<readonly [string, number]> = [];
        let sum = 0;
        let validCount = 0;
        for (const model of keys) {
          const costUSD = record[model]?.costUSD;
          if (typeof costUSD === "number" && Number.isFinite(costUSD) && costUSD >= 0) {
            validCount += 1;
            sum += costUSD;
            if (costUSD > 0) parts.push([model, costUSD]);
          }
        }
        if (validCount === keys.length && sum > 0 && Math.abs(sum - row.costUsd) < 1e-8) {
          return parts;
        }
      }
    }
  }
  return [[fallback, row.costUsd]];
}

export function buildUsageAnalytics(input: {
  readonly window: AnalyticsWindow;
  readonly tokenRows: ReadonlyArray<TokenHourRow>;
  readonly turnRows: ReadonlyArray<TurnHourRow>;
  readonly costRows: ReadonlyArray<CostHourRow>;
  readonly prices: PriceTable;
  readonly nowMs: number;
  readonly scope?: StatsUsageAnalyticsScope;
  readonly sessionFiles?: SessionFileRows;
}): StatsGetUsageAnalyticsResult {
  const files = input.sessionFiles;
  const projects = new Map<string, StatsUsageAnalyticsProject>();
  const projectFor = (projectId: string | null, title: string | null): string | null => {
    if (
      typeof projectId === "string" &&
      projectId.length > 0 &&
      projectId.charCodeAt(0) > 32 &&
      projectId.charCodeAt(projectId.length - 1) > 32 &&
      projects.has(projectId) &&
      typeof title === "string" &&
      title.length > 0 &&
      (title.charCodeAt(0) > 32 || title.trim().length > 0)
    ) {
      return projectId;
    }
    const id = nonEmptyString(projectId);
    const name = nonEmptyString(title);
    if (!id || !name) return null;
    if (!projects.has(id)) projects.set(id, { projectId: id, title: name });
    return id;
  };
  const identityCache = new Map<
    string,
    Map<string, { readonly provider: ProviderKind | "unknown"; readonly model: string }>
  >();
  const identity = (provider: string | null, model: string | null) => {
    const rawProvider = provider ?? "";
    const rawModel = model ?? "";
    let byModel = identityCache.get(rawProvider);
    let cached = byModel?.get(rawModel);
    if (cached) return cached;
    const normalizedProvider = normalizeProviderKind(provider);
    const name =
      normalizedProvider === "antigravity" && model ? antigravityUsageModel(model) : model;
    cached = {
      provider: normalizedProvider,
      model: recapModelName(normalizedProvider, name),
    };
    if (!byModel) {
      byModel = new Map();
      identityCache.set(rawProvider, byModel);
    }
    byModel.set(rawModel, cached);
    return cached;
  };
  const recapModelCache = new Map<ProviderKind | "unknown", Map<string, string>>();
  const cachedRecapModelName = (provider: ProviderKind | "unknown", name: string): string => {
    let byName = recapModelCache.get(provider);
    let cached = byName?.get(name);
    if (cached === undefined) {
      cached = recapModelName(provider, name);
      if (!byName) {
        byName = new Map();
        recapModelCache.set(provider, byName);
      }
      byName.set(name, cached);
    }
    return cached;
  };
  const rateCache = new Map<string, ModelRate | null>();
  const lookupModelRate = (model: string): ModelRate | null => {
    let rate = rateCache.get(model);
    if (rate === undefined) {
      rate = lookupRate(input.prices.table, model);
      rateCache.set(model, rate);
    }
    return rate;
  };

  const costs = new Map<string, Mutable<StatsUsageAnalyticsCostRow>>();
  const addCost = (
    hour: string,
    provider: ProviderKind | "unknown",
    model: string,
    projectId: string | null,
    source: StatsUsageAnalyticsCostRow["source"],
    costUsd: number,
    costTurns: number,
  ) => {
    const key = `${hour}\u0000${provider}\u0000${model}\u0000${projectId ?? ""}\u0000${source}`;
    const existing = costs.get(key);
    if (existing) {
      existing.costUsd += costUsd;
      existing.turns += costTurns;
    } else {
      costs.set(key, { hour, provider, model, projectId, source, costUsd, turns: costTurns });
    }
  };

  const hourCache = new Map<string, string | null>();
  const cachedHourInstant = (rawHour: string | null): string | null => {
    if (rawHour === null) return null;
    let cached = hourCache.get(rawHour);
    if (cached === undefined) {
      cached = hourInstant(rawHour);
      hourCache.set(rawHour, cached);
    }
    return cached;
  };

  // Providers read from session files are left out of Qooqi's rows, which
  // would count the same sessions again.
  const fromFiles = new Set<string>(files?.providers ?? []);

  const tokens = new Map<string, Mutable<StatsUsageAnalyticsTokenRow>>();
  const providersWithTokens = new Set<ProviderKind>();
  const scratchPricedTokens = {
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
  };
  for (const row of input.tokenRows) {
    const hour = cachedHourInstant(row.hour);
    const total = Math.round(num(row.tokens));
    if (!hour || total <= 0) continue;
    const { provider, model } = identity(row.provider, row.model);
    if (fromFiles.size > 0 && fromFiles.has(provider)) continue;
    if (provider !== "unknown") providersWithTokens.add(provider);
    const projectId = projectFor(row.projectId, row.title);
    const origin = analyticsOrigin(row.origin);
    let costUsd = 0;
    let unpricedTokens = 0;
    let unsplitTokens = 0;
    if (!row.reported) {
      const split = Math.min(total, Math.max(0, Math.round(num(row.splitTokens))));
      let priced: number | null = null;
      if (split > 0) {
        const modelRate = lookupModelRate(model);
        if (modelRate) {
          const cacheRead = Math.min(split, Math.max(0, Math.round(num(row.splitCacheTokens))));
          const output = Math.min(
            split - cacheRead,
            Math.max(0, Math.round(num(row.outputTokens))),
          );
          const cacheWrite = Math.min(
            split - cacheRead - output,
            Math.max(0, Math.round(num(row.cacheWriteTokens))),
          );
          scratchPricedTokens.inputTokens = split - cacheRead - output - cacheWrite;
          scratchPricedTokens.cacheReadTokens = cacheRead;
          scratchPricedTokens.cacheWriteTokens = cacheWrite;
          scratchPricedTokens.outputTokens = output;
          priced = priceTokensWithRate(modelRate, scratchPricedTokens, row.promptTokens);
        }
      }
      costUsd = priced ?? 0;
      unpricedTokens = priced === null ? split : 0;
      unsplitTokens = total - split;
    }
    if (costUsd > 0) {
      addCost(hour, provider, model, projectId, "estimated", costUsd, 0);
    }
    const tokenKey = `${hour}\u0000${provider}\u0000${model}\u0000${projectId ?? ""}\u0000${origin}`;
    const cacheReadTokens = Math.min(total, Math.max(0, Math.round(num(row.cacheTokens))));
    const existingToken = tokens.get(tokenKey);
    if (existingToken) {
      existingToken.tokens += total;
      existingToken.cacheReadTokens += cacheReadTokens;
      existingToken.unpricedTokens += unpricedTokens;
      existingToken.unsplitTokens += unsplitTokens;
    } else {
      tokens.set(tokenKey, {
        hour,
        provider,
        model,
        projectId,
        origin,
        tokens: total,
        cacheReadTokens,
        unpricedTokens,
        unsplitTokens,
      });
    }
  }

  for (const row of files?.tokens ?? []) {
    if (row.provider !== "unknown") providersWithTokens.add(row.provider);
  }

  const turns = new Map<string, Mutable<StatsUsageAnalyticsTurnRow>>();
  const providersWithCompletedTurns = new Set<ProviderKind>();
  for (const row of input.turnRows) {
    const hour = cachedHourInstant(row.hour);
    const count = Math.round(num(row.turns));
    if (!hour || count <= 0) continue;
    const { provider, model } = identity(row.provider, row.model);
    if (fromFiles.size > 0 && fromFiles.has(provider)) continue;
    // Only a completed turn proves that a provider reports no usage: a running
    // turn has none yet, and one that failed early may never have emitted any.
    if (provider !== "unknown" && num(row.completedTurns) > 0) {
      providersWithCompletedTurns.add(provider);
    }
    const projectId = projectFor(row.projectId, row.title);
    const turnKey = `${hour}\u0000${provider}\u0000${model}\u0000${projectId ?? ""}`;
    const failedTurns = Math.min(count, Math.max(0, Math.round(num(row.failedTurns))));
    const existingTurn = turns.get(turnKey);
    if (existingTurn) {
      existingTurn.turns += count;
      existingTurn.failedTurns += failedTurns;
    } else {
      turns.set(turnKey, {
        hour,
        provider,
        model,
        projectId,
        turns: count,
        failedTurns,
      });
    }
  }

  for (const row of input.costRows) {
    const hour = cachedHourInstant(row.hour);
    const costUsd = num(row.costUsd);
    if (!hour || !(costUsd > 0)) continue;
    const { provider, model } = identity(row.provider, row.model);
    if (fromFiles.size > 0 && fromFiles.has(provider)) continue;
    const projectId = projectFor(row.projectId, row.title);
    const parts = reportedModelCosts(row, model);
    for (let index = 0; index < parts.length; index += 1) {
      const [name, amount] = parts[index]!;
      addCost(
        hour,
        provider,
        cachedRecapModelName(provider, name),
        projectId,
        "reported",
        amount,
        index === 0 ? row.turns : 0,
      );
    }
  }

  const mergedProjects = new Map<string, StatsUsageAnalyticsProject>(projects);
  for (const project of files?.projects ?? []) {
    mergedProjects.set(project.projectId, project);
  }

  return {
    generatedAt: new Date(input.nowMs).toISOString(),
    from: input.window.from,
    to: input.window.to,
    tokens: [...tokens.values(), ...(files?.tokens ?? [])],
    turns: [...turns.values(), ...(files?.turns ?? [])],
    costs: [...costs.values(), ...(files?.costs ?? [])],
    pricing: { status: input.prices.status, fetchedAt: input.prices.fetchedAt },
    scope: input.scope ?? "qooqi",
    sessionFileProviders: [...(files?.listedProviders ?? [])].toSorted(),
    projects: [...mergedProjects.values()].toSorted((left, right) =>
      LOCALE_COLLATOR.compare(left.title, right.title),
    ),
    unavailableProviders: [...providersWithCompletedTurns]
      .filter((provider) => !providersWithTokens.has(provider))
      .toSorted(),
  };
}

// ── Session files (the "This Mac" scope) ─────────────────────────────

/** A folder Qooqi knows: a real project (id and title) or a chat container (null). */
export interface ProjectRoot {
  readonly path: string;
  readonly project: StatsUsageAnalyticsProject | null;
}

interface PreparedProjectRoot extends ProjectRoot {
  readonly prefix: string;
}

const CLAUDE_WORKTREE_MARKER = `${nodePath.sep}.claude${nodePath.sep}worktrees${nodePath.sep}`;

/** A Claude Code worktree (`<repo>/.claude/worktrees/<name>`) counts as its repo. */
function repoDirectory(cwd: string): string {
  const index = cwd.indexOf(CLAUDE_WORKTREE_MARKER);
  return index > 0 ? cwd.slice(0, index) : cwd;
}

interface PreparedProjectRootIndex {
  readonly exact: ReadonlyMap<string, StatsUsageAnalyticsProject | null>;
  /** Only non-null project roots, stably ordered longest-path-first so first match wins. */
  readonly prefixes: ReadonlyArray<PreparedProjectRoot>;
}

function prepareProjectRoots(roots: ReadonlyArray<ProjectRoot>): PreparedProjectRootIndex {
  const exact = new Map<string, StatsUsageAnalyticsProject | null>();
  const prefixes: PreparedProjectRoot[] = [];
  for (const root of roots) {
    if (!exact.has(root.path)) {
      exact.set(root.path, root.project);
    }
    if (root.project !== null) {
      prefixes.push({ ...root, prefix: `${root.path}${nodePath.sep}` });
    }
  }
  prefixes.sort((left, right) => right.path.length - left.path.length);
  return { exact, prefixes };
}

/** The project a session's directory belongs to, else its own folder as a project. */
function projectForDirectory(
  cwd: string,
  roots: PreparedProjectRootIndex,
): StatsUsageAnalyticsProject | null {
  if (!cwd) return null;
  if (roots.exact.has(cwd)) return roots.exact.get(cwd) ?? null;
  for (const root of roots.prefixes) {
    if (cwd.startsWith(root.prefix)) return root.project;
  }
  // Clones and worktrees of one repo share its folder name, so they count as one.
  const name = nodePath.basename(repoDirectory(cwd));
  return name ? { projectId: `folder:${name}`, title: name } : null;
}

const QUARTER_HOUR_MS = 15 * 60 * 1000;

/** The Qooqi thread a session file belongs to. */
export interface SessionFileContext {
  readonly project: StatsUsageAnalyticsProject | null;
  readonly origin: StatsUsageAnalyticsOrigin;
}

type MutableTranscriptUsageRecord = {
  -readonly [K in keyof TranscriptUsageRecord]: K extends "tokens"
    ? Mutable<TranscriptUsageRecord["tokens"]>
    : TranscriptUsageRecord[K];
};

function mergeClaudeResponseInPlace(
  target: MutableTranscriptUsageRecord,
  next: TranscriptUsageRecord,
): void {
  const a = target.tokens;
  const b = next.tokens;
  const writes = Math.max(
    a.cacheWrite5mTokens + a.cacheWrite1hTokens,
    b.cacheWrite5mTokens + b.cacheWrite1hTokens,
  );
  const oneHour = Math.max(a.cacheWrite1hTokens, b.cacheWrite1hTokens);
  a.inputTokens = Math.max(a.inputTokens, b.inputTokens);
  a.outputTokens = Math.max(a.outputTokens, b.outputTokens);
  a.cacheReadTokens = Math.max(a.cacheReadTokens, b.cacheReadTokens);
  a.cacheWrite5mTokens = writes - oneHour;
  a.cacheWrite1hTokens = oneHour;
  target.fast = target.fast || next.fast;
  target.reportedCostUsd =
    target.reportedCostUsd === null || next.reportedCostUsd === null
      ? (target.reportedCostUsd ?? next.reportedCostUsd)
      : Math.max(target.reportedCostUsd, next.reportedCostUsd);
}

/**
 * Rows for the usage and turns in Claude Code's, Codex's and agy's own session files,
 * de-duplicated across files and priced per response.
 */
export function buildTranscriptRows(input: {
  readonly scan: TranscriptScan;
  readonly window: AnalyticsWindow;
  readonly prices: PriceTable;
  readonly projectRoots: ReadonlyArray<ProjectRoot>;
  /** Per file, the thread it belongs to; such a file's project and origin are its thread's. */
  readonly fileContexts?: ReadonlyArray<SessionFileContext | undefined>;
  /** Providers whose session files add to Qooqi's rows instead of replacing them. */
  readonly additive?: ReadonlySet<ProviderKind>;
}): SessionFileRows {
  const fromMs = Date.parse(input.window.from);
  const toMs = Date.parse(input.window.to);
  const seen = new Set<string>();
  const claudeResponses = new Map<string, TranscriptUsageRecord>();
  const claudeMerged = new Map<string, MutableTranscriptUsageRecord>();
  const codexLedgerTurns = new Map<number, Set<string>>();
  for (let fileIndex = 0; fileIndex < input.scan.files.length; fileIndex += 1) {
    const file = input.scan.files[fileIndex]!;
    for (const row of file) {
      if (row.kind !== "usage" || row.dedupeKey === null) continue;
      if (row.provider === "claudeAgent") {
        // Streamed blocks are cumulative and may be repeated after resume.
        const merged = claudeMerged.get(row.dedupeKey);
        if (merged) {
          mergeClaudeResponseInPlace(merged, row);
        } else {
          const first = claudeResponses.get(row.dedupeKey);
          if (!first) {
            claudeResponses.set(row.dedupeKey, row);
          } else {
            const clone: MutableTranscriptUsageRecord = { ...first, tokens: { ...first.tokens } };
            mergeClaudeResponseInPlace(clone, row);
            claudeMerged.set(row.dedupeKey, clone);
          }
        }
      } else if (row.provider === "codex" && row.codexTurnId) {
        let ledger = codexLedgerTurns.get(fileIndex);
        if (!ledger) {
          ledger = new Set<string>();
          codexLedgerTurns.set(fileIndex, ledger);
        }
        ledger.add(row.codexTurnId);
      }
    }
  }
  const hasClaudeMerged = claudeMerged.size > 0;
  const preparedRoots = prepareProjectRoots(input.projectRoots);
  const projects = new Map<string, StatsUsageAnalyticsProject>();
  const projectByCwd = new Map<string, StatsUsageAnalyticsProject | null>();
  const projectIdFor = (cwd: string): string | null => {
    let project = projectByCwd.get(cwd);
    if (project === undefined) {
      project = projectForDirectory(cwd, preparedRoots);
      projectByCwd.set(cwd, project);
    }
    if (project && !projects.has(project.projectId)) projects.set(project.projectId, project);
    return project?.projectId ?? null;
  };

  let lastQuarterIndex = Number.NaN;
  let lastQuarterIso = "";
  const quarterHourCache = new Map<number, string>();
  const utcHourCached = (timestampMs: number): string => {
    const quarterIndex = Math.floor(timestampMs / QUARTER_HOUR_MS);
    if (quarterIndex === lastQuarterIndex) return lastQuarterIso;
    let iso = quarterHourCache.get(quarterIndex);
    if (iso === undefined) {
      iso = new Date(quarterIndex * QUARTER_HOUR_MS).toISOString();
      quarterHourCache.set(quarterIndex, iso);
    }
    lastQuarterIndex = quarterIndex;
    lastQuarterIso = iso;
    return iso;
  };

  const modelNameCache = new Map<ProviderKind, Map<string, string>>();
  const cachedModelName = (provider: ProviderKind, rawModel: string): string => {
    let byModel = modelNameCache.get(provider);
    let cached = byModel?.get(rawModel);
    if (cached === undefined) {
      cached = recapModelName(provider, rawModel);
      if (!byModel) {
        byModel = new Map();
        modelNameCache.set(provider, byModel);
      }
      byModel.set(rawModel, cached);
    }
    return cached;
  };
  const rateCache = new Map<string, ModelRate | null>();
  const priceUsageCached = (record: TranscriptUsageRecord): number | null => {
    if (record.reportedCostUsd !== null) return record.reportedCostUsd;
    const lookupKey = record.priceModel ?? record.model;
    let rate = rateCache.get(lookupKey);
    if (rate === undefined) {
      rate = lookupRate(input.prices.table, lookupKey);
      rateCache.set(lookupKey, rate);
    }
    return rate ? priceTranscriptUsageWithRate(rate, record) : null;
  };

  const tokens = new Map<string, Mutable<StatsUsageAnalyticsTokenRow>>();
  const turns = new Map<string, Mutable<StatsUsageAnalyticsTurnRow>>();
  const costs = new Map<string, Mutable<StatsUsageAnalyticsCostRow>>();
  const turnRow = (
    hour: string,
    provider: ProviderKind,
    model: string,
    projectId: string | null,
  ) => {
    const key = `${hour}\u0000${provider}\u0000${model}\u0000${projectId ?? ""}`;
    let row = turns.get(key);
    if (!row) {
      row = { hour, provider, model, projectId, turns: 0, failedTurns: 0 };
      turns.set(key, row);
    }
    return row;
  };

  for (let fileIndex = 0; fileIndex < input.scan.files.length; fileIndex += 1) {
    const file = input.scan.files[fileIndex]!;
    const context = input.fileContexts?.[fileIndex];
    const contextProjectId = context ? (context.project?.projectId ?? null) : undefined;
    if (context?.project && !projects.has(context.project.projectId)) {
      projects.set(context.project.projectId, context.project);
    }
    const projectOf = (cwd: string) =>
      contextProjectId !== undefined ? contextProjectId : projectIdFor(cwd);
    // A Claude prompt names no model; it takes the model of the response after it.
    type ClaudeTurn = {
      hour: string;
      cwd: string;
      row?: Mutable<StatsUsageAnalyticsTurnRow>;
      failed?: boolean;
    };
    let waiting: ClaudeTurn[] = [];
    let activeClaudeTurn: ClaudeTurn | undefined;
    let lastModel = "unknown";
    const settle = (rawModel: string) => {
      const model = cachedModelName("claudeAgent", rawModel);
      for (const turn of waiting) {
        turn.row = turnRow(turn.hour, "claudeAgent", model, projectOf(turn.cwd));
        turn.row.turns += 1;
      }
      waiting = [];
    };
    const ledgerTurns = codexLedgerTurns.get(fileIndex);
    const origin = context?.origin ?? null;
    const originSuffix = `\u0000${origin ?? ""}`;
    let lastTokenHour = "";
    let lastTokenProvider: ProviderKind | "" = "";
    let lastTokenModel = "";
    let lastTokenProjectId: string | null = null;
    let lastTokenKey = "";
    let lastTokenRow: Mutable<StatsUsageAnalyticsTokenRow> | undefined;
    let lastCostSource: StatsUsageAnalyticsCostRow["source"] | "" = "";
    let lastCostRow: Mutable<StatsUsageAnalyticsCostRow> | undefined;
    for (const original of file) {
      // A late ledger record supersedes the earlier snapshot in this same turn.
      if (
        original.kind === "usage" &&
        original.provider === "codex" &&
        original.dedupeKey === null &&
        original.codexTurnId &&
        ledgerTurns?.has(original.codexTurnId)
      )
        continue;
      const record =
        hasClaudeMerged &&
        original.kind === "usage" &&
        original.provider === "claudeAgent" &&
        original.dedupeKey !== null
          ? (claudeMerged.get(original.dedupeKey) ?? original)
          : original;
      if (record.dedupeKey !== null) {
        if (seen.has(record.dedupeKey)) continue;
        seen.add(record.dedupeKey);
      }
      if (
        record.kind === "usage" &&
        record.provider === "claudeAgent" &&
        record.model === "<synthetic>"
      ) {
        if (record.failed && activeClaudeTurn && !activeClaudeTurn.failed) {
          if (!activeClaudeTurn.row) settle("unknown");
          if (activeClaudeTurn.row) activeClaudeTurn.row.failedTurns += 1;
          activeClaudeTurn.failed = true;
        }
        continue;
      }
      if (record.kind === "usage" && record.model) lastModel = record.model;
      if (record.kind === "usage" && record.provider === "claudeAgent" && waiting.length > 0) {
        settle(record.model || lastModel);
      }
      if (record.kind === "turn" && record.provider === "claudeAgent") {
        activeClaudeTurn =
          record.timestampMs >= fromMs && record.timestampMs < toMs
            ? { hour: utcHourCached(record.timestampMs), cwd: record.cwd }
            : undefined;
        if (activeClaudeTurn) waiting.push(activeClaudeTurn);
        continue;
      }
      if (record.timestampMs < fromMs || record.timestampMs >= toMs) continue;
      const hour = utcHourCached(record.timestampMs);
      if (record.kind === "turn") {
        turnRow(
          hour,
          record.provider,
          cachedModelName(record.provider, record.model),
          projectOf(record.cwd),
        ).turns += 1;
        continue;
      }
      const model = cachedModelName(record.provider, record.model);
      const projectId = projectOf(record.cwd);
      if (record.failed) {
        turnRow(hour, record.provider, model, projectId).failedTurns += 1;
        continue;
      }
      const total = transcriptTokenTotal(record.tokens);
      if (total <= 0) continue;
      const cost = priceUsageCached(record);
      let tokenRow: Mutable<StatsUsageAnalyticsTokenRow> | undefined;
      if (
        lastTokenRow !== undefined &&
        hour === lastTokenHour &&
        record.provider === lastTokenProvider &&
        model === lastTokenModel &&
        projectId === lastTokenProjectId
      ) {
        tokenRow = lastTokenRow;
      } else {
        lastTokenHour = hour;
        lastTokenProvider = record.provider;
        lastTokenModel = model;
        lastTokenProjectId = projectId;
        lastTokenKey = `${hour}\u0000${record.provider}\u0000${model}\u0000${projectId ?? ""}`;
        const tokenRowKey = `${lastTokenKey}${originSuffix}`;
        tokenRow = tokens.get(tokenRowKey);
        if (!tokenRow) {
          tokenRow = {
            hour,
            provider: record.provider,
            model,
            projectId,
            origin,
            tokens: 0,
            cacheReadTokens: 0,
            unpricedTokens: 0,
            unsplitTokens: 0,
          };
          tokens.set(tokenRowKey, tokenRow);
        }
        lastTokenRow = tokenRow;
        lastCostSource = "";
        lastCostRow = undefined;
      }
      tokenRow.tokens += total;
      tokenRow.cacheReadTokens += record.tokens.cacheReadTokens;
      if (cost === null) tokenRow.unpricedTokens += total;
      if (cost !== null && cost > 0) {
        const source = record.reportedCostUsd === null ? "estimated" : "reported";
        let costRow: Mutable<StatsUsageAnalyticsCostRow> | undefined;
        if (lastCostRow !== undefined && source === lastCostSource) {
          costRow = lastCostRow;
        } else {
          const costKey = `${lastTokenKey}\u0000${source}`;
          costRow = costs.get(costKey);
          if (!costRow) {
            costRow = {
              hour,
              provider: record.provider,
              model,
              projectId,
              source,
              costUsd: 0,
              turns: 0,
            };
            costs.set(costKey, costRow);
          }
          lastCostSource = source;
          lastCostRow = costRow;
        }
        costRow.costUsd += cost;
      }
    }
    if (waiting.length > 0) settle(lastModel);
  }

  // An error can land in an hour whose prompt was in the hour before.
  for (const row of turns.values()) row.turns = Math.max(row.turns, row.failedTurns);
  // Prompts alone do not prove a readable usage history.
  const listed = new Set<ProviderKind>();
  for (const row of tokens.values()) {
    if (row.provider !== "unknown") listed.add(row.provider);
  }
  const kept = <Row extends { readonly provider: ProviderKind | "unknown" }>(
    rows: Iterable<Row>,
  ): Row[] => {
    const out: Row[] = [];
    for (const row of rows) {
      if (row.provider !== "unknown" && listed.has(row.provider)) out.push(row);
    }
    return out;
  };
  return {
    providers: [...listed].filter((provider) => !input.additive?.has(provider)).toSorted(),
    listedProviders: [...listed].toSorted(),
    tokens: kept(tokens.values()),
    turns: kept(turns.values()),
    costs: kept(costs.values()),
    projects: [...projects.values()],
  };
}

const isAntigravityRow = (row: Pick<TokenHourRow, "provider">) =>
  row.provider === "antigravity" || normalizeProviderKind(row.provider) === "antigravity";

/** The agy conversations behind the Antigravity rows. */
export function antigravityConversationIds(
  tokenRows: ReadonlyArray<TokenHourRow>,
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const row of tokenRows) {
    if (!row.conversationId) continue;
    const id = nonEmptyString(row.conversationId);
    if (id && isAntigravityRow(row)) ids.add(id);
  }
  return ids;
}

/**
 * The "Qooqi" scope with agy's own counts: rows of Antigravity threads whose
 * conversation this machine has are replaced by that conversation's usage, under the
 * thread's project and its most used origin. Turns stay Qooqi's own.
 */
export function replaceAntigravityRows(input: {
  readonly tokenRows: ReadonlyArray<TokenHourRow>;
  readonly conversations: ReadonlyMap<string, ReadonlyArray<TranscriptRecord>>;
  readonly window: AnalyticsWindow;
  readonly prices: PriceTable;
}): {
  readonly tokenRows: ReadonlyArray<TokenHourRow>;
  readonly sessionFiles: SessionFileRows;
} {
  if (input.conversations.size === 0) {
    return { tokenRows: input.tokenRows, sessionFiles: EMPTY_SESSION_FILE_ROWS };
  }
  // A file has no Qooqi turn ids. Keep a conversation with a reported cost
  // intact instead of estimating the same requests a second time.
  const reported = new Set<string>();
  for (const row of input.tokenRows) {
    if (!row.reported || !row.conversationId) continue;
    const id = nonEmptyString(row.conversationId);
    if (id && isAntigravityRow(row)) reported.add(id);
  }
  const from = Date.parse(input.window.from);
  const to = Date.parse(input.window.to);
  const usable = new Set<string>();
  for (const [id, file] of input.conversations) {
    if (
      !reported.has(id) &&
      file.some(
        (row) =>
          row.kind === "usage" &&
          !row.failed &&
          row.timestampMs >= from &&
          row.timestampMs < to &&
          transcriptTokenTotal(row.tokens) > 0,
      )
    )
      usable.add(id);
  }
  if (usable.size === 0) {
    return { tokenRows: input.tokenRows, sessionFiles: EMPTY_SESSION_FILE_ROWS };
  }
  const kept: TokenHourRow[] = [];
  const threads = new Map<
    string,
    {
      project: StatsUsageAnalyticsProject | null;
      firstOrigin: StatsUsageAnalyticsOrigin;
      user: number;
      automation: number;
      agent: number;
    }
  >();
  for (const row of input.tokenRows) {
    const id = row.conversationId ? nonEmptyString(row.conversationId) : null;
    if (!id || !usable.has(id) || !isAntigravityRow(row)) {
      kept.push(row);
      continue;
    }
    const origin = analyticsOrigin(row.origin);
    let thread = threads.get(id);
    if (!thread) {
      thread = { project: null, firstOrigin: origin, user: 0, automation: 0, agent: 0 };
      threads.set(id, thread);
    }
    if (!thread.project) {
      const projectId = nonEmptyString(row.projectId);
      const title = nonEmptyString(row.title);
      if (projectId && title) thread.project = { projectId, title };
    }
    thread[origin] += Math.max(0, num(row.tokens));
  }
  const files: Array<ReadonlyArray<TranscriptRecord>> = [];
  const fileContexts: SessionFileContext[] = [];
  for (const [id, thread] of threads) {
    files.push(input.conversations.get(id) ?? []);
    let bestOrigin = thread.firstOrigin;
    let bestTokens = thread[bestOrigin];
    if (thread.user > bestTokens) {
      bestOrigin = "user";
      bestTokens = thread.user;
    }
    if (thread.automation > bestTokens) {
      bestOrigin = "automation";
      bestTokens = thread.automation;
    }
    if (thread.agent > bestTokens) {
      bestOrigin = "agent";
    }
    fileContexts.push({ project: thread.project, origin: bestOrigin });
  }
  const rows = buildTranscriptRows({
    scan: { files },
    window: input.window,
    prices: input.prices,
    projectRoots: [],
    fileContexts,
  });
  return {
    tokenRows: kept,
    sessionFiles: {
      providers: [],
      listedProviders: [],
      tokens: rows.tokens,
      turns: [],
      costs: rows.costs,
      projects: rows.projects,
    },
  };
}

/** True when a session-file response needs the price list. */
function scanNeedsPrices(scan: TranscriptScan): boolean {
  return scan.files.some((file) =>
    file.some((record) => record.kind === "usage" && record.reportedCostUsd === null),
  );
}

// ── Service ────────────────────────────────────────────────────────────

export interface UsageAnalyticsQueryShape {
  readonly getUsageAnalytics: (
    input: StatsGetUsageAnalyticsInput,
  ) => Effect.Effect<StatsGetUsageAnalyticsResult, unknown>;
}

export class UsageAnalyticsQuery extends ServiceMap.Service<
  UsageAnalyticsQuery,
  UsageAnalyticsQueryShape
>()("qooqi/usageAnalyticsStats/UsageAnalyticsQuery") {}

// agy's conversations add to Qooqi's rows: an account with its own home folder keeps its
// conversations where they are not read, so its chats keep Qooqi's figure.
const ADDITIVE_SESSION_FILES: ReadonlySet<ProviderKind> = new Set(["antigravity"]);

const NOT_NEEDED: PriceTable = { table: new Map(), status: "unavailable", fetchedAt: null };
const NO_PRICES: UsagePricingSource = { load: async () => NOT_NEEDED };

const NO_SESSION_FILES: TranscriptUsageReader = {
  scan: async () => ({ files: [] }),
};

export const makeUsageAnalyticsQuery = (
  options: {
    readonly now?: () => number;
    readonly pricing?: UsagePricingSource;
    readonly sessionFiles?: TranscriptUsageReader;
  } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = options.now ?? Date.now;
    const pricing = options.pricing ?? NO_PRICES;
    const sessionFiles = options.sessionFiles ?? NO_SESSION_FILES;

    // Folders Qooqi knows, to put session-file usage under its projects.
    const queryProjectRoots = () => sql<{
      readonly path: string | null;
      readonly projectId: string;
      readonly title: string | null;
      readonly kind: string | null;
    }>`
      SELECT p.workspace_root AS path, p.project_id AS projectId, p.title AS title, p.kind AS kind
      FROM projection_projects p
      WHERE p.deleted_at IS NULL
      UNION
      SELECT t.worktree_path, p.project_id, p.title, p.kind
      FROM projection_threads t
      JOIN projection_projects p ON p.project_id = t.project_id AND p.deleted_at IS NULL
      WHERE t.worktree_path IS NOT NULL
    `;

    // Only real projects get a row; per-chat and Studio containers do not rank.
    const realProjectJoin = (projectIdColumn: string) =>
      sql.literal(`
        LEFT JOIN projection_projects p
          ON p.project_id = ${projectIdColumn}
         AND p.kind = 'project'
         AND p.deleted_at IS NULL
      `);

    const fallbackProviderExpr = sql.literal(`COALESCE(
      tm.provider,
      CASE WHEN tm.instanceId = td.session_instance_id THEN td.session_provider ELSE tm.instanceId END,
      td.th_provider,
      CASE WHEN td.th_instance_id = td.session_instance_id THEN td.session_provider ELSE td.th_instance_id END,
      td.session_provider
    )`);
    const resolvedProviderExpr = sql.literal(`COALESCE(
      c.payload_provider,
      tm.provider,
      CASE WHEN tm.instanceId = td.session_instance_id THEN td.session_provider ELSE tm.instanceId END,
      td.th_provider,
      CASE WHEN td.th_instance_id = td.session_instance_id THEN td.session_provider ELSE td.th_instance_id END,
      td.session_provider
    )`);
    const resolvedTokenModelExpr = sql.literal(`CASE
      WHEN completion.turn_id IS NULL THEN r.model
      WHEN completion.provider IS NULL OR completion.provider = r.provider
        THEN COALESCE(completion.model, 'unknown')
      ELSE 'unknown'
    END`);

    // Deltas need each thread's full history (see tokenDeltaCtes), so the scope is
    // every thread with token activity in the window and the time filter applies to
    // the computed delta rows. Purged threads are queried separately inside the same
    // transaction snapshot (queryArchivedTokens) to keep SQLite CTE/compound depth low.
    // Both branches share the turn attribution and Claude resume checks.
    // A non-null costUsd discriminates the reported-cost rows.
    const queryUsage = (window: AnalyticsWindow) => sql<TokenHourRow | CostHourRow>`
      WITH analytics_threads AS MATERIALIZED (
        SELECT t.thread_id
        FROM projection_threads t
        WHERE EXISTS (
          SELECT 1
          FROM projection_thread_activities a
          WHERE a.thread_id = t.thread_id
            AND a.created_at >= ${window.from}
            AND a.created_at < ${window.to}
            AND +a.kind IN ('context-window.updated', 'turn.completed')
        )
      ),
      ${tokenDeltaCtes(sql, { threadIdsQuery: sql`SELECT thread_id FROM analytics_threads` })},
      -- Materialize once: cumulative, cost_rows, and unlinked_completions all
      -- read turn.completed rows, and checking json_valid once per row avoids
      -- re-validating payload_json 5x per row.
      completed AS (
        SELECT
          a.thread_id,
          a.turn_id,
          a.created_at,
          a.sequence,
          a.activity_id,
          CASE WHEN json_valid(a.payload_json)
            THEN json_extract(a.payload_json, '$.totalCostUsd') END AS turn_cost,
          CASE WHEN json_valid(a.payload_json)
            THEN json_extract(a.payload_json, '$.cumulativeCostUsd') END AS cumulative_cost,
          CASE WHEN json_valid(a.payload_json)
            THEN json_extract(a.payload_json, '$.provider') END AS payload_provider,
          CASE WHEN json_valid(a.payload_json)
            THEN json_extract(a.payload_json, '$.tokenAccountingVersion') END AS accounting_version,
          CASE WHEN json_valid(a.payload_json) AND json_type(a.payload_json, '$.modelUsage') = 'object'
            THEN json_extract(a.payload_json, '$.modelUsage') END AS model_usage
        FROM projection_thread_activities a
        WHERE a.kind = 'turn.completed'
          AND a.thread_id IN (SELECT thread_id FROM analytics_threads)
      ),
      cumulative AS (
        SELECT
          activity_id,
          thread_id,
          turn_id,
          created_at,
          cumulative_cost, payload_provider, accounting_version,
          -- Each provider keeps its own running total, so a thread that goes
          -- Cursor → Grok → Cursor compares each total with its own last one.
          LAG(cumulative_cost) OVER (
            PARTITION BY thread_id, COALESCE(payload_provider, '')
            ORDER BY
              CASE WHEN sequence IS NULL THEN 0 ELSE 1 END ASC,
              sequence ASC,
              created_at ASC,
              activity_id ASC
          ) AS previous_cost
        FROM completed
        WHERE typeof(cumulative_cost) IN ('integer', 'real')
      ),
      cost_rows AS (
        SELECT activity_id, thread_id, turn_id, created_at, turn_cost AS cost, payload_provider, accounting_version, model_usage
        FROM completed
        WHERE typeof(cumulative_cost) NOT IN ('integer', 'real')
          AND typeof(turn_cost) IN ('integer', 'real')
        UNION ALL
        SELECT
          activity_id,
          thread_id,
          turn_id,
          created_at,
          CASE
            WHEN previous_cost IS NULL OR cumulative_cost < previous_cost THEN cumulative_cost
            ELSE cumulative_cost - previous_cost
          END,
          payload_provider, accounting_version, NULL
        FROM cumulative
      ),
      -- A completion belongs to the provider that emitted it, even after a
      -- handoff or loss of the turn-start link. Never borrow another provider's model.
      -- Materialized once: referenced by both covered_turns and the final cost output.
      reported_costs AS (
        SELECT
          c.activity_id,
          c.thread_id,
          c.turn_id,
          c.created_at,
          c.cost,
          th.project_id,
          ${resolvedProviderExpr} AS provider,
          CASE
            WHEN tm.turn_id IS NOT NULL
              AND (c.payload_provider IS NULL OR c.payload_provider = ${fallbackProviderExpr})
              THEN tm.model
            WHEN tm.turn_id IS NULL AND c.model_usage IS NOT NULL
              THEN (SELECT CASE WHEN COUNT(*) = 1 THEN MAX(key) END FROM json_each(c.model_usage))
          END AS model,
          CASE WHEN ${resolvedProviderExpr} = 'claudeAgent'
            THEN c.model_usage END AS model_usage
        FROM cost_rows c
        JOIN projection_threads th ON th.thread_id = c.thread_id
        JOIN token_thread_defaults td ON td.thread_id = c.thread_id
        LEFT JOIN turn_model tm ON tm.thread_id = c.thread_id AND tm.turn_id = c.turn_id
        LEFT JOIN claude_resumed_first_turns resumed
          ON resumed.thread_id = c.thread_id AND resumed.turn_id = c.turn_id
        WHERE c.cost >= 0
          AND (
            COALESCE(${resolvedProviderExpr}, '') != 'claudeAgent'
            OR (c.accounting_version = 1 AND resumed.turn_id IS NULL)
          )
      ),
      -- Cost belongs to the entire turn, even when it spans several time buckets.
      covered_turns AS (
        SELECT DISTINCT thread_id, turn_id, provider
        FROM reported_costs WHERE turn_id IS NOT NULL
      ),
      -- Historical turns can be missing their start event. Attribute their
      -- tokens using only model evidence from that turn's completion.
      unlinked_completions AS (
        SELECT c.thread_id, c.turn_id, MIN(c.payload_provider) AS provider,
          CASE WHEN COUNT(DISTINCT c.payload_provider) <= 1 AND COUNT(DISTINCT m.key) = 1
            THEN MIN(m.key) END AS model
        FROM completed c
        LEFT JOIN turn_model tm ON tm.thread_id = c.thread_id AND tm.turn_id = c.turn_id
        LEFT JOIN json_each(c.model_usage) m
        WHERE c.turn_id IS NOT NULL AND tm.turn_id IS NULL
        GROUP BY c.thread_id, c.turn_id
      ),
      -- An Antigravity thread's resume cursor is its agy conversation ID: a JSON
      -- string, or an object in older rows (see readAntigravityResumeSessionId).
      agy_conversations AS (
        SELECT
          thread_id,
          CASE json_type(resume_cursor_json)
            WHEN 'text' THEN json_extract(resume_cursor_json, '$')
            WHEN 'object' THEN COALESCE(
              json_extract(resume_cursor_json, '$.sessionId'),
              json_extract(resume_cursor_json, '$.conversationId'),
              json_extract(resume_cursor_json, '$.providerThreadId'),
              json_extract(resume_cursor_json, '$.id')
            )
          END AS conversation_id
        FROM provider_session_runtime
        WHERE provider_name = 'antigravity'
          AND json_valid(resume_cursor_json)
          AND thread_id IN (SELECT thread_id FROM analytics_threads)
      )
      SELECT
        ${sql.literal(QUARTER_HOUR("r.created_at"))} AS hour,
        r.dispatch_origin AS origin,
        r.provider AS provider,
        ${resolvedTokenModelExpr} AS model,
        p.project_id AS projectId,
        p.title AS title,
        SUM(r.tokens) AS tokens,
        SUM(r.cache_tokens) AS cacheTokens,
        SUM(CASE WHEN r.output_tokens IS NOT NULL THEN r.tokens ELSE 0 END) AS splitTokens,
        SUM(CASE WHEN r.output_tokens IS NOT NULL THEN COALESCE(r.split_cache_tokens, 0) ELSE 0 END)
          AS splitCacheTokens,
        SUM(COALESCE(r.output_tokens, 0)) AS outputTokens,
        SUM(CASE WHEN r.output_tokens IS NOT NULL THEN COALESCE(r.cache_write_tokens, 0) ELSE 0 END)
          AS cacheWriteTokens,
        agy.conversation_id AS conversationId,
        NULL AS archivedAntigravityDigest,
        0 AS hasLegacyAntigravityArchive,
        covered.turn_id IS NOT NULL AS reported,
        CASE WHEN covered.turn_id IS NULL THEN r.prompt_tokens END AS promptTokens,
        NULL AS costUsd, NULL AS turns, NULL AS modelUsage
      FROM token_delta_rows r
      JOIN projection_threads t ON t.thread_id = r.thread_id
      LEFT JOIN covered_turns covered ON covered.thread_id = r.thread_id
        AND covered.turn_id = r.turn_id AND covered.provider = r.provider
      LEFT JOIN unlinked_completions completion ON completion.thread_id = r.thread_id
        AND completion.turn_id = r.turn_id
      LEFT JOIN agy_conversations agy ON agy.thread_id = r.thread_id
      ${realProjectJoin("t.project_id")}
      WHERE r.created_at >= ${window.from} AND r.created_at < ${window.to}
      GROUP BY
        hour,
        r.dispatch_origin,
        r.provider,
        ${resolvedTokenModelExpr},
        p.project_id,
        p.title,
        agy.conversation_id,
        covered.turn_id IS NOT NULL,
        CASE WHEN covered.turn_id IS NULL THEN r.prompt_tokens END
      UNION ALL
      -- Aggregate reported-cost turns that carry no per-model JSON breakdown in SQL,
      -- while keeping per-turn Claude modelUsage splits ungrouped via activity_id.
      SELECT
        ${sql.literal(QUARTER_HOUR("c.created_at"))} AS hour,
        NULL,
        c.provider,
        c.model,
        p.project_id,
        p.title,
        NULL AS tokens, NULL AS cacheTokens, NULL AS splitTokens, NULL AS splitCacheTokens,
        NULL AS outputTokens, NULL AS cacheWriteTokens, NULL AS conversationId,
        NULL AS archivedAntigravityDigest, NULL AS hasLegacyAntigravityArchive, NULL AS reported,
        NULL AS promptTokens,
        SUM(c.cost),
        COUNT(*),
        c.model_usage
      FROM reported_costs c
      ${realProjectJoin("c.project_id")}
      WHERE c.created_at >= ${window.from}
        AND c.created_at < ${window.to}
        AND c.cost > 0
      GROUP BY
        hour,
        c.provider,
        c.model,
        p.project_id,
        p.title,
        CASE WHEN c.model_usage IS NOT NULL THEN c.activity_id END
    `;

    // Purged threads count from the deletion archives inside the same transaction
    // snapshot as queryUsage, without inflating queryUsage's CTE/compound depth.
    const queryArchivedTokens = (window: AnalyticsWindow) => sql<TokenHourRow>`
      SELECT
        ${sql.literal(QUARTER_HOUR("r.created_at"))} AS hour,
        r.origin AS origin,
        r.provider AS provider,
        r.model AS model,
        p.project_id AS projectId,
        p.title AS title,
        SUM(r.tokens) AS tokens,
        0 AS cacheTokens,
        0 AS splitTokens,
        0 AS splitCacheTokens,
        0 AS outputTokens,
        0 AS cacheWriteTokens,
        NULL AS conversationId,
        r.archived_antigravity_digest AS archivedAntigravityDigest,
        MAX(CASE WHEN r.provider = 'antigravity'
          AND r.archived_antigravity_digest IS NULL THEN 1 ELSE 0 END) AS hasLegacyAntigravityArchive,
        0 AS reported,
        NULL AS promptTokens,
        NULL AS costUsd,
        NULL AS turns,
        NULL AS modelUsage
      FROM (
        -- The deletion archive keeps totals only, so its cache share is unknown.
        SELECT
          d.created_at,
          'user' AS origin,
          COALESCE(d.provider, 'unknown') AS provider,
          COALESCE(d.model, 'unknown') AS model,
          dt.project_id AS project_id,
          d.tokens AS tokens,
          d.antigravity_session_digest AS archived_antigravity_digest
        FROM profile_stats_deleted_tokens d
        LEFT JOIN profile_stats_deleted_threads dt ON dt.thread_id = d.thread_id
        WHERE d.created_at >= ${window.from}
          AND d.created_at < ${window.to}
          AND (COALESCE(d.provider, 'unknown') != 'claudeAgent' OR d.token_accounting_version = 1)
        UNION ALL
        SELECT
          d.created_at,
          d.dispatch_origin,
          d.provider,
          d.model,
          d.project_id,
          d.tokens,
          d.antigravity_session_digest
        FROM usage_analytics_deleted_tokens d
        WHERE d.created_at >= ${window.from}
          AND d.created_at < ${window.to}
      ) r
      ${realProjectJoin("r.project_id")}
      GROUP BY hour, r.origin, r.provider, r.model, p.project_id, p.title, r.archived_antigravity_digest
    `;

    // Turns requested in the window. Subagent (provider-native child) threads are
    // left out: their parent turn already covers that work.
    const queryTurns = (window: AnalyticsWindow) => sql<TurnHourRow>`
      WITH scoped_turns AS MATERIALIZED (
        SELECT
          pt.thread_id,
          pt.turn_id,
          pt.requested_at,
          pt.state,
          th.project_id,
          th.model_selection_json
        FROM projection_threads th
        CROSS JOIN projection_turns pt
          ON pt.thread_id = th.thread_id
         AND pt.requested_at >= ${window.from}
         AND pt.requested_at < ${window.to}
        WHERE pt.turn_id IS NOT NULL
          AND COALESCE(th.creation_source, '') != 'provider_native'
      ),
      scoped_threads AS MATERIALIZED (
        SELECT
          base.thread_id,
          s.provider_name AS session_provider,
          s.provider_instance_id AS session_instance_id,
          CASE WHEN base.valid_ms IS NOT NULL
            THEN json_extract(base.valid_ms, '$.provider') END AS th_provider,
          CASE WHEN base.valid_ms IS NOT NULL
            THEN json_extract(base.valid_ms, '$.instanceId') END AS th_instance_id,
          CASE WHEN base.valid_ms IS NOT NULL
            THEN json_extract(base.valid_ms, '$.model') END AS th_model
        FROM (
          SELECT
            thread_id,
            CASE
              WHEN model_selection_json IS NOT NULL AND json_valid(model_selection_json)
              THEN model_selection_json
            END AS valid_ms
          FROM scoped_turns
          GROUP BY thread_id
        ) base
        LEFT JOIN projection_thread_sessions s ON s.thread_id = base.thread_id
      ),
      turn_model AS MATERIALIZED (
        ${turnModelSelectionCte(sql, {
          threadIdsQuery: sql`SELECT thread_id FROM scoped_threads`,
        })}
      ),
      unlinked_turns AS MATERIALIZED (
        SELECT st.thread_id, st.turn_id
        FROM scoped_turns st
        LEFT JOIN turn_model tm ON tm.thread_id = st.thread_id AND tm.turn_id = st.turn_id
        WHERE tm.turn_id IS NULL
      ),
      -- Imported and interrupted turns can lose their turn-start link. The
      -- completion still identifies the provider before a later handoff.
      -- Only probe turn.completed via (kind, thread_id) index for turns that
      -- actually lack a turn_model link.
      finished AS (
        SELECT a.thread_id, a.turn_id, MAX(json_extract(a.payload_json, '$.provider')) AS provider,
          CASE WHEN COUNT(*) = 1 AND json_type(a.payload_json, '$.modelUsage') = 'object'
            THEN (SELECT CASE WHEN COUNT(*) = 1 THEN MAX(key) END
                  FROM json_each(a.payload_json, '$.modelUsage')) END AS model
        FROM projection_thread_activities a
        JOIN unlinked_turns ut ON ut.thread_id = a.thread_id AND ut.turn_id = a.turn_id
        WHERE a.kind = 'turn.completed'
          AND a.thread_id IN (SELECT DISTINCT thread_id FROM unlinked_turns)
          AND a.created_at >= ${window.from}
          AND json_valid(a.payload_json)
        GROUP BY a.thread_id, a.turn_id
      )
      -- Attribute first, then group: grouping by an alias that shares a name with a
      -- joined column would group by that column instead.
      SELECT
        hour,
        provider,
        model,
        projectId,
        title,
        COUNT(*) AS turns,
        SUM(CASE WHEN state = 'error' THEN 1 ELSE 0 END) AS failedTurns,
        SUM(CASE WHEN state = 'completed' THEN 1 ELSE 0 END) AS completedTurns
      FROM (
        SELECT
          ${sql.literal(QUARTER_HOUR("pt.requested_at"))} AS hour,
          COALESCE(
            f.provider,
            tm.provider,
            CASE WHEN tm.instanceId = td.session_instance_id THEN td.session_provider ELSE tm.instanceId END,
            td.th_provider,
            CASE WHEN td.th_instance_id = td.session_instance_id THEN td.session_provider ELSE td.th_instance_id END,
            td.session_provider
          ) AS provider,
          CASE WHEN f.turn_id IS NOT NULL THEN f.model ELSE COALESCE(tm.model, td.th_model) END AS model,
          p.project_id AS projectId,
          p.title AS title,
          pt.state AS state
        FROM scoped_turns pt
        JOIN scoped_threads td ON td.thread_id = pt.thread_id
        LEFT JOIN turn_model tm ON tm.thread_id = pt.thread_id AND tm.turn_id = pt.turn_id
        LEFT JOIN finished f ON tm.turn_id IS NULL AND f.thread_id = pt.thread_id AND f.turn_id = pt.turn_id
        ${realProjectJoin("pt.project_id")}
      )
      GROUP BY hour, provider, model, projectId, title
    `;

    const getUsageAnalytics: UsageAnalyticsQueryShape["getUsageAnalytics"] = (input) =>
      Effect.gen(function* () {
        const window = resolveUsageAnalyticsWindow(input);
        const scope = input.scope ?? "qooqi";
        if ("error" in window) {
          return yield* Effect.fail(
            new WsRpcError({ message: window.error, code: "INVALID_INPUT", retryable: false }),
          );
        }
        // One transaction so every part reads the same snapshot.
        const rows = yield* sql.withTransaction(
          Effect.all({
            usage: queryUsage(window),
            archivedTokens: queryArchivedTokens(window),
            turnRows: queryTurns(window),
            projectRoots: scope === "mac" ? queryProjectRoots() : Effect.succeed([]),
          }),
        );
        const tokenRows: TokenHourRow[] = [...rows.archivedTokens];
        const costRows: CostHourRow[] = [];
        for (const row of rows.usage) {
          if (row.costUsd === null) tokenRows.push(row);
          else costRows.push(row);
        }
        const scan =
          scope === "mac"
            ? yield* Effect.promise(() => sessionFiles.scan(Date.parse(window.from)))
            : null;
        // Qooqi's Antigravity chats take agy's counts in both scopes.
        const conversationIds = antigravityConversationIds(tokenRows);
        const readConversations = sessionFiles.readAntigravityConversations;
        const conversations =
          conversationIds.size > 0 && readConversations
            ? yield* Effect.promise(() => readConversations(conversationIds))
            : new Map<string, ReadonlyArray<TranscriptRecord>>();

        // The price list is only needed, and only downloaded, when something
        // without a reported cost has tokens to price.
        const prices =
          tokenRows.some((row) => !row.reported && row.splitTokens > 0) ||
          (scan !== null && scanNeedsPrices(scan)) ||
          conversations.size > 0
            ? yield* Effect.promise(() => pricing.load())
            : NOT_NEEDED;
        const projectRoots: ProjectRoot[] = [];
        for (const root of rows.projectRoots) {
          const path = nonEmptyString(root.path);
          const title = nonEmptyString(root.title);
          if (!path) continue;
          projectRoots.push({
            path: nodePath.resolve(path),
            project: root.kind === "project" && title ? { projectId: root.projectId, title } : null,
          });
        }
        const replaced =
          conversations.size > 0
            ? replaceAntigravityRows({
                tokenRows,
                conversations,
                window,
                prices,
              })
            : null;
        let files = replaced?.sessionFiles;
        if (scan) {
          // On this Mac, agy adds the conversations Qooqi did not start; its own chats
          // are counted above, with Qooqi's figure where agy has no record of them.
          const archivedDigests = new Set(
            tokenRows.map((row) => row.archivedAntigravityDigest).filter(Boolean),
          );
          // A legacy archive has no session association. In that window keep
          // Qooqi's historical counts instead of guessing which files overlap.
          const hasLegacyArchive = tokenRows.some((row) => row.hasLegacyAntigravityArchive === 1);
          const others = scan.files.filter((_, index) => {
            const id = scan.sessionIds?.[index];
            return (
              !id ||
              (!hasLegacyArchive &&
                !conversationIds.has(id) &&
                (archivedDigests.size === 0 || !archivedDigests.has(antigravitySessionDigest(id))))
            );
          });
          const fromScan = buildTranscriptRows({
            scan: { files: others },
            window,
            prices,
            projectRoots,
            additive: ADDITIVE_SESSION_FILES,
          });
          files = replaced
            ? {
                ...fromScan,
                listedProviders: [
                  ...new Set([
                    ...fromScan.listedProviders,
                    ...(replaced.sessionFiles.tokens.length > 0 ? ["antigravity" as const] : []),
                  ]),
                ],
                tokens: [...fromScan.tokens, ...replaced.sessionFiles.tokens],
                costs: [...fromScan.costs, ...replaced.sessionFiles.costs],
                projects: [...fromScan.projects, ...replaced.sessionFiles.projects],
              }
            : fromScan;
        }
        return buildUsageAnalytics({
          window,
          turnRows: rows.turnRows,
          costRows,
          tokenRows: replaced?.tokenRows ?? tokenRows,
          prices,
          nowMs: now(),
          scope,
          ...(files ? { sessionFiles: files } : {}),
        });
      });

    return { getUsageAnalytics } satisfies UsageAnalyticsQueryShape;
  });

export const UsageAnalyticsQueryLive = Layer.effect(
  UsageAnalyticsQuery,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    return yield* makeUsageAnalyticsQuery({
      pricing: makeUsagePricingSource({ stateDir: config.stateDir }),
      sessionFiles: makeTranscriptUsageReader(
        defaultTranscriptRoots(config.homeDir, config.stateDir),
      ),
    });
  }),
);
