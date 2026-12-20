// FILE: profileStats.ts
// Purpose: Compute Profile-page stats from Qooqi's local projection DB only.
// The share card never reads provider archives or cloud services for metrics.
// Stats are lifetime numbers: deleting a thread purges its rows but snapshots
// the aggregates into profile_stats_deleted_* first (profileStatsArchive.ts),
// and every query here merges live projections with those archived aggregates.
// Layer: server stats query service (SqlClient + ServerConfig).

import nodePath from "node:path";

import {
  ProviderInstanceId,
  type ProfileQuota,
  type ProfileStats,
  type ProfileTokenStats,
  type ProviderKind,
  type StatsGetProfileStatsInput,
  type StatsGetProfileTokenStatsInput,
} from "@qooqi/contracts";
import { isBuiltInComposerSlashCommandName } from "@qooqi/shared/composerSlashCommands";
import {
  inferLegacyProviderKindFromInstanceId,
  inferLegacyProviderKindFromModel,
} from "@qooqi/shared/providerInstances";
import { Effect, Layer, Schema, ServiceMap } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type * as Statement from "effect/unstable/sql/Statement";

import { ServerConfig } from "./config";
import {
  claudeTokenActivityCtes,
  type TokenStatsThreadScope,
  tokenStatsThreadFilter,
} from "./claudeTokenStats";

const HEATMAP_WINDOW_DAYS = 274; // ~9 months, GitHub-style contribution grid.
const SKILL_RESULT_LIMIT = 12;
const PROVIDER_KINDS = new Set<ProviderKind>([
  "codex",
  "claudeAgent",
  "cursor",
  "antigravity",
  "grok",
  "droid",
  "opencode",
  "pi",
  "devin",
  "omp",
]);

type HeatmapCell = ProfileStats["activity"]["heatmap"][number];
type ProviderModelUsage = ProfileStats["providerModels"][number];
type SkillUsage = ProfileStats["skills"][number];
type MostWorkedProject = ProfileStats["mostWorkedProject"];

interface CountRow {
  readonly count: number;
}

interface PromptActivityRow extends CountRow {
  readonly day: string | null;
  readonly hour: number | null;
}

interface TurnInsightRow extends CountRow {
  readonly provider: string | null;
  readonly instanceId: string | null;
  readonly model: string | null;
  readonly reasoning: string | null;
}

interface SkillUsageMessageRow {
  readonly messageId: string | null;
  readonly text: string | null;
  readonly skillsJson: string | null;
  readonly mentionsJson: string | null;
}

// Pre-aggregated usage snapshotted from purged threads (profile_stats_deleted_skills).
interface ArchivedSkillUsageRow {
  readonly name: string | null;
  readonly kind: string | null;
  readonly runCount: number;
}

interface MostWorkedProjectRow {
  readonly projectId: string | null;
  readonly title: string | null;
  readonly workspaceRoot: string | null;
  readonly promptCount: number;
  readonly threadCount: number;
  readonly activeDays: number;
  readonly lastWorkedAt: string | null;
}

interface TokenDayRow {
  readonly day: string | null;
  readonly provider: string | null;
  readonly instanceId: string | null;
  readonly model: string | null;
  readonly tokens: number;
}

type UsageKind = "skill" | "agent";

interface UsageCount {
  name: string;
  kind: UsageKind;
  runCount: number;
}

// ── Pure helpers ───────────────────────────────────────────────────────

// SQLite DATETIME() modifier that shifts UTC timestamps into the caller's LOCAL
// wall-clock time (for example "+02:00" / "-05:00").
export function sqliteModifierFromUtcOffsetMinutes(offsetMinutes: number): string {
  const safe = Number.isFinite(offsetMinutes) ? Math.trunc(offsetMinutes) : 0;
  const sign = safe < 0 ? "-" : "+";
  const abs = Math.abs(safe);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${sign}${hh}:${mm}`;
}

function localToday(utcOffsetMinutes: number): string {
  return new Date(Date.now() + utcOffsetMinutes * 60_000).toISOString().slice(0, 10);
}

export function num(value: unknown): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const isProviderInstanceId = Schema.is(ProviderInstanceId);
const LOCALE_COLLATOR = new Intl.Collator();
const TWO_DIGIT = Array.from({ length: 100 }, (_, value) => String(value).padStart(2, "0"));

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInUtcMonth(year: number, month: number): number {
  if (month === 2) {
    return isLeapYear(year) ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

function parseIsoDayParts(day: string): readonly [year: number, month: number, date: number] {
  if (day.length === 10 && day.charCodeAt(4) === 45 && day.charCodeAt(7) === 45) {
    const year =
      (day.charCodeAt(0) - 48) * 1000 +
      (day.charCodeAt(1) - 48) * 100 +
      (day.charCodeAt(2) - 48) * 10 +
      (day.charCodeAt(3) - 48);
    const month = (day.charCodeAt(5) - 48) * 10 + (day.charCodeAt(6) - 48);
    const date = (day.charCodeAt(8) - 48) * 10 + (day.charCodeAt(9) - 48);
    if (
      year >= 0 &&
      year <= 9999 &&
      month >= 1 &&
      month <= 12 &&
      date >= 1 &&
      date <= 31 &&
      !Number.isNaN(year + month + date)
    ) {
      return [year, month, date] as const;
    }
  }
  const [year = 1970, month = 1, date = 1] = day.split("-").map(Number);
  return [year, month, date] as const;
}

function isoDayToUtcDayNumber(day: string): number {
  const [year, month, date] = parseIsoDayParts(day);
  return Math.floor(Date.UTC(year, month - 1, date) / 86_400_000);
}

const PROFILE_SKILL_NAME_TOKEN =
  "[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?(?::[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?)*";
const PROFILE_SKILL_TOKEN_REGEX = new RegExp(
  `(^|[\\s([{<])([$/])(${PROFILE_SKILL_NAME_TOKEN})(?=$|[\\s.,!?;)\\]}>])`,
  "giu",
);
const PROFILE_TRAILING_PROMPT_BLOCKS = [
  { open: "<pasted_text>\n", close: "\n</pasted_text>" },
  { open: "<file_comments>\n", close: "\n</file_comments>" },
  { open: "<terminal_context>\n", close: "\n</terminal_context>" },
  { open: "<assistant_selection>\n", close: "\n</assistant_selection>" },
] as const;

function normalizeUsageName(value: unknown): string | null {
  const name = nonEmptyString(value);
  if (!name) {
    return null;
  }
  const withoutPrefix = name.replace(/^[$/@]+/u, "").trim();
  return withoutPrefix.length > 0 ? withoutPrefix : null;
}

function usageKey(kind: UsageKind, name: string): string {
  return `${kind}\u0000${name.toLowerCase()}`;
}

function usageKindSortOrder(kind: UsageKind): number {
  return kind === "skill" ? 0 : 1;
}

function isObviousNonSkillDollarToken(name: string): boolean {
  return /^\d/u.test(name) || /^[A-Z_][A-Z0-9_]*$/u.test(name);
}

function stripProfileTrailingPromptBlocks(prompt: string): string {
  if (!prompt.includes("</")) {
    return prompt;
  }
  let visiblePrompt = prompt;
  while (visiblePrompt.length > 0) {
    const trimmed = visiblePrompt.trimEnd();
    let stripped = false;
    for (const block of PROFILE_TRAILING_PROMPT_BLOCKS) {
      if (!trimmed.endsWith(block.close)) {
        continue;
      }
      const openIndex = trimmed.indexOf(block.open);
      const closeStart = trimmed.length - block.close.length;
      if (openIndex === -1 || openIndex + block.open.length > closeStart) {
        continue;
      }
      let cutIndex = openIndex;
      while (cutIndex > 0 && trimmed.charCodeAt(cutIndex - 1) === 10 /* "\n" */) {
        cutIndex -= 1;
      }
      visiblePrompt = trimmed.slice(0, cutIndex);
      stripped = true;
      break;
    }
    if (!stripped) {
      break;
    }
  }
  return visiblePrompt;
}

function parseReferenceNames(json: string | null): string[] {
  const value = nonEmptyString(json);
  if (!value) {
    return [];
  }

  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const names: string[] = [];
    for (const entry of parsed) {
      if (entry && typeof entry === "object" && "name" in entry) {
        const name = normalizeUsageName((entry as { readonly name?: unknown }).name);
        if (name) {
          names.push(name);
        }
      }
    }
    return names;
  } catch {
    return [];
  }
}

function extractTextSkillNames(text: string | null): string[] {
  const prompt = nonEmptyString(text);
  if (!prompt || (!prompt.includes("$") && !prompt.includes("/"))) {
    return [];
  }
  const visiblePrompt = stripProfileTrailingPromptBlocks(prompt);
  if (visiblePrompt.trim().length === 0) {
    return [];
  }

  const names: string[] = [];
  PROFILE_SKILL_TOKEN_REGEX.lastIndex = 0;
  for (const match of visiblePrompt.matchAll(PROFILE_SKILL_TOKEN_REGEX)) {
    const leadingBoundary = match[1] ?? "";
    const prefix = match[2] ?? "";
    const rawName = match[3] ?? "";
    // Serialized prompt blocks end with XML-style tags like </pasted_text>.
    // Those slashes are structural delimiters, not user-invoked slash skills.
    if (leadingBoundary === "<" && prefix === "/") {
      continue;
    }
    if (prefix === "/" && isBuiltInComposerSlashCommandName(rawName)) {
      continue;
    }

    const hasExplicitSkillPrefix =
      rawName.length >= 6 &&
      rawName.charCodeAt(5) === 58 &&
      rawName.slice(0, 6).toLowerCase() === "skill:";
    const normalizedRawName = hasExplicitSkillPrefix ? rawName.slice("skill:".length) : rawName;
    const name = normalizeUsageName(normalizedRawName);
    if (name) {
      // `$...` also appears in shell snippets and prices. Keep the legacy
      // text backfill, but avoid the most common non-skill dollar tokens.
      if (prefix === "$" && !hasExplicitSkillPrefix && isObviousNonSkillDollarToken(name)) {
        continue;
      }
      names.push(name);
    }
  }
  return names;
}

// Builds profile skill rows from every stored Qooqi user message, plus the
// pre-aggregated counts snapshotted from purged threads. Structured references
// stay authoritative, while text tokens backfill older or partial rows.
export function aggregateProfileSkillUsageRows(
  rows: ReadonlyArray<SkillUsageMessageRow>,
  archivedRows: ReadonlyArray<ArchivedSkillUsageRow> = [],
): SkillUsage[] {
  const counts = new Map<string, UsageCount>();
  const messageSkillCounts = new Map<
    string,
    { name: string; structuredCount: number; textCount: number }
  >();
  const messageAgentUsages = new Map<string, string>();

  for (const row of rows) {
    messageSkillCounts.clear();
    messageAgentUsages.clear();

    if (row.skillsJson) {
      for (const name of parseReferenceNames(row.skillsJson)) {
        const key = usageKey("skill", name);
        const existingSkill = messageSkillCounts.get(key);
        if (existingSkill) {
          existingSkill.structuredCount += 1;
        } else {
          messageSkillCounts.set(key, { name, structuredCount: 1, textCount: 0 });
        }
      }
    }
    if (row.text) {
      for (const name of extractTextSkillNames(row.text)) {
        const key = usageKey("skill", name);
        const existingSkill = messageSkillCounts.get(key);
        if (existingSkill) {
          existingSkill.textCount += 1;
        } else {
          messageSkillCounts.set(key, { name, structuredCount: 0, textCount: 1 });
        }
      }
    }
    if (row.mentionsJson) {
      for (const name of parseReferenceNames(row.mentionsJson)) {
        const key = usageKey("agent", name);
        if (!messageAgentUsages.has(key)) {
          messageAgentUsages.set(key, name);
        }
      }
    }

    for (const [key, usage] of messageSkillCounts) {
      // Selected skills can appear both as structured refs and visible text.
      // Count repeated user tokens, but do not double-count the structured echo.
      const increment = Math.max(usage.structuredCount, usage.textCount);
      if (increment <= 0) {
        continue;
      }
      const existing = counts.get(key);
      if (existing) {
        existing.runCount += increment;
      } else {
        counts.set(key, { name: usage.name, kind: "skill", runCount: increment });
      }
    }

    for (const [key, name] of messageAgentUsages) {
      const existing = counts.get(key);
      if (existing) {
        existing.runCount += 1;
      } else {
        counts.set(key, { name, kind: "agent", runCount: 1 });
      }
    }
  }

  for (const row of archivedRows) {
    const name = normalizeUsageName(row.name);
    const kind: UsageKind | null = row.kind === "skill" || row.kind === "agent" ? row.kind : null;
    const runCount = Math.trunc(num(row.runCount));
    if (!name || !kind || runCount <= 0) {
      continue;
    }
    const key = usageKey(kind, name);
    const existing = counts.get(key);
    if (existing) {
      existing.runCount += runCount;
    } else {
      counts.set(key, { name, kind, runCount });
    }
  }

  return [...counts.values()]
    .toSorted(
      (left, right) =>
        right.runCount - left.runCount ||
        usageKindSortOrder(left.kind) - usageKindSortOrder(right.kind) ||
        LOCALE_COLLATOR.compare(left.name, right.name),
    )
    .map((row) => ({
      name: row.name,
      displayName: `${row.kind === "skill" ? "$" : "@"}${row.name}`,
      kind: row.kind,
      runCount: row.runCount,
    }));
}

function addDaysIso(day: string, delta: number): string {
  const [year, month, date] = parseIsoDayParts(day);
  return new Date(Date.UTC(year, month - 1, date) + delta * 86_400_000).toISOString().slice(0, 10);
}

// Number of non-empty intensity levels (1–4); level 0 is reserved for empty days.
const HEATMAP_LEVELS = 4;

// Rank a day against the distribution of active days instead of against the window
// max. Percent-of-max bucketing collapses on skewed data — token counts routinely
// span orders of magnitude, so one spike day drops every other day below 25% of the
// max and flattens the entire grid to level 1. Ranking spreads active days across
// all four levels regardless of scale, and ties share a level (a window where every
// active day is identical renders uniformly at level 4).
export function heatmapIntensity(count: number, sortedActiveCounts: readonly number[]): number {
  if (count <= 0 || sortedActiveCounts.length === 0) {
    return 0;
  }
  // Days with a count <= this one, i.e. this day's rank in the active-day distribution.
  let low = 0;
  let high = sortedActiveCounts.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sortedActiveCounts[mid]! <= count) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  const level = Math.ceil((low * HEATMAP_LEVELS) / sortedActiveCounts.length);
  return Math.min(HEATMAP_LEVELS, Math.max(1, level));
}

function percent1(part: number, total: number): number {
  return total > 0 ? Math.round((part / total) * 1000) / 10 : 0;
}

function compareNullableText(
  left: string | null | undefined,
  right: string | null | undefined,
): number {
  return LOCALE_COLLATOR.compare(left ?? "", right ?? "");
}

function deriveInitials(name: string): string {
  const parts = name.split(/[\s._-]+/u).filter((part) => part.length > 0);
  if (parts.length >= 2) {
    return `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`.toUpperCase() || "SY";
  }
  const single = parts[0] ?? name;
  return (single.slice(0, 2) || "SY").toUpperCase();
}

function sanitizeHandle(basename: string): string {
  const slug = basename.toLowerCase().replace(/[^a-z0-9_]/gu, "");
  return `@${slug || "qooqi"}`;
}

function formatHour(hour: number): string {
  const normalized = ((hour % 24) + 24) % 24;
  if (normalized === 0) return "12 AM";
  if (normalized === 12) return "12 PM";
  return normalized < 12 ? `${normalized} AM` : `${normalized - 12} PM`;
}

function arcName(startHour: number): string {
  if (startHour < 5) return "Late-Night Dev Arc";
  if (startHour < 9) return "Early Bird Arc";
  if (startHour < 12) return "Morning Arc";
  if (startHour < 17) return "Afternoon Arc";
  if (startHour < 21) return "Evening Arc";
  return "Night Owl Arc";
}

export function normalizeProviderKind(value: unknown, model?: unknown): ProviderKind | "unknown" {
  const provider = nonEmptyString(value);
  if (provider) {
    if (PROVIDER_KINDS.has(provider as ProviderKind)) {
      return provider as ProviderKind;
    }
    const inferredFromInstance = inferLegacyProviderKindFromInstanceId(provider);
    if (inferredFromInstance) {
      return inferredFromInstance;
    }
  }
  const modelValue = nonEmptyString(model);
  return modelValue ? inferLegacyProviderKindFromModel(modelValue) : "unknown";
}

function normalizeProviderInstanceId(value: unknown): ProviderInstanceId | "unknown" {
  const instanceId = nonEmptyString(value);
  return instanceId && isProviderInstanceId(instanceId) ? instanceId : "unknown";
}

interface TokenModelUsageCount {
  readonly provider: ProviderKind | "unknown";
  readonly instanceId: ProviderInstanceId | "unknown";
  readonly model: string;
  tokens: number;
}

interface TokenActivityAggregate {
  readonly tokensByDay: Map<string, number>;
  readonly tokensByProvider: Map<ProviderKind, number>;
  readonly tokensByProviderModel: Map<string, TokenModelUsageCount>;
  readonly lifetime: number;
}

function aggregateTokenActivity(rows: ReadonlyArray<TokenDayRow>): TokenActivityAggregate {
  const tokensByDay = new Map<string, number>();
  const tokensByProvider = new Map<ProviderKind, number>();
  const tokensByProviderModel = new Map<string, TokenModelUsageCount>();
  const providerCache = new Map<string, ProviderKind | "unknown">();
  const instanceCache = new Map<string, ProviderInstanceId | "unknown">();
  let lifetime = 0;
  for (const row of rows) {
    const day = nonEmptyString(row.day);
    const tokens = num(row.tokens);
    if (!day || tokens <= 0) {
      continue;
    }
    tokensByDay.set(day, (tokensByDay.get(day) ?? 0) + tokens);
    lifetime += tokens;

    const rawProvider = row.provider ?? "";
    const rawModel = row.model ?? "";
    const providerCacheKey = `${rawProvider}\u0000${rawModel}`;
    let provider = providerCache.get(providerCacheKey);
    if (provider === undefined) {
      provider = normalizeProviderKind(row.provider, row.model);
      providerCache.set(providerCacheKey, provider);
    }
    if (provider !== "unknown") {
      tokensByProvider.set(provider, (tokensByProvider.get(provider) ?? 0) + tokens);
    }

    const rawInstanceId = row.instanceId ?? "";
    let instanceId = instanceCache.get(rawInstanceId);
    if (instanceId === undefined) {
      instanceId = normalizeProviderInstanceId(row.instanceId);
      instanceCache.set(rawInstanceId, instanceId);
    }
    const model = nonEmptyString(row.model) ?? "unknown";
    const providerModelKey = `${provider}\u0000${instanceId}\u0000${model}`;
    const existing = tokensByProviderModel.get(providerModelKey);
    if (existing) {
      existing.tokens += tokens;
    } else {
      tokensByProviderModel.set(providerModelKey, { provider, instanceId, model, tokens });
    }
  }
  return { tokensByDay, tokensByProvider, tokensByProviderModel, lifetime };
}

function computeStreaks(
  activeDaysAsc: ReadonlyArray<string>,
  todayKey: string,
): { current: number; longest: number } {
  if (activeDaysAsc.length === 0) {
    return { current: 0, longest: 0 };
  }
  const dayNumbers = new Set<number>();

  let longest = 0;
  let run = 0;
  let previousDayNumber: number | null = null;
  for (const day of activeDaysAsc) {
    const dayNumber = isoDayToUtcDayNumber(day);
    dayNumbers.add(dayNumber);
    run = previousDayNumber !== null && dayNumber === previousDayNumber + 1 ? run + 1 : 1;
    if (run > longest) {
      longest = run;
    }
    previousDayNumber = dayNumber;
  }

  // Keep the streak alive through the current local day: if yesterday was active
  // but today is still empty, the user still has today to extend it.
  const todayNumber = isoDayToUtcDayNumber(todayKey);
  let anchor: number | null = dayNumbers.has(todayNumber)
    ? todayNumber
    : dayNumbers.has(todayNumber - 1)
      ? todayNumber - 1
      : null;
  let current = 0;
  while (anchor !== null && dayNumbers.has(anchor)) {
    current += 1;
    anchor -= 1;
  }

  return { current, longest };
}

// Rolling 6-month window ending today.
function buildHeatmap(countByDay: ReadonlyMap<string, number>, todayKey: string): HeatmapCell[] {
  const windowStart = addDaysIso(todayKey, -(HEATMAP_WINDOW_DAYS - 1));

  const activeCounts: number[] = [];
  for (const [day, count] of countByDay) {
    if (day >= windowStart && day <= todayKey && count > 0) {
      activeCounts.push(count);
    }
  }
  activeCounts.sort((left, right) => left - right);

  let [year, month, date] = parseIsoDayParts(windowStart);
  let weekday = new Date(Date.UTC(year, month - 1, date)).getUTCDay();
  let monthDays = daysInUtcMonth(year, month);
  const heatmap: HeatmapCell[] = [];
  for (let offset = 0; offset < HEATMAP_WINDOW_DAYS; offset += 1) {
    const day = `${String(year).padStart(4, "0")}-${TWO_DIGIT[month] ?? String(month)}-${TWO_DIGIT[date] ?? String(date)}`;
    const count = countByDay.get(day) ?? 0;
    heatmap.push({
      day,
      count,
      weekday,
      intensity: heatmapIntensity(count, activeCounts),
    });
    weekday = weekday === 6 ? 0 : weekday + 1;
    date += 1;
    if (date > monthDays) {
      date = 1;
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
      monthDays = daysInUtcMonth(year, month);
    }
  }
  return heatmap;
}

function emptyQuota(): ProfileQuota {
  return {
    status: "unavailable",
    provider: null,
    window: null,
    usedPercent: null,
    resetsAt: null,
    planName: null,
  };
}

function buildMostWorkedProject(row: MostWorkedProjectRow | undefined): MostWorkedProject {
  if (!row) {
    return null;
  }

  const projectId = nonEmptyString(row.projectId);
  const title = nonEmptyString(row.title);
  const workspaceRoot = nonEmptyString(row.workspaceRoot);
  const lastWorkedAt = nonEmptyString(row.lastWorkedAt);
  if (!projectId || !title || !workspaceRoot || !lastWorkedAt) {
    return null;
  }

  return {
    projectId,
    title,
    workspaceRoot,
    promptCount: num(row.promptCount),
    threadCount: num(row.threadCount),
    activeDays: num(row.activeDays),
    lastWorkedAt,
  };
}

// ── Shared SQL ─────────────────────────────────────────────────────────

// Maps every turn to the provider/model selected when it was started: turn-start
// events carry the pending messageId, which projection_turns links back to the
// turn_id that token activities reference. Shared by the live token stats query
// and the delete-time archive snapshot so both attribute token deltas the same
// way. Pass `scope` to restrict the CTE to one thread (archive path) or to a set
// of threads (recap path).
export function turnModelSelectionCte(sql: SqlClient.SqlClient, scope?: TokenStatsThreadScope) {
  const turnThreadMatch =
    scope && "threadId" in scope
      ? sql`${scope.threadId}`
      : sql.literal("json_extract(e.payload_json, '$.threadId')");
  const eventThreadScope = !scope
    ? sql.literal("")
    : "threadId" in scope
      ? sql`AND COALESCE(json_extract(e.payload_json, '$.threadId'), e.stream_id) = ${scope.threadId}`
      : // Thread events use the thread id as their stream id, which keeps this
        // on the (event_type, stream_id) index.
        sql`AND e.stream_id IN (${scope.threadIdsQuery})`;
  return sql`
    SELECT
      matched.thread_id AS thread_id,
      matched.turn_id AS turn_id,
      MAX(json_extract(matched.ms, '$.provider')) AS provider,
      MAX(COALESCE(
        json_extract(matched.ms, '$.instanceId'),
        json_extract(matched.ms, '$.provider')
      )) AS instanceId,
      MAX(json_extract(matched.ms, '$.model')) AS model,
      MAX(COALESCE(
        json_extract(matched.ms, '$.options.reasoningEffort'),
        json_extract(matched.ms, '$.options.effort')
      )) AS reasoning
    FROM (
      SELECT
        pt.thread_id AS thread_id,
        pt.turn_id AS turn_id,
        json_extract(e.payload_json, '$.modelSelection') AS ms
      FROM orchestration_events e
      JOIN projection_turns pt
        ON pt.thread_id = ${turnThreadMatch}
       AND pt.pending_message_id = json_extract(e.payload_json, '$.messageId')
      WHERE e.event_type = 'thread.turn-start-requested'
        ${eventThreadScope}
        AND pt.turn_id IS NOT NULL
        AND json_type(e.payload_json, '$.modelSelection') = 'object'
    ) matched
    GROUP BY matched.thread_id, matched.turn_id
  `;
}

/**
 * The prompts the user sent (native messages that no automation or agent
 * dispatched) plus the archived prompts of purged threads, as
 * `(thread_id, project_id, created_at)` rows, optionally limited to a range.
 * The thread join (no deleted_at filter) keeps archived and not-yet-purged rows
 * counting while excluding orphan message rows of purged threads, which are
 * already counted from the archive tables.
 */
export function userPromptEventsQuery(
  sql: SqlClient.SqlClient,
  range?: { readonly from: string; readonly to: string },
): Statement.Fragment {
  const liveRange = range
    ? sql`AND m.created_at >= ${range.from} AND m.created_at < ${range.to}`
    : sql.literal("");
  const archivedRange = range
    ? sql`WHERE d.created_at >= ${range.from} AND d.created_at < ${range.to}`
    : sql.literal("");
  return sql`
    SELECT m.thread_id AS thread_id, t.project_id AS project_id, m.created_at AS created_at
    FROM projection_thread_messages m
    JOIN projection_threads t ON t.thread_id = m.thread_id
    WHERE m.role = 'user'
      AND m.source = 'native'
      AND (m.dispatch_origin IS NULL OR m.dispatch_origin = 'user')
      ${liveRange}
    UNION ALL
    SELECT d.thread_id, d.project_id, d.created_at
    FROM profile_stats_deleted_prompts d
    ${archivedRange}
  `;
}

// Positive per-step token deltas for every provider and dispatch origin.
// Defines `turn_model`, the Claude CTEs, and `token_delta_rows(thread_id, turn_id, created_at,
// provider, instanceId, model, dispatch_origin, tokens, cache_tokens, output_tokens,
// cache_write_tokens)`, where cache_tokens is the part of tokens read from the
// prompt cache, when known, and output_tokens / cache_write_tokens are the output
// and cache-write parts when the provider reports session totals (else NULL), with
// split_cache_tokens the cache reads that go with that split;
// callers pick origins and bucket `created_at` themselves. Deltas always need a
// thread's full ordered history, so filter token_delta_rows by time, never the
// scope: the first row inside a time window would otherwise count its whole
// cumulative total.
//
// Claude uses versioned turn results (including subagents once), with retained
// main-loop results as a partial historical fallback; see claudeTokenStats.ts.
// Other providers' token usage comes straight from Qooqi's own DB (no external
// ~/.codex/~/.claude archives, so it is provider-agnostic AND per-instance). Each
// `context-window.updated` activity carries a running token counter; the
// positive delta is the tokens processed in that step. Deltas are attributed to
// the provider/model selected for the turn that processed them (activity turn_id
// → turn's pending message → turn-start modelSelection); the thread's current
// selection is only a fallback for legacy rows, so switching models mid-thread
// keeps history accurate.
// Counters are per provider: each provider's runtime keeps its own running
// total, so deltas are taken within (thread, emitting provider). A thread that
// goes Codex → OpenCode → Codex must not subtract OpenCode's counter from
// Codex's. Native usage session ids separate independent counters; resuming
// the same id preserves its baseline. Legacy rows without an id keep their
// existing provider-wide series.
// Counter scale: totalProcessedTokens is the preferred cumulative counter.
// Some provider/model groups only emit usedTokens; keep those as separate
// fallback series so a mixed-provider thread does not drop their tokens.
export function tokenDeltaCtes(sql: SqlClient.SqlClient, scope?: TokenStatsThreadScope) {
  const deltaOrder = sql.literal(`
    ORDER BY
      CASE WHEN sequence IS NULL THEN 0 ELSE 1 END ASC,
      sequence ASC,
      created_at ASC,
      activity_id ASC
  `);
  return sql`
    turn_model AS (
      ${turnModelSelectionCte(sql, scope)}
    ),
    ${claudeTokenActivityCtes(sql, scope)},
    -- Parse each scoped thread's fallback modelSelection JSON once per thread
    -- instead of re-validating and re-extracting it for every activity row.
    token_thread_defaults AS (
      SELECT
        th.thread_id,
        s.provider_name AS session_provider,
        s.provider_instance_id AS session_instance_id,
        CASE WHEN th.model_selection_json IS NOT NULL AND json_valid(th.model_selection_json)
          THEN json_extract(th.model_selection_json, '$.provider') END AS th_provider,
        CASE WHEN th.model_selection_json IS NOT NULL AND json_valid(th.model_selection_json)
          THEN json_extract(th.model_selection_json, '$.instanceId') END AS th_instance_id,
        CASE WHEN th.model_selection_json IS NOT NULL AND json_valid(th.model_selection_json)
          THEN json_extract(th.model_selection_json, '$.model') END AS th_model,
        CASE WHEN th.model_selection_json IS NOT NULL AND json_valid(th.model_selection_json)
          THEN COALESCE(
            json_extract(th.model_selection_json, '$.options.reasoningEffort'),
            json_extract(th.model_selection_json, '$.options.effort')
          ) END AS th_reasoning
      FROM projection_threads th
      LEFT JOIN projection_thread_sessions s ON s.thread_id = th.thread_id
      WHERE 1 = 1
        ${tokenStatsThreadFilter(sql, sql.literal("th.thread_id"), scope)}
    ),
    token_activity AS (
      SELECT
        raw.thread_id AS thread_id,
        raw.turn_id AS turn_id,
        COALESCE(
          tm.provider,
          CASE
            WHEN tm.instanceId = td.session_instance_id THEN td.session_provider
            ELSE tm.instanceId
          END,
          raw.p_provider,
          td.th_provider,
          CASE
            WHEN td.th_instance_id = td.session_instance_id THEN td.session_provider
            ELSE td.th_instance_id
          END,
          td.session_provider,
          'unknown'
        ) AS provider,
        COALESCE(
          tm.instanceId,
          td.th_instance_id,
          td.session_instance_id,
          tm.provider,
          td.th_provider,
          td.session_provider,
          'unknown'
        ) AS instanceId,
        COALESCE(
          raw.p_provider,
          tm.provider,
          td.th_provider,
          'unknown'
        ) AS counter_provider,
        COALESCE(
          tm.model,
          CASE
            WHEN td.th_model IS NOT NULL
              AND (raw.p_provider IS NULL OR raw.p_provider = td.th_provider)
            THEN td.th_model
          END,
          'unknown'
        ) AS model,
        CASE
          -- Codex restores lifetime counters on native-thread resume. Older
          -- projection rows stamped a runtime generation after its UUID;
          -- that process identity must not start a second lifetime baseline.
          WHEN raw.p_provider = 'codex'
            AND INSTR(raw.p_usage_session_id, ':') > 0
          THEN SUBSTR(raw.p_usage_session_id, 1, INSTR(raw.p_usage_session_id, ':') - 1)
          ELSE COALESCE(CAST(raw.p_usage_session_id AS TEXT), '')
        END AS usageSessionId,
        COALESCE(
          tm.reasoning,
          CASE WHEN tm.model IS NULL THEN td.th_reasoning END
        ) AS reasoning,
        -- Codex omits the running total when it equals the first request.
        -- Its verified split still establishes the baseline before a model switch.
        CAST(COALESCE(
          raw.p_total_processed,
          CASE WHEN raw.p_provider = 'codex'
            AND raw.p_cum_input + raw.p_cum_output = raw.p_used_tokens
            THEN raw.p_used_tokens END
        ) AS INTEGER) AS tp,
        CAST(raw.p_used_tokens AS INTEGER) AS ut,
        -- The session's cached input, on the same scale as totalProcessedTokens.
        CAST(raw.p_cached AS INTEGER) AS ct,
        -- Its output and cache writes, so usage analytics can price the steps.
        CAST(raw.p_cum_output AS INTEGER) AS ot,
        CAST(raw.p_write AS INTEGER) AS wt,
        pm.dispatch_origin AS dispatch_origin,
        raw.sequence AS sequence,
        raw.created_at AS created_at,
        raw.activity_id AS activity_id
      FROM (
        SELECT
          a.thread_id,
          a.turn_id,
          a.sequence,
          a.created_at,
          a.activity_id,
          json_extract(a.payload_json, '$.provider') AS p_provider,
          CASE WHEN instr(a.payload_json, 'usageSessionId') > 0 OR instr(a.payload_json, '\\u') > 0
            THEN json_extract(a.payload_json, '$.usageSessionId') END AS p_usage_session_id,
          json_extract(a.payload_json, '$.totalProcessedTokens') AS p_total_processed,
          json_extract(a.payload_json, '$.usedTokens') AS p_used_tokens,
          CASE WHEN instr(a.payload_json, 'cumulativeUsage') > 0 OR instr(a.payload_json, '\\u') > 0
            THEN json_extract(a.payload_json, '$.cumulativeUsage.inputTokens') END AS p_cum_input,
          CASE WHEN instr(a.payload_json, 'cumulativeUsage') > 0 OR instr(a.payload_json, '\\u') > 0
            THEN json_extract(a.payload_json, '$.cumulativeUsage.outputTokens') END AS p_cum_output,
          CASE WHEN instr(a.payload_json, 'cumulativeUsage') > 0 OR instr(a.payload_json, '\\u') > 0
            THEN json_extract(a.payload_json, '$.cumulativeUsage.cachedInputTokens') END AS p_cached,
          CASE WHEN instr(a.payload_json, 'cumulativeUsage') > 0 OR instr(a.payload_json, '\\u') > 0
            THEN json_extract(a.payload_json, '$.cumulativeUsage.cacheCreationInputTokens') END AS p_write
        FROM projection_thread_activities a
        WHERE a.kind = 'context-window.updated'
          ${tokenStatsThreadFilter(sql, sql.literal("a.thread_id"), scope)}
      ) raw
      JOIN token_thread_defaults td ON td.thread_id = raw.thread_id
      LEFT JOIN turn_model tm
        ON tm.thread_id = raw.thread_id
       AND tm.turn_id = raw.turn_id
      LEFT JOIN projection_turns pt
        ON pt.thread_id = raw.thread_id
       AND pt.turn_id = raw.turn_id
      LEFT JOIN projection_thread_messages pm
        ON pm.thread_id = pt.thread_id
       AND pm.message_id = pt.pending_message_id
      WHERE COALESCE(raw.p_total_processed, raw.p_used_tokens) IS NOT NULL
    ),
    -- Claude's verified per-turn results are counted separately below. Drop
    -- provisional/legacy Claude context rows before windowing so they cannot
    -- change a neighboring provider's cumulative or used-only delta.
    -- Materialized once so cumulative_kept, provider_model_scale, and
    -- used_only_kept never re-scan projection_thread_activities three times.
    ev AS MATERIALIZED (
      SELECT * FROM token_activity WHERE provider != 'claudeAgent'
    ),
    used_only_candidates AS (
      SELECT *
      FROM ev
      WHERE tp IS NULL AND ut IS NOT NULL
    ),
    provider_model_scale AS (
      SELECT DISTINCT thread_id, provider, instanceId, model, usageSessionId
      FROM ev
      WHERE tp IS NOT NULL
        AND EXISTS (SELECT 1 FROM used_only_candidates)
    ),
    cumulative_kept AS (
      SELECT
        thread_id,
        turn_id,
        counter_provider,
        provider,
        instanceId,
        model,
        usageSessionId,
        reasoning,
        tp AS tot,
        ut AS request_tokens,
        ct AS cached_tot,
        ot AS output_tot,
        wt AS write_tot,
        dispatch_origin,
        sequence,
        created_at,
        activity_id
      FROM ev
      WHERE tp IS NOT NULL
    ),
    cumulative_delta AS (
      SELECT
        thread_id,
        turn_id,
        created_at,
        provider,
        instanceId,
        model,
        reasoning,
        dispatch_origin,
        d,
        request_tokens,
        -- A cache counter with no baseline in this series attributes nothing.
        MIN(d, CASE
          WHEN cached_tot IS NULL THEN 0
          WHEN previous_tot IS NULL OR tot < previous_tot THEN cached_tot
          WHEN previous_cached_tot IS NULL THEN 0
          ELSE MAX(0, cached_tot - previous_cached_tot)
        END) AS cache_d,
        -- Output and cache writes stay NULL (unknown) without a baseline, so a
        -- step is never priced from a guessed split.
        MIN(d, CASE
          WHEN output_tot IS NULL THEN NULL
          WHEN previous_tot IS NULL OR tot < previous_tot THEN output_tot
          WHEN previous_output_tot IS NULL THEN NULL
          ELSE MAX(0, output_tot - previous_output_tot)
        END) AS output_d,
        MIN(d, CASE
          WHEN write_tot IS NULL THEN NULL
          WHEN previous_tot IS NULL OR tot < previous_tot THEN write_tot
          WHEN previous_write_tot IS NULL THEN NULL
          ELSE MAX(0, write_tot - previous_write_tot)
        END) AS write_d
      FROM (
        SELECT
          thread_id,
          turn_id,
          created_at,
          provider,
          instanceId,
          model,
          usageSessionId,
          reasoning,
          dispatch_origin,
          tot,
          request_tokens,
          previous_tot,
          cached_tot,
          previous_cached_tot,
          output_tot,
          previous_output_tot,
          write_tot,
          previous_write_tot,
          CASE
            WHEN previous_tot IS NULL OR tot < previous_tot THEN tot
            ELSE MAX(0, tot - previous_tot)
          END AS d
        FROM (
          SELECT
            thread_id,
            turn_id,
            counter_provider,
            created_at,
            provider,
            instanceId,
            model,
            usageSessionId,
            reasoning,
            dispatch_origin,
            tot,
            request_tokens,
            cached_tot,
            output_tot,
            write_tot,
            LAG(tot) OVER w AS previous_tot,
            LAG(cached_tot) OVER w AS previous_cached_tot,
            LAG(output_tot) OVER w AS previous_output_tot,
            LAG(write_tot) OVER w AS previous_write_tot
          FROM cumulative_kept
          WINDOW w AS (
            PARTITION BY thread_id, counter_provider, usageSessionId ${deltaOrder}
          )
        )
      )
    ),
    used_only_kept AS (
      SELECT
        c.thread_id AS thread_id,
        c.turn_id AS turn_id,
        c.counter_provider AS counter_provider,
        c.provider AS provider,
        c.instanceId AS instanceId,
        c.model AS model,
        c.usageSessionId AS usageSessionId,
        c.reasoning AS reasoning,
        c.ut AS tot,
        c.ct AS cached_tot,
        c.ot AS output_tot,
        c.wt AS write_tot,
        c.dispatch_origin AS dispatch_origin,
        c.sequence AS sequence,
        c.created_at AS created_at,
        c.activity_id AS activity_id
      FROM used_only_candidates c
      LEFT JOIN provider_model_scale pms
        ON pms.thread_id = c.thread_id
       AND pms.provider = c.provider
       AND pms.instanceId = c.instanceId
       AND pms.model = c.model
       AND pms.usageSessionId = c.usageSessionId
      WHERE pms.thread_id IS NULL
    ),
    used_only_delta AS (
      SELECT
        thread_id,
        turn_id,
        created_at,
        provider,
        instanceId,
        model,
        usageSessionId,
        reasoning,
        dispatch_origin,
        d,
        -- A Codex session with a single request records no running total, only
        -- its session usage; that usage is this step's split. Unknown stays NULL.
        CASE WHEN restarted THEN output_tot
          WHEN output_tot IS NULL OR previous_output_tot IS NULL THEN NULL
          ELSE MAX(0, output_tot - previous_output_tot)
        END AS output_d,
        CASE WHEN restarted THEN write_tot
          WHEN write_tot IS NULL OR previous_write_tot IS NULL THEN NULL
          ELSE MAX(0, write_tot - previous_write_tot)
        END AS write_d,
        CASE WHEN restarted THEN cached_tot
          WHEN cached_tot IS NULL OR previous_cached_tot IS NULL THEN NULL
          ELSE MAX(0, cached_tot - previous_cached_tot)
        END AS split_cache_d
      FROM (
        SELECT
          *,
          CASE
            WHEN previous_tot IS NULL THEN tot
            WHEN restarted THEN tot
            ELSE MAX(0, tot - previous_tot)
          END AS d
        FROM (
          SELECT
            *,
            previous_tot IS NULL OR (
              tot < previous_tot
              AND (
                provider != previous_provider
                OR instanceId != previous_instance_id
                OR model != previous_model
              )
            ) AS restarted
          FROM (
            SELECT
              thread_id,
              turn_id,
              counter_provider,
              created_at,
              provider,
              instanceId,
              model,
              usageSessionId,
              reasoning,
              dispatch_origin,
              tot,
              cached_tot,
              output_tot,
              write_tot,
              LAG(tot) OVER w AS previous_tot,
              LAG(cached_tot) OVER w AS previous_cached_tot,
              LAG(output_tot) OVER w AS previous_output_tot,
              LAG(write_tot) OVER w AS previous_write_tot,
              LAG(provider) OVER w AS previous_provider,
              LAG(instanceId) OVER w AS previous_instance_id,
              LAG(model) OVER w AS previous_model
            FROM used_only_kept
            WINDOW w AS (
              PARTITION BY thread_id, counter_provider, usageSessionId ${deltaOrder}
            )
          )
        )
      )
    ),
    token_delta_rows AS (
      SELECT thread_id, turn_id, created_at, provider, instanceId, model, reasoning, dispatch_origin, d AS tokens,
        cache_d AS cache_tokens, output_d AS output_tokens, write_d AS cache_write_tokens,
        cache_d AS split_cache_tokens,
        -- Only a delta equal to this request can establish a long-prompt tier.
        CASE WHEN provider = 'codex' AND request_tokens = d THEN d - output_d END AS prompt_tokens
      FROM cumulative_delta
      UNION ALL
      SELECT thread_id, turn_id, created_at, provider, instanceId, model, reasoning, dispatch_origin, d AS tokens,
        0 AS cache_tokens, MIN(d, output_d) AS output_tokens, MIN(d, write_d) AS cache_write_tokens,
        MIN(d, split_cache_d) AS split_cache_tokens, NULL AS prompt_tokens
      FROM used_only_delta
      UNION ALL
      SELECT
        c.thread_id,
        c.turn_id,
        c.created_at,
        'claudeAgent',
        COALESCE(tm.instanceId, s.provider_instance_id, 'claudeAgent'),
        c.model,
        tm.reasoning,
        c.dispatch_origin,
        c.tokens,
        c.cache_tokens,
        -- Claude reports its own cost per turn, so its split is not needed.
        NULL,
        NULL,
        NULL,
        NULL
      FROM claude_token_rows c
      LEFT JOIN turn_model tm
        ON tm.thread_id = c.thread_id
       AND tm.turn_id = c.turn_id
      LEFT JOIN projection_thread_sessions s ON s.thread_id = c.thread_id
    )
  `;
}

// ── Service ────────────────────────────────────────────────────────────

export interface ProfileStatsQueryShape {
  readonly getProfileStats: (
    input: StatsGetProfileStatsInput,
  ) => Effect.Effect<ProfileStats, unknown>;
  readonly getProfileTokenStats: (
    input: StatsGetProfileTokenStatsInput,
  ) => Effect.Effect<ProfileTokenStats, unknown>;
}

export class ProfileStatsQuery extends ServiceMap.Service<
  ProfileStatsQuery,
  ProfileStatsQueryShape
>()("qooqi/profileStats/ProfileStatsQuery") {}

interface PromptActivityAndProjectRow {
  readonly rowKind: "activity" | "project";
  readonly day: string | null;
  readonly hour: number | null;
  readonly count: number | null;
  readonly projectId: string | null;
  readonly title: string | null;
  readonly workspaceRoot: string | null;
  readonly promptCount: number | null;
  readonly threadCount: number | null;
  readonly activeDays: number | null;
  readonly lastWorkedAt: string | null;
}

function profileStatsErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingLegacyColumnError(error: unknown): boolean {
  return /\bno such column\b/iu.test(profileStatsErrorMessage(error));
}

const makeProfileStatsQuery = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig;

  // Imported legacy databases can briefly miss columns added after their original
  // lineage. Only that compatibility case degrades; real SQL failures should reach
  // the UI retry path instead of producing believable zero-stats.
  const legacyCompatibleQuery = <T>(
    operation: string,
    query: Effect.Effect<ReadonlyArray<T>, unknown>,
  ) =>
    query.pipe(
      Effect.catchIf(isMissingLegacyColumnError, (error) =>
        Effect.logWarning("profile stats query skipped due to missing legacy column", {
          error: profileStatsErrorMessage(error),
          operation,
        }).pipe(Effect.as([] as ReadonlyArray<T>)),
      ),
    );

  // Profile history counts all work ever done. Active and archived thread rows
  // feed these queries directly; explicit deletes purge the thread's rows AFTER
  // snapshotting the aggregates that matter into the profile_stats_deleted_*
  // tables (see profileStatsArchive.ts), so every query below merges current
  // projections with those deleted-thread aggregates.
  // ── SQL helpers ──────────────────────────────────────────────────────

  // Activity = days/hours the user actually sent a Qooqi prompt. One day-hour
  // grouping gives day totals, hour totals, and lifetime prompt count in TS.
  const queryPromptActivity = (tz: string) =>
    legacyCompatibleQuery(
      "profileStats.promptActivity",
      sql<PromptActivityRow>`
        WITH prompt_events AS (${userPromptEventsQuery(sql)}),
        localized AS (
          SELECT DATETIME(created_at, ${tz}) AS local_dt
          FROM prompt_events
        )
        SELECT
          SUBSTR(local_dt, 1, 10) AS day,
          CAST(SUBSTR(local_dt, 12, 2) AS INTEGER) AS hour,
          COUNT(*) AS count
        FROM localized
        GROUP BY day, hour
        ORDER BY day ASC, hour ASC
      `,
    );

  // Token history per local day for user-dispatched work; see tokenDeltaCtes.
  const queryTokenActivity = (tz: string) =>
    legacyCompatibleQuery(
      "profileStats.tokenActivity",
      sql<TokenDayRow>`
        WITH ${tokenDeltaCtes(sql)},
        all_tokens AS (
          SELECT created_at, provider, instanceId, model, tokens AS d
          FROM token_delta_rows
          WHERE dispatch_origin IS NULL OR dispatch_origin = 'user'
          UNION ALL
          SELECT
            a.created_at,
            COALESCE(a.provider, 'unknown') AS provider,
            COALESCE(a.provider_instance_id, a.provider, 'unknown') AS instanceId,
            COALESCE(a.model, 'unknown') AS model,
            a.tokens AS d
          FROM profile_stats_deleted_tokens a
          WHERE COALESCE(a.provider, 'unknown') != 'claudeAgent' OR a.token_accounting_version = 1
        )
        SELECT
          SUBSTR(DATETIME(created_at, ${tz}), 1, 10) AS day,
          provider,
          instanceId,
          model,
          SUM(d) AS tokens
        FROM all_tokens
        GROUP BY day, provider, instanceId, model
      `,
    );

  const queryTotalThreads = () =>
    legacyCompatibleQuery(
      "profileStats.totalThreads",
      sql<CountRow>`
        SELECT
          (SELECT COUNT(*) FROM projection_threads)
          + (SELECT COUNT(*) FROM profile_stats_deleted_threads) AS count
      `,
    );

  // Combines prompt activity and most-worked project into a single pass over
  // userPromptEventsQuery with one DATETIME() conversion per prompt. Falls back
  // to the two individual legacy-compatible queries only when an older imported
  // schema is missing a column (e.g. projection_projects.kind).
  const queryPromptActivityAndMostWorkedProject = (tz: string) =>
    sql<PromptActivityAndProjectRow>`
      WITH prompt_events AS MATERIALIZED (
        SELECT
          e.thread_id,
          e.project_id,
          e.created_at,
          DATETIME(e.created_at, ${tz}) AS local_dt
        FROM (${userPromptEventsQuery(sql)}) e
      )
      SELECT
        'activity' AS rowKind,
        SUBSTR(local_dt, 1, 10) AS day,
        CAST(SUBSTR(local_dt, 12, 2) AS INTEGER) AS hour,
        COUNT(*) AS count,
        NULL AS projectId,
        NULL AS title,
        NULL AS workspaceRoot,
        NULL AS promptCount,
        NULL AS threadCount,
        NULL AS activeDays,
        NULL AS lastWorkedAt
      FROM prompt_events
      GROUP BY day, hour
      UNION ALL
      SELECT * FROM (
        SELECT
          'project' AS rowKind,
          NULL AS day,
          NULL AS hour,
          NULL AS count,
          p.project_id AS projectId,
          p.title AS title,
          p.workspace_root AS workspaceRoot,
          COUNT(*) AS promptCount,
          COUNT(DISTINCT e.thread_id) AS threadCount,
          COUNT(DISTINCT SUBSTR(e.local_dt, 1, 10)) AS activeDays,
          MAX(e.created_at) AS lastWorkedAt
        FROM prompt_events e
        JOIN projection_projects p ON p.project_id = e.project_id
        WHERE p.kind = 'project'
        GROUP BY p.project_id, p.title, p.workspace_root
        ORDER BY
          promptCount DESC,
          activeDays DESC,
          lastWorkedAt DESC,
          p.title ASC
        LIMIT 1
      )
    `.pipe(
      Effect.map((rows) => {
        const promptActivityRows: PromptActivityRow[] = [];
        const mostWorkedProjectRows: MostWorkedProjectRow[] = [];
        for (const row of rows) {
          if (row.rowKind === "activity") {
            promptActivityRows.push({
              day: row.day,
              hour: row.hour,
              count: num(row.count),
            });
          } else {
            mostWorkedProjectRows.push({
              projectId: row.projectId,
              title: row.title,
              workspaceRoot: row.workspaceRoot,
              promptCount: num(row.promptCount),
              threadCount: num(row.threadCount),
              activeDays: num(row.activeDays),
              lastWorkedAt: row.lastWorkedAt,
            });
          }
        }
        return { promptActivityRows, mostWorkedProjectRows };
      }),
      Effect.catchIf(isMissingLegacyColumnError, () =>
        Effect.all({
          promptActivityRows: queryPromptActivity(tz),
          mostWorkedProjectRows: queryMostWorkedProject(tz),
        }),
      ),
    );

  const queryTurnInsights = () =>
    legacyCompatibleQuery(
      "profileStats.turnInsights",
      sql<TurnInsightRow>`
        WITH per_turn AS (
          SELECT
            CASE
              WHEN json_type(e.payload_json, '$.modelSelection') = 'object'
              THEN COALESCE(
                json_extract(e.payload_json, '$.modelSelection.provider'),
                json_extract(e.payload_json, '$.modelSelection.instanceId'),
                CASE
                  WHEN t.model_selection_json IS NOT NULL AND json_valid(t.model_selection_json)
                  THEN COALESCE(
                    json_extract(t.model_selection_json, '$.provider'),
                    json_extract(t.model_selection_json, '$.instanceId')
                  )
                END,
                s.provider_name
              )
              ELSE CASE
                WHEN t.model_selection_json IS NOT NULL AND json_valid(t.model_selection_json)
                THEN COALESCE(
                  json_extract(t.model_selection_json, '$.provider'),
                  json_extract(t.model_selection_json, '$.instanceId')
                )
                ELSE s.provider_name
              END
            END AS provider,
            CASE
              WHEN json_type(e.payload_json, '$.modelSelection') = 'object'
              THEN COALESCE(
                json_extract(e.payload_json, '$.modelSelection.instanceId'),
                s.provider_instance_id,
                CASE
                  WHEN t.model_selection_json IS NOT NULL AND json_valid(t.model_selection_json)
                  THEN json_extract(t.model_selection_json, '$.instanceId')
                END,
                json_extract(e.payload_json, '$.modelSelection.provider'),
                s.provider_name
              )
              ELSE CASE
                WHEN t.model_selection_json IS NOT NULL AND json_valid(t.model_selection_json)
                THEN COALESCE(
                  json_extract(t.model_selection_json, '$.instanceId'),
                  s.provider_instance_id,
                  json_extract(t.model_selection_json, '$.provider'),
                  s.provider_name
                )
                ELSE COALESCE(s.provider_instance_id, s.provider_name)
              END
            END AS instanceId,
            CASE
              WHEN json_type(e.payload_json, '$.modelSelection') = 'object'
              THEN json_extract(e.payload_json, '$.modelSelection.model')
              ELSE CASE
                WHEN t.model_selection_json IS NOT NULL AND json_valid(t.model_selection_json)
                THEN json_extract(t.model_selection_json, '$.model')
              END
            END AS model,
            CASE
              WHEN json_type(e.payload_json, '$.modelSelection') = 'object'
              THEN CASE
                -- Fast path for single-option arrays avoids correlated json_each
                -- subqueries on the canonical {id, value} shape.
                WHEN json_type(e.payload_json, '$.modelSelection.options') = 'array'
                THEN CASE
                  WHEN json_array_length(e.payload_json, '$.modelSelection.options') = 1
                  THEN CASE
                    WHEN json_extract(e.payload_json, '$.modelSelection.options[0].id') IN ('reasoningEffort', 'effort')
                    THEN json_extract(e.payload_json, '$.modelSelection.options[0].value')
                  END
                  ELSE (
                    SELECT json_extract(option_entry.value, '$.value')
                    FROM json_each(e.payload_json, '$.modelSelection.options') AS option_entry
                    WHERE json_extract(option_entry.value, '$.id') IN ('reasoningEffort', 'effort')
                    ORDER BY CASE json_extract(option_entry.value, '$.id')
                      WHEN 'reasoningEffort' THEN 0
                      ELSE 1
                    END
                    LIMIT 1
                  )
                END
                ELSE COALESCE(
                  json_extract(e.payload_json, '$.modelSelection.options.reasoningEffort'),
                  json_extract(e.payload_json, '$.modelSelection.options.effort')
                )
              END
              ELSE CASE
                WHEN t.model_selection_json IS NOT NULL AND json_valid(t.model_selection_json)
                THEN CASE
                  WHEN json_type(t.model_selection_json, '$.options') = 'array'
                  THEN CASE
                    WHEN json_array_length(t.model_selection_json, '$.options') = 1
                    THEN CASE
                      WHEN json_extract(t.model_selection_json, '$.options[0].id') IN ('reasoningEffort', 'effort')
                      THEN json_extract(t.model_selection_json, '$.options[0].value')
                    END
                    ELSE (
                      SELECT json_extract(option_entry.value, '$.value')
                      FROM json_each(t.model_selection_json, '$.options') AS option_entry
                      WHERE json_extract(option_entry.value, '$.id') IN ('reasoningEffort', 'effort')
                      ORDER BY CASE json_extract(option_entry.value, '$.id')
                        WHEN 'reasoningEffort' THEN 0
                        ELSE 1
                      END
                      LIMIT 1
                    )
                  END
                  ELSE COALESCE(
                    json_extract(t.model_selection_json, '$.options.reasoningEffort'),
                    json_extract(t.model_selection_json, '$.options.effort')
                  )
                END
              END
            END AS reasoning
          FROM orchestration_events e
          JOIN projection_threads t
            ON t.thread_id = COALESCE(json_extract(e.payload_json, '$.threadId'), e.stream_id)
          LEFT JOIN projection_thread_sessions s ON s.thread_id = t.thread_id
          LEFT JOIN projection_thread_messages um
            ON um.thread_id = t.thread_id
           AND um.message_id = json_extract(e.payload_json, '$.messageId')
          WHERE e.event_type = 'thread.turn-start-requested'
            AND (um.dispatch_origin IS NULL OR um.dispatch_origin = 'user')
        ),
        turn_counts AS (
          SELECT provider, instanceId, model, reasoning, COUNT(*) AS count
          FROM per_turn
          GROUP BY provider, instanceId, model, reasoning
          UNION ALL
          SELECT provider, COALESCE(provider_instance_id, provider) AS instanceId,
            model, reasoning, turn_count AS count
          FROM profile_stats_deleted_turns
        )
        SELECT provider, instanceId, model, reasoning, SUM(count) AS count
        FROM turn_counts
        GROUP BY provider, instanceId, model, reasoning
        ORDER BY count DESC, provider ASC, instanceId ASC, model ASC, reasoning ASC
      `,
    );

  // Lightweight projection for getProfileTokenStats, which only needs the set
  // of distinct (provider, model) pairs that have ever run user turns — skipping
  // instanceId, reasoning/options JSON parsing, counts, and sorting.
  const queryTurnProviders = () =>
    legacyCompatibleQuery(
      "profileStats.turnInsights",
      sql<Pick<TurnInsightRow, "provider" | "model">>`
        SELECT DISTINCT
          CASE
            WHEN json_type(e.payload_json, '$.modelSelection') = 'object'
            THEN COALESCE(
              json_extract(e.payload_json, '$.modelSelection.provider'),
              json_extract(e.payload_json, '$.modelSelection.instanceId'),
              CASE
                WHEN t.model_selection_json IS NOT NULL AND json_valid(t.model_selection_json)
                THEN COALESCE(
                  json_extract(t.model_selection_json, '$.provider'),
                  json_extract(t.model_selection_json, '$.instanceId')
                )
              END,
              s.provider_name
            )
            ELSE CASE
              WHEN t.model_selection_json IS NOT NULL AND json_valid(t.model_selection_json)
              THEN COALESCE(
                json_extract(t.model_selection_json, '$.provider'),
                json_extract(t.model_selection_json, '$.instanceId')
              )
              ELSE s.provider_name
            END
          END AS provider,
          CASE
            WHEN json_type(e.payload_json, '$.modelSelection') = 'object'
            THEN json_extract(e.payload_json, '$.modelSelection.model')
            ELSE CASE
              WHEN t.model_selection_json IS NOT NULL AND json_valid(t.model_selection_json)
              THEN json_extract(t.model_selection_json, '$.model')
            END
          END AS model
        FROM orchestration_events e
        JOIN projection_threads t
          ON t.thread_id = COALESCE(json_extract(e.payload_json, '$.threadId'), e.stream_id)
        LEFT JOIN projection_thread_sessions s ON s.thread_id = t.thread_id
        LEFT JOIN projection_thread_messages um
          ON um.thread_id = t.thread_id
         AND um.message_id = json_extract(e.payload_json, '$.messageId')
        WHERE e.event_type = 'thread.turn-start-requested'
          AND (um.dispatch_origin IS NULL OR um.dispatch_origin = 'user')
        UNION
        SELECT DISTINCT provider, model
        FROM profile_stats_deleted_turns
      `,
    );

  const querySkillUsageMessages = () =>
    sql<SkillUsageMessageRow>`
      SELECT
        m.message_id AS messageId,
        CASE
          WHEN m.text GLOB '*$[A-Za-z0-9]*'
            OR m.text GLOB '*/[A-Za-z0-9]*'
          THEN m.text
          ELSE NULL
        END AS text,
        m.skills_json AS skillsJson,
        m.mentions_json AS mentionsJson
      FROM projection_thread_messages m
      JOIN projection_threads t ON t.thread_id = m.thread_id
      WHERE m.role = 'user'
        AND m.source = 'native'
        AND (m.dispatch_origin IS NULL OR m.dispatch_origin = 'user')
        AND (
          (m.skills_json IS NOT NULL AND TRIM(m.skills_json) NOT IN ('', '[]'))
          OR (m.mentions_json IS NOT NULL AND TRIM(m.mentions_json) NOT IN ('', '[]'))
          OR m.text GLOB '*$[A-Za-z0-9]*'
          OR m.text GLOB '*/[A-Za-z0-9]*'
        )
      ORDER BY m.created_at ASC, m.message_id ASC
    `.pipe(
      Effect.catchIf(isMissingLegacyColumnError, (error) =>
        Effect.logWarning("profile stats skill usage fell back to text-only legacy scan", {
          error: profileStatsErrorMessage(error),
          operation: "profileStats.skillUsage",
        }).pipe(
          Effect.flatMap(
            () => sql<SkillUsageMessageRow>`
              SELECT
                m.message_id AS messageId,
                m.text AS text,
                NULL AS skillsJson,
                NULL AS mentionsJson
              FROM projection_thread_messages m
              JOIN projection_threads t ON t.thread_id = m.thread_id
              WHERE m.role = 'user'
                AND (
                  m.text GLOB '*$[A-Za-z0-9]*'
                  OR m.text GLOB '*/[A-Za-z0-9]*'
                )
              ORDER BY m.created_at ASC, m.message_id ASC
            `,
          ),
        ),
      ),
    );

  const queryArchivedSkillUsage = () =>
    legacyCompatibleQuery(
      "profileStats.archivedSkillUsage",
      sql<ArchivedSkillUsageRow>`
        SELECT name, kind, run_count AS runCount
        FROM profile_stats_deleted_skills
      `,
    );

  const queryMostWorkedProject = (tz: string) =>
    legacyCompatibleQuery(
      "profileStats.mostWorkedProject",
      sql<MostWorkedProjectRow>`
        WITH project_prompts AS (${userPromptEventsQuery(sql)})
        SELECT
          p.project_id AS projectId,
          p.title AS title,
          p.workspace_root AS workspaceRoot,
          COUNT(*) AS promptCount,
          COUNT(DISTINCT e.thread_id) AS threadCount,
          COUNT(DISTINCT SUBSTR(DATETIME(e.created_at, ${tz}), 1, 10)) AS activeDays,
          MAX(e.created_at) AS lastWorkedAt
        FROM project_prompts e
        JOIN projection_projects p ON p.project_id = e.project_id
        -- Home chats and Studio live in per-chat/container projects the user
        -- never sees as projects; they must not win the ranking.
        WHERE p.kind = 'project'
        GROUP BY p.project_id, p.title, p.workspace_root
        ORDER BY
          promptCount DESC,
          activeDays DESC,
          lastWorkedAt DESC,
          p.title ASC
        LIMIT 1
      `,
    );

  // ── Result builders ─────────────────────────────────────────────────

  const getProfileStats = (
    input: StatsGetProfileStatsInput,
  ): Effect.Effect<ProfileStats, unknown> =>
    Effect.gen(function* () {
      const tz = sqliteModifierFromUtcOffsetMinutes(input.utcOffsetMinutes);
      const todayKey = localToday(input.utcOffsetMinutes);

      const { promptActivityRows, mostWorkedProjectRows } =
        yield* queryPromptActivityAndMostWorkedProject(tz);
      const totalThreadRows = yield* queryTotalThreads();
      const turnInsightRows = yield* queryTurnInsights();
      const skillMessageRows = yield* querySkillUsageMessages();
      const archivedSkillRows = yield* queryArchivedSkillUsage();

      // ── Activity / heatmap / streaks ──
      const countByDay = new Map<string, number>();
      const hourCounts = Array.from({ length: 24 }, () => 0);
      let totalPromptsSent = 0;
      for (const row of promptActivityRows) {
        const day = nonEmptyString(row.day);
        const count = num(row.count);
        if (day) {
          countByDay.set(day, (countByDay.get(day) ?? 0) + count);
        }
        const hour = ((Math.trunc(num(row.hour)) % 24) + 24) % 24;
        hourCounts[hour] = (hourCounts[hour] ?? 0) + count;
        totalPromptsSent += count;
      }
      const heatmap = buildHeatmap(countByDay, todayKey);
      const activeDaysAsc = [...countByDay.entries()]
        .filter(([, count]) => count > 0)
        .map(([day]) => day)
        .toSorted();
      const { current: currentStreakDays, longest: longestStreakDays } = computeStreaks(
        activeDaysAsc,
        todayKey,
      );

      // ── Peak hour (single highest local-hour bucket) ──
      const totalHourTurns = hourCounts.reduce((sum, value) => sum + value, 0);
      let bestHour: number | null = null;
      let bestHourCount = 0;
      if (totalHourTurns > 0) {
        for (let hour = 0; hour < 24; hour += 1) {
          const hourCount = hourCounts[hour] ?? 0;
          if (hourCount > bestHourCount) {
            bestHourCount = hourCount;
            bestHour = hour;
          }
        }
      }
      const activeHours =
        bestHour === null
          ? { startHour: null, endHour: null, turnCount: 0, label: null }
          : {
              startHour: bestHour,
              endHour: null,
              turnCount: bestHourCount,
              label: `${formatHour(bestHour)} · ${arcName(bestHour)}`,
            };

      // ── Provider / model mix ──
      const providerModelCounts = new Map<
        string,
        {
          readonly provider: string | null;
          readonly providerKind: ProviderKind | "unknown";
          readonly instanceId: string | null;
          readonly model: string | null;
          count: number;
        }
      >();
      const reasoningCounts = new Map<string, { readonly reasoning: string; count: number }>();

      for (const row of turnInsightRows) {
        const count = num(row.count);
        const rawProvider = nonEmptyString(row.provider);
        const providerKind = normalizeProviderKind(rawProvider, row.model);
        const provider = providerKind === "unknown" ? rawProvider : providerKind;
        const instanceId =
          nonEmptyString(row.instanceId) ??
          rawProvider ??
          (providerKind === "unknown" ? null : providerKind);
        const model = nonEmptyString(row.model);
        const providerModelKey = `${provider ?? ""}\u0000${instanceId ?? ""}\u0000${model ?? ""}`;
        const existingProviderModel = providerModelCounts.get(providerModelKey);
        if (existingProviderModel) {
          existingProviderModel.count += count;
        } else {
          providerModelCounts.set(providerModelKey, {
            provider,
            providerKind,
            instanceId,
            model,
            count,
          });
        }

        const reasoning = nonEmptyString(row.reasoning);
        if (reasoning) {
          const existingReasoning = reasoningCounts.get(reasoning);
          if (existingReasoning) {
            existingReasoning.count += count;
          } else {
            reasoningCounts.set(reasoning, { reasoning, count });
          }
        }
      }

      const providerModelRows = [...providerModelCounts.values()].toSorted(
        (left, right) =>
          right.count - left.count ||
          compareNullableText(left.provider, right.provider) ||
          compareNullableText(left.instanceId, right.instanceId) ||
          compareNullableText(left.model, right.model),
      );
      const totalModelTurns = providerModelRows.reduce((sum, row) => sum + num(row.count), 0);
      const providerModels: ProviderModelUsage[] = providerModelRows.slice(0, 8).map((row) => {
        const count = num(row.count);
        return {
          provider: row.providerKind,
          instanceId: normalizeProviderInstanceId(row.instanceId),
          model: row.model ?? "unknown",
          turnCount: count,
          percent: percent1(count, totalModelTurns),
        };
      });

      const providerTurnCounts = new Map<ProviderKind, number>();
      // Turn-based ranking: the token-based one lives on ProfileTokenStats so the
      // heavy token query runs once, and clients prefer it when available.
      for (const row of providerModelRows) {
        const provider = row.providerKind;
        if (provider === "unknown") {
          continue;
        }
        providerTurnCounts.set(provider, (providerTurnCounts.get(provider) ?? 0) + num(row.count));
      }
      const totalKnownProviderTurns = [...providerTurnCounts.values()].reduce(
        (sum, count) => sum + count,
        0,
      );
      let topProvider: ProviderKind | null = null;
      let topProviderTurns = 0;
      for (const [provider, count] of providerTurnCounts) {
        if (count > topProviderTurns) {
          topProvider = provider;
          topProviderTurns = count;
        }
      }

      // ── Insights (top provider, top reasoning) ──
      const topProviderPercent =
        topProvider && totalKnownProviderTurns > 0
          ? percent1(topProviderTurns, totalKnownProviderTurns)
          : null;

      const reasoningRows = [...reasoningCounts.values()].toSorted(
        (left, right) =>
          right.count - left.count || compareNullableText(left.reasoning, right.reasoning),
      );
      const totalReasonedSelections = reasoningRows.reduce((sum, row) => sum + num(row.count), 0);
      const topReasoningRow = reasoningRows[0];
      const topReasoning = topReasoningRow?.reasoning ?? null;
      // Denominator excludes null reasoning values; those turns had no reasoning option set.
      const topReasoningPercent =
        topReasoningRow && totalReasonedSelections > 0
          ? percent1(num(topReasoningRow.count), totalReasonedSelections)
          : null;

      // ── Skills and agent mentions ──
      const allSkillUsages = aggregateProfileSkillUsageRows(skillMessageRows, archivedSkillRows);
      const skills = allSkillUsages.slice(0, SKILL_RESULT_LIMIT);
      const totalSkillsUsed = allSkillUsages.reduce((sum, row) => sum + row.runCount, 0);

      // ── Identity ──
      const homeDirBasename = nodePath.basename(config.homeDir) || "qooqi";

      return {
        generatedAt: new Date().toISOString(),
        timezone: { utcOffsetMinutes: input.utcOffsetMinutes, today: todayKey },
        identity: {
          homeDirBasename,
          initials: deriveInitials(homeDirBasename),
          defaultHandle: sanitizeHandle(homeDirBasename),
        },
        activity: {
          currentStreakDays,
          longestStreakDays,
          totalPromptsSent,
          totalThreads: num(totalThreadRows[0]?.count),
          promptsToday: countByDay.get(todayKey) ?? 0,
          heatmapMetric: "prompts",
          heatmap,
        },
        activeHours,
        insights: {
          topProvider,
          topProviderPercent,
          topReasoning,
          topReasoningPercent,
          skillsExplored: allSkillUsages.length,
          totalSkillsUsed,
        },
        providerModels,
        skills,
        mostUsedSkill: skills[0] ?? null,
        mostWorkedProject: buildMostWorkedProject(mostWorkedProjectRows[0]),
        quota: emptyQuota(),
      } satisfies ProfileStats;
    });

  const getProfileTokenStats = (
    input: StatsGetProfileTokenStatsInput,
  ): Effect.Effect<ProfileTokenStats, unknown> =>
    Effect.gen(function* () {
      const tz = sqliteModifierFromUtcOffsetMinutes(input.utcOffsetMinutes);
      const todayKey = localToday(input.utcOffsetMinutes);
      const rows = yield* queryTokenActivity(tz);
      const turnProviderRows = yield* queryTurnProviders();
      const { tokensByDay, tokensByProvider, tokensByProviderModel, lifetime } =
        aggregateTokenActivity(rows);

      let peakDay: string | null = null;
      let peakDayTokens: number | null = null;
      for (const [day, tokens] of tokensByDay) {
        if (peakDayTokens === null || tokens > peakDayTokens) {
          peakDayTokens = tokens;
          peakDay = day;
        }
      }

      const providers = [...tokensByProvider.entries()]
        .filter(([, tokens]) => tokens > 0)
        .toSorted((a, b) => b[1] - a[1])
        .map(([provider]) => provider);
      const available = lifetime > 0;

      // Providers the user actually ran turns with but whose adapters never emit
      // token telemetry — they cannot participate in token-based rankings, and the
      // UI uses this list to say so instead of silently under-reporting them.
      const providersWithTurns = new Set<ProviderKind>();
      for (const row of turnProviderRows) {
        const provider = normalizeProviderKind(row.provider, row.model);
        if (provider !== "unknown") {
          providersWithTurns.add(provider);
        }
      }
      const unavailableProviders = [...providersWithTurns]
        .filter((provider) => !tokensByProvider.has(provider))
        .toSorted();

      // "Most used provider" by tokens processed: one heavy turn is more work than
      // many tiny ones. Percent is the share among providers with token telemetry.
      const totalProviderTokens = [...tokensByProvider.values()].reduce(
        (sum, tokens) => sum + tokens,
        0,
      );
      const topProvider = providers[0] ?? null;
      const topProviderPercent =
        topProvider && totalProviderTokens > 0
          ? percent1(tokensByProvider.get(topProvider) ?? 0, totalProviderTokens)
          : null;

      // Token-based model mix, same shape/cap as the turn-based providerModels.
      // Percent is the share of ALL counted tokens (lifetime), unknowns included,
      // so the list always sums to ~100%.
      const models = [...tokensByProviderModel.values()]
        .filter((row) => row.tokens > 0)
        .toSorted(
          (left, right) =>
            right.tokens - left.tokens ||
            compareNullableText(left.provider, right.provider) ||
            compareNullableText(left.instanceId, right.instanceId) ||
            compareNullableText(left.model, right.model),
        )
        .slice(0, 8)
        .map((row) => ({
          provider: row.provider,
          instanceId: row.instanceId,
          model: row.model,
          tokens: row.tokens,
          percent: percent1(row.tokens, lifetime),
        }));

      return {
        available,
        lifetimeTotalTokens: available ? lifetime : null,
        peakDayTokens,
        peakDay,
        providers,
        unavailableProviders,
        topProvider,
        topProviderPercent,
        models,
        heatmapMetric: "tokens",
        heatmap: buildHeatmap(tokensByDay, todayKey),
      } satisfies ProfileTokenStats;
    });

  return { getProfileStats, getProfileTokenStats } satisfies ProfileStatsQueryShape;
});

export const ProfileStatsQueryLive = Layer.effect(ProfileStatsQuery, makeProfileStatsQuery);
