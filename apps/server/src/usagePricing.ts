// FILE: usagePricing.ts
// Purpose: API list prices per model, to estimate what Qooqi usage would cost
// for providers that report no cost of their own (Codex). Rates come from
// LiteLLM's public model price table; it is downloaded
// at most once a day and kept in the state folder so prices still load offline.
// Layer: server usage pricing (pure pricing plus a small file-cached loader).

import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import nodePath from "node:path";

import type { StatsUsageAnalyticsPricingStatus } from "@qooqi/contracts";
import { Effect } from "effect";

import { writeFileStringAtomically } from "./atomicWrite";
import {
  discardResponseBody,
  readResponseTextWithinLimit,
  ResponseBodyTooLargeError,
} from "./httpResponseBounds";
import { type TranscriptUsageRecord, transcriptPromptTokens } from "./transcriptUsageParsers";

export const LITELLM_PRICES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const REFRESH_AFTER_MS = 24 * 60 * 60 * 1000;
// After a failed download, wait before trying again instead of on every request.
const RETRY_AFTER_MS = 15 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024;
const MAX_STORED_DOCUMENT_BYTES = 16 * 1024 * 1024;
const EMPTY_TIERS: ReadonlyArray<{ readonly aboveTokens: number; readonly rates: Rates }> = [];
const MODEL_DATE_SUFFIX_PATTERN = /-\d{8}$/u;
// A real table has thousands of models; fewer means a broken download.
const MIN_PRICED_MODELS = 100;

/** USD per token. */
export interface Rates {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  /** 5-minute cache writes, the default lifetime. */
  readonly cacheWrite: number;
  readonly cacheWrite1h: number;
}

export interface ModelRate extends Rates {
  /** Higher rates for prompts above `aboveTokens`, smallest threshold first. */
  readonly tiers: ReadonlyArray<{ readonly aboveTokens: number; readonly rates: Rates }>;
  /** Multiple of the rates billed in fast mode; 1 when the model has none. */
  readonly fastMultiplier: number;
}

export type RateTable = ReadonlyMap<string, ModelRate>;

/** Tokens of one model. The four parts are disjoint. */
export interface PricedTokens {
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function bareName(key: string): string {
  const slash = key.lastIndexOf("/");
  return slash === -1 ? key : key.slice(slash + 1);
}

function sameRates(left: Rates, right: Rates): boolean {
  return (
    left.input === right.input &&
    left.output === right.output &&
    left.cacheRead === right.cacheRead &&
    left.cacheWrite === right.cacheWrite &&
    left.cacheWrite1h === right.cacheWrite1h
  );
}

function sameRate(left: ModelRate, right: ModelRate): boolean {
  if (
    !sameRates(left, right) ||
    left.fastMultiplier !== right.fastMultiplier ||
    left.tiers.length !== right.tiers.length
  ) {
    return false;
  }
  for (let index = 0; index < left.tiers.length; index += 1) {
    const leftTier = left.tiers[index]!;
    const rightTier = right.tiers[index]!;
    if (
      leftTier.aboveTokens !== rightTier.aboveTokens ||
      !sameRates(leftTier.rates, rightTier.rates)
    ) {
      return false;
    }
  }
  return true;
}

const TIER_KEY = /^(.+)_above_(\d+)k_tokens$/u;

/** One rate set from LiteLLM field names, falling back to `base` where a tier omits one. */
function readRates(
  key: string,
  field: (name: string) => number | null,
  base?: Rates,
): Rates | null {
  const input = field("input_cost_per_token") ?? base?.input ?? null;
  const output = field("output_cost_per_token") ?? base?.output ?? null;
  if (input === null || output === null) return null;
  const cacheWrite = field("cache_creation_input_token_cost") ?? base?.cacheWrite ?? input;
  return {
    input,
    output,
    // Cached input without its own price is priced as plain input, not as free.
    cacheRead: field("cache_read_input_token_cost") ?? base?.cacheRead ?? input,
    cacheWrite,
    // Anthropic bills 1-hour cache writes at twice the input rate.
    cacheWrite1h:
      field("cache_creation_input_token_cost_above_1hr") ??
      base?.cacheWrite1h ??
      (bareName(key).startsWith("claude") ? input * 2 : cacheWrite),
  };
}

function parseEntry(key: string, entry: Record<string, unknown>): ModelRate | null {
  const base = readRates(key, (name) => finite(entry[name]));
  if (!base) return null;
  let tierFields: Map<number, Map<string, number>> | null = null;
  for (const name in entry) {
    if (!name.endsWith("k_tokens") || !Object.prototype.hasOwnProperty.call(entry, name)) {
      continue;
    }
    const rate = finite(entry[name]);
    if (rate === null) continue;
    const match = TIER_KEY.exec(name);
    if (!match) continue;
    const threshold = Number(match[2]) * 1000;
    if (tierFields === null) tierFields = new Map<number, Map<string, number>>();
    let fields = tierFields.get(threshold);
    if (!fields) {
      fields = new Map<string, number>();
      tierFields.set(threshold, fields);
    }
    fields.set(match[1]!, rate);
  }
  let tiers: ReadonlyArray<{ readonly aboveTokens: number; readonly rates: Rates }> = EMPTY_TIERS;
  if (tierFields !== null) {
    tiers = [...tierFields.entries()]
      .toSorted(([left], [right]) => left - right)
      .flatMap(([aboveTokens, fields]) => {
        const rates = readRates(key, (name) => fields.get(name) ?? null, base);
        return rates ? [{ aboveTokens, rates }] : [];
      });
  }
  const fast = finite(record(entry.provider_specific_entry)?.fast);
  return { ...base, tiers, fastMultiplier: fast !== null && fast > 0 ? fast : 1 };
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

/**
 * The LiteLLM document as a rate table. Keys are lowercased; a bare model name
 * (`gpt-5` for `openai/gpt-5`) is added only when no entry already uses it and
 * every qualified entry agrees on its price. A model without both an input and
 * an output price is left out: half a price would quietly under-report.
 */
export function parseRateTable(document: unknown): RateTable {
  const table = new Map<string, ModelRate>();
  if (typeof document !== "object" || document === null) return table;
  for (const [name, raw] of Object.entries(document as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const key = name.trim().toLowerCase();
    const rate = key ? parseEntry(key, raw as Record<string, unknown>) : null;
    if (rate) table.set(key, rate);
  }
  const aliases = new Map<string, ModelRate | null>();
  for (const [key, rate] of table) {
    const alias = bareName(key);
    if (!alias || alias === key || table.has(alias)) continue;
    const held = aliases.get(alias);
    if (held === undefined) aliases.set(alias, rate);
    else if (held !== null && !sameRate(held, rate)) aliases.set(alias, null);
  }
  for (const [alias, rate] of aliases) if (rate) table.set(alias, rate);
  return table;
}

// Never priced: locally generated messages, and bare family names that could
// be any generation.
const UNPRICEABLE = new Set(["<synthetic>", "synthetic", "opus", "sonnet", "haiku", "fable"]);

export function lookupRate(table: RateTable, model: string): ModelRate | null {
  // `claude-sonnet-5[1m]` is a context variant of the same model.
  let key = model.trim().toLowerCase();
  const bracket = key.indexOf("[");
  if (bracket !== -1) key = key.slice(0, bracket);
  if (!key || UNPRICEABLE.has(bareName(key))) return null;
  // A dated snapshot (`…-20260101`) falls back to the undated name. A Gemini model
  // that resellers list at different prices has no bare name; it takes the price of
  // Google's own API (LiteLLM's `gemini/` entries).
  const direct = table.get(key);
  if (direct !== undefined) return direct;
  const undated =
    key.length >= 10 && key.charCodeAt(key.length - 9) === 45
      ? key.replace(MODEL_DATE_SUFFIX_PATTERN, "")
      : key;
  return (
    (undated !== key ? table.get(undated) : undefined) ??
    (undated.startsWith("gemini-") ? table.get(`gemini/${undated}`) : undefined) ??
    null
  );
}

function ratesForPrompt(rate: ModelRate, prompt: number | null): Rates {
  let rates: Rates = rate;
  if (prompt !== null) {
    for (const tier of rate.tiers) if (prompt > tier.aboveTokens) rates = tier.rates;
  }
  return rates;
}

/** Price tokens using an already-resolved ModelRate (avoids repeated map/regex lookup). */
export function priceTokensWithRate(
  modelRate: ModelRate,
  tokens: PricedTokens,
  promptTokens: number | null = null,
): number {
  const rate = ratesForPrompt(modelRate, promptTokens);
  return (
    tokens.inputTokens * rate.input +
    tokens.cacheReadTokens * rate.cacheRead +
    tokens.cacheWriteTokens * rate.cacheWrite +
    tokens.outputTokens * rate.output
  );
}

/** Aggregated tokens can use a tier only when every request has the same known prompt size. */
export function priceTokens(
  table: RateTable,
  model: string,
  tokens: PricedTokens,
  promptTokens: number | null = null,
): number | null {
  const modelRate = lookupRate(table, model);
  if (!modelRate) return null;
  return priceTokensWithRate(modelRate, tokens, promptTokens);
}

/** Price a transcript usage record using an already-resolved ModelRate. */
export function priceTranscriptUsageWithRate(
  rate: ModelRate,
  usage: TranscriptUsageRecord,
): number {
  if (usage.reportedCostUsd !== null) return usage.reportedCostUsd;
  const rates = ratesForPrompt(rate, transcriptPromptTokens(usage.tokens));
  const tokens = usage.tokens;
  const cost =
    tokens.inputTokens * rates.input +
    tokens.cacheReadTokens * rates.cacheRead +
    tokens.cacheWrite5mTokens * rates.cacheWrite +
    tokens.cacheWrite1hTokens * rates.cacheWrite1h +
    tokens.outputTokens * rates.output;
  return cost * (usage.fast ? rate.fastMultiplier : 1);
}

/**
 * One response from a session file: the file's own cost when it has one, else
 * its tokens at the model's rates, with the long-prompt tier, 1-hour cache
 * writes and fast mode priced at their own rates. Null when the model has no price.
 */
export function priceTranscriptUsage(
  table: RateTable,
  usage: TranscriptUsageRecord,
): number | null {
  if (usage.reportedCostUsd !== null) return usage.reportedCostUsd;
  const rate = lookupRate(table, usage.priceModel ?? usage.model);
  if (!rate) return null;
  return priceTranscriptUsageWithRate(rate, usage);
}

// ── Loader ───────────────────────────────────────────────────────────────

export interface PriceTable {
  readonly table: RateTable;
  readonly status: StatsUsageAnalyticsPricingStatus;
  readonly fetchedAt: string | null;
}

export interface UsagePricingSource {
  readonly load: () => Promise<PriceTable>;
}

interface StoredPrices {
  readonly fetchedAt: string;
  readonly document: unknown;
}

const UNAVAILABLE: PriceTable = { table: new Map(), status: "unavailable", fetchedAt: null };

async function downloadPrices(): Promise<unknown> {
  const response = await fetch(LITELLM_PRICES_URL, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    await discardResponseBody(response);
    throw new Error(`Price table request failed: ${response.status}`);
  }
  let body: string;
  try {
    body = await readResponseTextWithinLimit(response, MAX_DOCUMENT_BYTES);
  } catch (error) {
    if (error instanceof ResponseBodyTooLargeError) {
      throw new Error("Price table is too large.", { cause: error });
    }
    throw error;
  }
  return JSON.parse(body) as unknown;
}

export function makeUsagePricingSource(options: {
  readonly stateDir: string;
  readonly fetchDocument?: () => Promise<unknown>;
  readonly now?: () => number;
}): UsagePricingSource {
  const filePath = nodePath.join(options.stateDir, "usage-pricing", "litellm-prices.json");
  const now = options.now ?? Date.now;
  const fetchDocument = options.fetchDocument ?? downloadPrices;

  let current: PriceTable | null = null;
  let currentFetchedMs = 0;
  let lastAttemptMs = Number.NEGATIVE_INFINITY;
  let storedRead = false;
  let inFlight: Promise<PriceTable> | null = null;

  const readStored = async (): Promise<void> => {
    storedRead = true;
    let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
    try {
      const info = await fs.lstat(filePath);
      if (!info.isFile() || info.size === 0 || info.size > MAX_STORED_DOCUMENT_BYTES) return;
      const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
      handle = await fs.open(filePath, openFlags);
      const fdInfo = await handle.stat();
      if (!fdInfo.isFile() || fdInfo.size === 0 || fdInfo.size > MAX_STORED_DOCUMENT_BYTES) return;
      const buffer = Buffer.allocUnsafe(fdInfo.size);
      let offset = 0;
      while (offset < fdInfo.size) {
        const { bytesRead } = await handle.read(buffer, offset, fdInfo.size - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const stored = JSON.parse(buffer.toString("utf8", 0, offset)) as Partial<StoredPrices>;
      if (typeof stored.fetchedAt !== "string") return;
      const table = parseRateTable(stored.document);
      if (table.size < MIN_PRICED_MODELS) return;
      current = { table, status: "cached", fetchedAt: stored.fetchedAt };
      currentFetchedMs = Date.parse(stored.fetchedAt) || 0;
    } catch {
      // No saved prices yet.
    } finally {
      await handle?.close().catch(() => undefined);
    }
  };

  const refresh = async (): Promise<PriceTable> => {
    if (!storedRead) await readStored();
    const nowMs = now();
    const stale = current === null || nowMs - currentFetchedMs >= REFRESH_AFTER_MS;
    if (!stale || nowMs - lastAttemptMs < RETRY_AFTER_MS) return current ?? UNAVAILABLE;
    lastAttemptMs = nowMs;
    try {
      const document = await fetchDocument();
      const table = parseRateTable(document);
      if (table.size < MIN_PRICED_MODELS) throw new Error("Price table has too few models.");
      const fetchedAt = new Date(nowMs).toISOString();
      current = { table, status: "fresh", fetchedAt };
      currentFetchedMs = nowMs;
      await fs
        .mkdir(nodePath.dirname(filePath), { recursive: true })
        .then(() =>
          Effect.runPromise(
            writeFileStringAtomically({
              filePath,
              contents: JSON.stringify({ fetchedAt, document } satisfies StoredPrices),
            }),
          ),
        )
        // Not saving only means downloading again after a restart.
        .catch(() => undefined);
    } catch {
      // Offline or the table moved: keep the last good prices, marked as cached.
      if (current) current = { ...current, status: "cached" };
    }
    return current ?? UNAVAILABLE;
  };

  const startRefresh = () => {
    inFlight ??= refresh().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  return {
    // Old prices are returned at once while newer ones download, so a request
    // waits on the network only when no prices were ever saved.
    load: async () => {
      if (!storedRead) await readStored();
      if (current) {
        void startRefresh();
        return current;
      }
      return startRefresh();
    },
  };
}
