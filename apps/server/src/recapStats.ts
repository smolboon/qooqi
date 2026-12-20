// FILE: recapStats.ts
// Purpose: Time-window recap for the Inbox from Qooqi's local projection DB:
// prompts, chats, turns, agent run time and token deltas per slot, plus the
// window's top projects and models. Shares the token SQL with profileStats.ts.
// Layer: server stats query service (SqlClient). Available in all builds.

import {
  type ProviderKind,
  STATS_RECAP_MAX_WINDOW_MS,
  type StatsGetRecapInput,
  type StatsGetRecapResult,
  type StatsRecapModel,
  type StatsRecapProject,
  type StatsRecapSlot,
  type StatsRecapTokens,
  WsRpcError,
} from "@qooqi/contracts";
import { INBOX_BETA_FEATURE } from "@qooqi/shared/betaFeatures";
import { normalizeModelSlug, stripClaudeContextWindowSuffix } from "@qooqi/shared/model";
import { Effect, Layer, ServiceMap } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { isServerBetaFeatureEnabled } from "./betaFeatureGate";
import {
  nonEmptyString,
  normalizeProviderKind,
  num,
  tokenDeltaCtes,
  turnModelSelectionCte,
  userPromptEventsQuery,
} from "./profileStats";
import { parseIsoTimestampMs } from "./transcriptUsageParsers";

const RECAP_TOP_LIMIT = 5;
const HOUR_MS = 3_600_000;
// A turn still running from before the window counts only if it started within
// a day of it, so a legacy row no restart ever closed cannot claim the window.
const RUNNING_TURN_LOOKBACK_MS = 24 * HOUR_MS;
const MODEL_DATE_SUFFIX_PATTERN = /-\d{8}$/u;
const LOCALE_COLLATOR = new Intl.Collator();

export { parseIsoTimestampMs };

function selectTopK<T>(
  items: Iterable<T>,
  limit: number,
  predicate: (item: T) => boolean,
  compare: (left: T, right: T) => number,
): T[] {
  const top: T[] = [];
  for (const item of items) {
    if (!predicate(item)) continue;
    if (top.length === limit && compare(item, top[limit - 1]!) >= 0) {
      continue;
    }
    let insertAt = top.length < limit ? top.length : limit - 1;
    while (insertAt > 0 && compare(item, top[insertAt - 1]!) < 0) {
      top[insertAt] = top[insertAt - 1]!;
      insertAt -= 1;
    }
    top[insertAt] = item;
  }
  return top;
}

/** A half-open `[from, to)` range as canonical ISO instants and epoch ms. */
export interface RecapRange {
  readonly from: string;
  readonly to: string;
  readonly fromMs: number;
  readonly toMs: number;
}

export interface RecapRanges {
  readonly window: RecapRange;
  readonly slots: ReadonlyArray<RecapRange>;
}

/** One prompt the user sent in the window; the project only when it ranks (a real project). */
interface PromptRow {
  readonly threadId: string;
  readonly createdAt: string;
  readonly projectId: string | null;
  readonly projectTitle: string | null;
}

interface TokenBucketRow {
  readonly bucket: number;
  readonly origin: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly projectId: string | null;
  readonly title: string | null;
  readonly tokens: number;
  readonly cacheTokens: number;
}

interface TurnRow {
  readonly requestedAt: string | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly state: string | null;
  readonly provider: string | null;
  readonly model: string | null;
}

// ── Pure helpers ───────────────────────────────────────────────────────

function recapRange(fromMs: number, toMs: number): RecapRange {
  return {
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
    fromMs,
    toMs,
  };
}

/**
 * The window and its slots, as canonical ISO instants so SQL text comparisons
 * match stored timestamps. Returns an error message for a window the recap
 * refuses (reversed, too long, or boundaries outside or unordered).
 */
export function resolveRecapRanges(
  input: StatsGetRecapInput,
): RecapRanges | { readonly error: string } {
  const fromMs = Date.parse(input.from);
  const toMs = Date.parse(input.to);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) {
    return { error: "The recap window must start before it ends." };
  }
  if (toMs - fromMs > STATS_RECAP_MAX_WINDOW_MS) {
    return {
      error: `The recap window can span at most ${STATS_RECAP_MAX_WINDOW_MS / HOUR_MS} hours.`,
    };
  }
  const edges = [fromMs];
  for (const boundary of input.slotBoundaries) {
    const boundaryMs = Date.parse(boundary);
    const previousMs = edges.at(-1) ?? fromMs;
    if (!Number.isFinite(boundaryMs) || boundaryMs <= previousMs || boundaryMs >= toMs) {
      return { error: "Recap slot boundaries must be ascending and inside the window." };
    }
    edges.push(boundaryMs);
  }
  edges.push(toMs);
  return {
    window: recapRange(fromMs, toMs),
    slots: edges.slice(1).map((edgeMs, index) => recapRange(edges[index] ?? fromMs, edgeMs)),
  };
}

function recapOrigin(value: string | null): keyof StatsRecapTokens {
  return value === "automation" || value === "agent" ? value : "user";
}

/**
 * One model per release: drops the Claude context-window qualifier (`[1m]`) and
 * a provider date stamp, so the selected model a turn records and the dated id
 * its usage reports land on the same row.
 */
export function recapModelName(provider: ProviderKind | "unknown", model: string | null): string {
  const slug = nonEmptyString(model);
  if (!slug) return "unknown";
  const normalized = provider === "unknown" ? slug : (normalizeModelSlug(slug, provider) ?? slug);
  return stripClaudeContextWindowSuffix(normalized).replace(MODEL_DATE_SUFFIX_PATTERN, "");
}

/**
 * When a turn ran, in epoch ms. A turn without a completion time runs up to now
 * only while its state says it is running; anything else never ran or never
 * reported an end.
 */
export function turnRunSpan(
  turn: Pick<TurnRow, "startedAt" | "completedAt" | "state">,
  nowMs: number,
): { readonly startMs: number; readonly endMs: number } | null {
  if (!turn.startedAt) return null;
  const startMs = parseIsoTimestampMs(turn.startedAt);
  if (!Number.isFinite(startMs)) return null;
  if (turn.completedAt) {
    const completedMs = parseIsoTimestampMs(turn.completedAt);
    if (Number.isFinite(completedMs)) return { startMs, endMs: completedMs };
  }
  return turn.state === "running" ? { startMs, endMs: nowMs } : null;
}

function overlapMs(
  span: { readonly startMs: number; readonly endMs: number },
  range: RecapRange,
): number {
  const ms = Math.min(span.endMs, range.toMs) - Math.max(span.startMs, range.fromMs);
  return ms > 0 ? Math.round(ms) : 0;
}

function isWithin(ms: number, range: RecapRange): boolean {
  return ms >= range.fromMs && ms < range.toMs;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type MutableRecapSlot = Mutable<Omit<StatsRecapSlot, "tokens" | "cacheReadTokens">> & {
  tokens: Mutable<StatsRecapTokens>;
  cacheReadTokens: number;
};

function emptySlot(range: RecapRange): MutableRecapSlot {
  return {
    from: range.from,
    to: range.to,
    prompts: 0,
    chats: 0,
    turns: 0,
    failedTurns: 0,
    agentWorkMs: 0,
    tokens: { user: 0, automation: 0, agent: 0 },
    cacheReadTokens: 0,
  };
}

function findSlotIndexByMs(slots: ReadonlyArray<RecapRange>, ms: number): number {
  if (!Number.isFinite(ms) || slots.length === 0) return -1;
  let low = 0;
  let high = slots.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const slot = slots[mid]!;
    if (ms < slot.fromMs) {
      high = mid - 1;
    } else if (ms >= slot.toMs) {
      low = mid + 1;
    } else {
      return mid;
    }
  }
  return -1;
}

function findSlotIndexByIso(slots: ReadonlyArray<RecapRange>, iso: string): number {
  if (slots.length === 0) return -1;
  let low = 0;
  let high = slots.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const slot = slots[mid]!;
    if (iso < slot.from) {
      high = mid - 1;
    } else if (iso >= slot.to) {
      low = mid + 1;
    } else {
      return mid;
    }
  }
  return -1;
}

function findFirstOverlappingSlotIndex(slots: ReadonlyArray<RecapRange>, startMs: number): number {
  let low = 0;
  let high = slots.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (slots[mid]!.toMs <= startMs) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

interface RawWindowTokenRow {
  readonly createdAt: string;
  readonly origin: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly projectId: string | null;
  readonly title: string | null;
  readonly tokens: number;
  readonly cacheTokens: number;
}

function bucketRecapTokenRows(
  rows: ReadonlyArray<RawWindowTokenRow>,
  ranges: RecapRanges,
): TokenBucketRow[] {
  type MutableTokenBucket = {
    readonly bucket: number;
    readonly origin: string | null;
    readonly provider: string | null;
    readonly model: string | null;
    readonly projectId: string | null;
    readonly title: string | null;
    tokens: number;
    cacheTokens: number;
  };
  const bucketMaps = Array.from(
    { length: ranges.slots.length + 1 },
    () => new Map<string, MutableTokenBucket>(),
  );
  const addToBucket = (
    bucket: number,
    baseKey: string,
    row: RawWindowTokenRow,
    tokens: number,
    cacheTokens: number,
  ) => {
    const map = bucketMaps[bucket]!;
    const existing = map.get(baseKey);
    if (existing) {
      existing.tokens += tokens;
      existing.cacheTokens += cacheTokens;
    } else {
      map.set(baseKey, {
        bucket,
        origin: row.origin,
        provider: row.provider,
        model: row.model,
        projectId: row.projectId,
        title: row.title,
        tokens,
        cacheTokens,
      });
    }
  };
  for (const row of rows) {
    if (row.createdAt < ranges.window.from || row.createdAt >= ranges.window.to) continue;
    const baseKey = `${row.origin ?? ""}\u0000${row.provider ?? ""}\u0000${row.model ?? ""}\u0000${row.projectId ?? ""}\u0000${row.title ?? ""}`;
    const tokens = num(row.tokens);
    const cacheTokens = num(row.cacheTokens);
    addToBucket(0, baseKey, row, tokens, cacheTokens);
    const slotIndex = findSlotIndexByIso(ranges.slots, row.createdAt);
    if (slotIndex >= 0) {
      addToBucket(slotIndex + 1, baseKey, row, tokens, cacheTokens);
    }
  }
  const result: TokenBucketRow[] = [];
  for (const map of bucketMaps) {
    for (const entry of map.values()) {
      result.push(entry);
    }
  }
  return result;
}

export function buildRecap(input: {
  readonly ranges: RecapRanges;
  readonly promptRows: ReadonlyArray<PromptRow>;
  readonly tokenRows: ReadonlyArray<TokenBucketRow>;
  readonly turnRows: ReadonlyArray<TurnRow>;
  readonly nowMs: number;
}): StatsGetRecapResult {
  const { ranges } = input;
  // Same order as sqlBuckets, so a row's bucket number indexes this list.
  const totals = emptySlot(ranges.window);
  const slotRanges = ranges.slots;
  const slots = slotRanges.map((range) => emptySlot(range));
  const allSlots = [totals, ...slots];
  const slotForBucket = (bucket: unknown) => allSlots[num(bucket)];

  const projects = new Map<string, Mutable<StatsRecapProject>>();
  const projectFor = (projectId: string | null, title: string | null) => {
    const id = nonEmptyString(projectId);
    const name = nonEmptyString(title);
    if (!id || !name) return null;
    const existing = projects.get(id);
    if (existing) return existing;
    const created = { projectId: id, title: name, prompts: 0, chats: 0, tokens: 0 };
    projects.set(id, created);
    return created;
  };
  const totalChats = new Set<string>();
  const chatsBySlot = slots.map(() => new Set<string>());
  const chatsByProject = new Map<string, Set<string>>();
  for (const row of input.promptRows) {
    const createdMs = parseIsoTimestampMs(row.createdAt);
    const inWindow = isWithin(createdMs, ranges.window);
    if (inWindow) {
      totals.prompts += 1;
      totalChats.add(row.threadId);
    }
    const slotIndex = findSlotIndexByMs(slotRanges, createdMs);
    if (slotIndex >= 0) {
      slots[slotIndex]!.prompts += 1;
      chatsBySlot[slotIndex]!.add(row.threadId);
    }
    const project = inWindow ? projectFor(row.projectId, row.projectTitle) : null;
    if (!project) continue;
    project.prompts += 1;
    let chats = chatsByProject.get(project.projectId);
    if (!chats) {
      chats = new Set<string>();
      chatsByProject.set(project.projectId, chats);
    }
    chats.add(row.threadId);
  }
  totals.chats = totalChats.size;
  for (let index = 0; index < slots.length; index += 1) {
    slots[index]!.chats = chatsBySlot[index]!.size;
  }
  for (const project of projects.values()) {
    project.chats = chatsByProject.get(project.projectId)?.size ?? 0;
  }

  const models = new Map<string, Mutable<StatsRecapModel>>();
  const modelLookupCache = new Map<
    string,
    Map<
      string,
      { readonly provider: ProviderKind | "unknown"; readonly entry: Mutable<StatsRecapModel> }
    >
  >();
  const modelFor = (provider: string | null, model: string | null) => {
    const rawProvider = provider ?? "";
    const rawModel = model ?? "";
    let byModel = modelLookupCache.get(rawProvider);
    let cached = byModel?.get(rawModel);
    if (cached) return cached;
    const normalizedProvider = normalizeProviderKind(provider);
    const normalizedModel = recapModelName(normalizedProvider, model);
    const key = `${normalizedProvider}\u0000${normalizedModel}`;
    let entry = models.get(key);
    if (!entry) {
      entry = { provider: normalizedProvider, model: normalizedModel, turns: 0, tokens: 0 };
      models.set(key, entry);
    }
    cached = { provider: normalizedProvider, entry };
    if (!byModel) {
      byModel = new Map();
      modelLookupCache.set(rawProvider, byModel);
    }
    byModel.set(rawModel, cached);
    return cached;
  };

  const providersWithTokens = new Set<ProviderKind>();
  for (const row of input.tokenRows) {
    const slot = slotForBucket(row.bucket);
    const tokens = Math.round(num(row.tokens));
    if (!slot || tokens <= 0) continue;
    slot.tokens[recapOrigin(row.origin)] += tokens;
    slot.cacheReadTokens += Math.min(tokens, Math.max(0, Math.round(num(row.cacheTokens))));
    if (slot !== totals) continue;
    const resolvedModel = modelFor(row.provider, row.model);
    if (resolvedModel.provider !== "unknown") providersWithTokens.add(resolvedModel.provider);
    resolvedModel.entry.tokens += tokens;
    const project = projectFor(row.projectId, row.title);
    if (project) project.tokens += tokens;
  }

  const providersWithCompletedTurns = new Set<ProviderKind>();
  const firstSlotStartMs = slotRanges[0]?.fromMs ?? Number.POSITIVE_INFINITY;
  const lastSlotEndMs = slotRanges[slotRanges.length - 1]?.toMs ?? Number.NEGATIVE_INFINITY;
  for (const turn of input.turnRows) {
    const span = turnRunSpan(turn, input.nowMs);
    const requestedMs = turn.requestedAt ? parseIsoTimestampMs(turn.requestedAt) : Number.NaN;
    if (span) {
      totals.agentWorkMs += overlapMs(span, ranges.window);
      const clampedStart = Math.max(span.startMs, firstSlotStartMs);
      const clampedEnd = Math.min(span.endMs, lastSlotEndMs);
      if (clampedStart < clampedEnd) {
        let index = findFirstOverlappingSlotIndex(slotRanges, clampedStart);
        while (index < slotRanges.length && slotRanges[index]!.fromMs < clampedEnd) {
          slots[index]!.agentWorkMs += overlapMs(span, slotRanges[index]!);
          index += 1;
        }
      }
    }
    const inWindow = isWithin(requestedMs, ranges.window);
    if (inWindow) {
      totals.turns += 1;
      if (turn.state === "error") totals.failedTurns += 1;
    }
    const reqSlotIndex = findSlotIndexByMs(slotRanges, requestedMs);
    if (reqSlotIndex >= 0) {
      const slot = slots[reqSlotIndex]!;
      slot.turns += 1;
      if (turn.state === "error") slot.failedTurns += 1;
    }
    if (!inWindow) continue;
    const resolvedModel = modelFor(turn.provider, turn.model);
    resolvedModel.entry.turns += 1;
    // Only a completed turn proves that a provider reports no usage: a running
    // turn has none yet, and one that failed early may never have emitted any.
    if (resolvedModel.provider !== "unknown" && turn.state === "completed") {
      providersWithCompletedTurns.add(resolvedModel.provider);
    }
  }

  return {
    generatedAt: new Date(input.nowMs).toISOString(),
    totals,
    slots,
    projects: selectTopK(
      projects.values(),
      RECAP_TOP_LIMIT,
      (project) => project.prompts > 0 || project.tokens > 0,
      (left, right) =>
        right.prompts - left.prompts ||
        right.tokens - left.tokens ||
        LOCALE_COLLATOR.compare(left.title, right.title),
    ),
    models: selectTopK(
      models.values(),
      RECAP_TOP_LIMIT,
      (model) => model.turns > 0 || model.tokens > 0,
      (left, right) =>
        right.tokens - left.tokens ||
        right.turns - left.turns ||
        LOCALE_COLLATOR.compare(left.model, right.model),
    ),
    unavailableProviders: [...providersWithCompletedTurns]
      .filter((provider) => !providersWithTokens.has(provider))
      .toSorted(),
  };
}

// ── Service ────────────────────────────────────────────────────────────

export interface RecapStatsQueryShape {
  readonly getRecap: (input: StatsGetRecapInput) => Effect.Effect<StatsGetRecapResult, unknown>;
}

export class RecapStatsQuery extends ServiceMap.Service<RecapStatsQuery, RecapStatsQueryShape>()(
  "qooqi/recapStats/RecapStatsQuery",
) {}

export const makeRecapStatsQuery = (
  options: {
    readonly isInboxEnabled?: () => boolean;
    readonly now?: () => number;
  } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const isInboxEnabled =
      options.isInboxEnabled ?? (() => isServerBetaFeatureEnabled(INBOX_BETA_FEATURE));
    const now = options.now ?? Date.now;

    // Only real projects rank: per-chat and Studio containers, and deleted projects, don't.
    const queryPrompts = (ranges: RecapRanges) =>
      sql<PromptRow>`
        WITH prompt_events AS (${userPromptEventsQuery(sql, ranges.window)})
        SELECT
          e.thread_id AS threadId,
          e.created_at AS createdAt,
          p.project_id AS projectId,
          p.title AS projectTitle
        FROM prompt_events e
        LEFT JOIN projection_projects p
          ON p.project_id = e.project_id
         AND p.kind = 'project'
         AND p.deleted_at IS NULL
      `;

    // Deltas need each thread's full history (see tokenDeltaCtes), so the scope
    // is every thread with token activity in the window and the time filter
    // applies to the computed delta rows. A purged thread keeps its user prompts and
    // user tokens here (the Profile archive stores those with their times) but its
    // turns, agent time, and automation or agent tokens leave the recap: the archive
    // keeps only untimed turn totals and user-dispatched tokens.
    const queryTokens = (ranges: RecapRanges) => {
      const { window } = ranges;
      return sql<RawWindowTokenRow>`
        WITH recap_threads AS MATERIALIZED (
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
        ${tokenDeltaCtes(sql, { threadIdsQuery: sql`SELECT thread_id FROM recap_threads` })},
        recap_token_rows AS (
          SELECT
            r.created_at AS created_at,
            r.dispatch_origin AS origin,
            r.provider AS provider,
            r.model AS model,
            t.project_id AS project_id,
            r.tokens AS tokens,
            r.cache_tokens AS cache_tokens
          FROM token_delta_rows r
          JOIN projection_threads t ON t.thread_id = r.thread_id
          WHERE r.created_at >= ${window.from} AND r.created_at < ${window.to}
          UNION ALL
          -- The deletion archive keeps totals only, so its cache share is unknown.
          SELECT
            d.created_at,
            'user',
            COALESCE(d.provider, 'unknown'),
            COALESCE(d.model, 'unknown'),
            dt.project_id,
            d.tokens,
            0
          FROM profile_stats_deleted_tokens d
          LEFT JOIN profile_stats_deleted_threads dt ON dt.thread_id = d.thread_id
          WHERE d.created_at >= ${window.from}
            AND d.created_at < ${window.to}
            AND (COALESCE(d.provider, 'unknown') != 'claudeAgent' OR d.token_accounting_version = 1)
        )
        SELECT
          r.created_at AS createdAt,
          r.origin AS origin,
          r.provider AS provider,
          r.model AS model,
          p.project_id AS projectId,
          p.title AS title,
          r.tokens AS tokens,
          r.cache_tokens AS cacheTokens
        FROM recap_token_rows r
        LEFT JOIN projection_projects p
          ON p.project_id = r.project_id
         AND p.kind = 'project'
         AND p.deleted_at IS NULL
      `.pipe(Effect.map((rows) => bucketRecapTokenRows(rows, ranges)));
    };

    // Turns requested in the window, earlier turns that ran into it, and turns
    // still running since shortly before it. Subagent (provider-native child)
    // threads are left out: their parent turn already covers that work.
    const queryTurns = (ranges: RecapRanges) => {
      const { window } = ranges;
      const runningSince = new Date(window.fromMs - RUNNING_TURN_LOOKBACK_MS).toISOString();
      return sql<TurnRow>`
        WITH scoped_turns AS MATERIALIZED (
          SELECT
            pt.thread_id,
            pt.turn_id,
            pt.requested_at,
            pt.started_at,
            pt.completed_at,
            pt.state,
            th.model_selection_json
          FROM projection_turns pt
          JOIN projection_threads th ON th.thread_id = pt.thread_id
          WHERE pt.turn_id IS NOT NULL
            AND pt.requested_at < ${window.to}
            AND (
              pt.requested_at >= ${window.from}
              OR pt.completed_at >= ${window.from}
              OR (
                pt.completed_at IS NULL
                AND pt.state = 'running'
                AND pt.started_at >= ${runningSince}
              )
            )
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
        )
        SELECT
          pt.requested_at AS requestedAt,
          pt.started_at AS startedAt,
          pt.completed_at AS completedAt,
          pt.state AS state,
          COALESCE(
            tm.provider,
            CASE
              WHEN tm.instanceId = td.session_instance_id THEN td.session_provider
              ELSE tm.instanceId
            END,
            td.th_provider,
            CASE
              WHEN td.th_instance_id = td.session_instance_id THEN td.session_provider
              ELSE td.th_instance_id
            END,
            td.session_provider
          ) AS provider,
          COALESCE(tm.model, td.th_model) AS model
        FROM scoped_turns pt
        JOIN scoped_threads td ON td.thread_id = pt.thread_id
        LEFT JOIN turn_model tm ON tm.thread_id = pt.thread_id AND tm.turn_id = pt.turn_id
      `;
    };

    const getRecap: RecapStatsQueryShape["getRecap"] = (input) =>
      Effect.gen(function* () {
        if (!isInboxEnabled()) {
          return yield* Effect.fail(
            new WsRpcError({
              message: "The Inbox is unavailable on this host.",
              code: "FEATURE_UNAVAILABLE",
              retryable: false,
            }),
          );
        }
        const ranges = resolveRecapRanges(input);
        if ("error" in ranges) {
          return yield* Effect.fail(
            new WsRpcError({ message: ranges.error, code: "INVALID_INPUT", retryable: false }),
          );
        }
        // One transaction so every part of the recap reads the same snapshot.
        const rows = yield* sql.withTransaction(
          Effect.all({
            promptRows: queryPrompts(ranges),
            tokenRows: queryTokens(ranges),
            turnRows: queryTurns(ranges),
          }),
        );
        return buildRecap({ ranges, ...rows, nowMs: now() });
      });

    return { getRecap } satisfies RecapStatsQueryShape;
  });

export const RecapStatsQueryLive = Layer.effect(RecapStatsQuery, makeRecapStatsQuery());
