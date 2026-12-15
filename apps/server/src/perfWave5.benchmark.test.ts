// FILE: perfWave5.benchmark.test.ts
// Purpose: Reproducible, opt-in before/after apples-to-apples benchmark and
//          output-parity verification for Wave 5 search/stats/analytics hot paths.
// Usage:   QOOQI_WAVE5_BENCHMARK=1 bun run --cwd apps/server test src/perfWave5.benchmark.test.ts

import nodePath from "node:path";
import { performance } from "node:perf_hooks";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ORCHESTRATION_SEARCH_THREADS_MAX_EXCERPT_LENGTH,
  ORCHESTRATION_SEARCH_THREADS_MAX_LIMIT,
  type OrchestrationSearchThreadsInput,
  type OrchestrationSearchThreadsResult,
  type ProfileStats,
  type ProfileTokenStats,
  ProviderInstanceId,
  type ProviderKind,
  type StatsGetProfileStatsInput,
  type StatsGetProfileTokenStatsInput,
  type StatsGetRecapInput,
  type StatsGetRecapResult,
  type StatsGetUsageAnalyticsInput,
  type StatsGetUsageAnalyticsResult,
  type StatsRecapModel,
  type StatsRecapProject,
  type StatsRecapSlot,
  type StatsRecapTokens,
  type StatsUsageAnalyticsCostRow,
  type StatsUsageAnalyticsOrigin,
  type StatsUsageAnalyticsProject,
  type StatsUsageAnalyticsTokenRow,
  type StatsUsageAnalyticsTurnRow,
  ThreadId,
} from "@qooqi/contracts";
import { isBuiltInComposerSlashCommandName } from "@qooqi/shared/composerSlashCommands";
import { Effect, Layer, Schema } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type * as Statement from "effect/unstable/sql/Statement";
import { expect, it } from "vitest";

import { antigravityUsageModel } from "./antigravityConversationUsage.ts";
import { type TokenStatsThreadScope, tokenStatsThreadFilter } from "./claudeTokenStats.ts";
import { ServerConfig } from "./config.ts";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite.ts";
import {
  aggregateProfileSkillUsageRows,
  heatmapIntensity,
  nonEmptyString,
  normalizeProviderKind,
  num,
  ProfileStatsQuery,
  ProfileStatsQueryLive,
  sqliteModifierFromUtcOffsetMinutes,
  userPromptEventsQuery,
} from "./profileStats.ts";
import {
  buildRecap,
  makeRecapStatsQuery,
  type RecapRange,
  type RecapRanges,
  RecapStatsQuery,
  recapModelName,
  resolveRecapRanges,
  turnRunSpan,
} from "./recapStats.ts";
import {
  buildThreadSearchExcerpt,
  ThreadSearchQuery,
  ThreadSearchQueryLive,
  tokenizeThreadSearchQuery,
} from "./threadSearch.ts";
import {
  type TranscriptRecord,
  type TranscriptUsageRecord,
  transcriptTokenTotal,
} from "./transcriptUsageParsers.ts";
import {
  buildTranscriptRows,
  buildUsageAnalytics,
  estimateCost,
  makeUsageAnalyticsQuery,
  type ProjectRoot,
  type SessionFileContext,
  type SessionFileRows,
  UsageAnalyticsQuery,
} from "./usageAnalyticsStats.ts";
import { type PriceTable, priceTranscriptUsage } from "./usagePricing.ts";

const runBench = process.env.QOOQI_WAVE5_BENCHMARK === "1";

interface BenchTokenHourRow {
  readonly costUsd: null;
  readonly hour: string | null;
  readonly origin: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly projectId: string | null;
  readonly title: string | null;
  readonly tokens: number;
  readonly cacheTokens: number;
  readonly splitTokens: number;
  readonly reported: number;
  readonly promptTokens: number | null;
  readonly splitCacheTokens: number;
  readonly outputTokens: number;
  readonly cacheWriteTokens: number;
  readonly conversationId?: string | null;
  readonly archivedAntigravityDigest?: string | null;
  readonly hasLegacyAntigravityArchive?: number;
}

interface BenchTurnHourRow {
  readonly hour: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly projectId: string | null;
  readonly title: string | null;
  readonly turns: number;
  readonly failedTurns: number;
  readonly completedTurns: number;
}

interface BenchCostHourRow {
  readonly modelUsage: string | null;
  readonly hour: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly projectId: string | null;
  readonly title: string | null;
  readonly costUsd: number;
  readonly turns: number;
}

interface BenchClaudeTurn {
  hour: string;
  cwd: string;
  row?: {
    hour: string;
    provider: ProviderKind;
    model: string;
    projectId: string | null;
    turns: number;
    failedTurns: number;
  };
  failed?: boolean;
}

// ---------------------------------------------------------------------------
// Pre-optimization baseline reference implementations (exact commit 69db700e6)
// Used for apples-to-apples interleaved before/after timing & parity checks.
// ---------------------------------------------------------------------------

function baselineBuildThreadSearchExcerpt(
  text: string,
  query: string,
  tokens: readonly string[],
): string {
  const display = text.trim().replaceAll(/\s+/g, " ");
  const maxBody = ORCHESTRATION_SEARCH_THREADS_MAX_EXCERPT_LENGTH - 6;
  if (display.length <= ORCHESTRATION_SEARCH_THREADS_MAX_EXCERPT_LENGTH) {
    return display;
  }
  const lower = display.toLowerCase();
  let hitIndex = lower.indexOf(query.trim().replaceAll(/\s+/g, " ").toLowerCase());
  if (hitIndex < 0) {
    const tokenIndexes = tokens.map((token) => lower.indexOf(token)).filter((index) => index >= 0);
    hitIndex = tokenIndexes.length > 0 ? Math.min(...tokenIndexes) : 0;
  }
  const start = Math.min(Math.max(0, hitIndex - 80), Math.max(0, display.length - maxBody));
  const end = Math.min(display.length, start + maxBody);
  return `${start > 0 ? "..." : ""}${display.slice(start, end).trim()}${end < display.length ? "..." : ""}`;
}

function baselineSearchThreads(
  sql: SqlClient.SqlClient,
  input: OrchestrationSearchThreadsInput,
): Effect.Effect<OrchestrationSearchThreadsResult, unknown> {
  return Effect.gen(function* () {
    const tokens = tokenizeThreadSearchQuery(input.query);
    if (tokens.length === 0) return { matches: [] };
    const limit = Math.min(input.limit ?? 20, ORCHESTRATION_SEARCH_THREADS_MAX_LIMIT);
    const tokenPredicates = sql.join(
      " AND ",
      false,
    )(
      tokens.map(
        (token) =>
          sql`instr(lower(COALESCE(json_extract(messages.text_json, '$'), messages.text)), ${token}) > 0`,
      ),
    );
    const rows = yield* sql<{
      readonly threadId: string;
      readonly body: string;
      readonly matchCount: number;
    }>`
      WITH hits AS (
        SELECT
          messages.thread_id,
          messages.message_id,
          messages.role,
          messages.created_at,
          COALESCE(json_extract(messages.text_json, '$'), messages.text) AS body,
          threads.updated_at AS thread_updated_at
        FROM projection_thread_messages AS messages
        INNER JOIN projection_threads AS threads
          ON threads.thread_id = messages.thread_id
        INNER JOIN projection_projects AS projects
          ON projects.project_id = threads.project_id
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NULL
          AND threads.parent_thread_id IS NULL
          AND projects.deleted_at IS NULL
          AND messages.is_streaming = 0
          AND messages.role IN ('user', 'assistant')
          AND ${tokenPredicates}
      ),
      ranked AS (
        SELECT
          thread_id,
          body,
          thread_updated_at,
          COUNT(*) OVER (PARTITION BY thread_id) AS match_count,
          ROW_NUMBER() OVER (
            PARTITION BY thread_id
            ORDER BY CASE role WHEN 'user' THEN 0 ELSE 1 END, created_at DESC, message_id
          ) AS thread_rank
        FROM hits
      )
      SELECT thread_id AS "threadId", body, match_count AS "matchCount"
      FROM ranked
      WHERE thread_rank = 1
      ORDER BY thread_updated_at DESC, thread_id
      LIMIT ${limit}
    `;
    return {
      matches: rows.map((row) => ({
        threadId: ThreadId.makeUnsafe(row.threadId),
        excerpt: baselineBuildThreadSearchExcerpt(row.body, input.query, tokens),
        matchCount: row.matchCount,
      })),
    };
  });
}

function baselineTokenStatsLineageFilter(
  sql: SqlClient.SqlClient,
  column: Statement.Fragment,
  scope: TokenStatsThreadScope | undefined,
): Statement.Fragment {
  if (!scope) return sql.literal("");
  const threads = "threadId" in scope ? sql`SELECT ${scope.threadId}` : scope.threadIdsQuery;
  return sql`AND ${column} IN (
    ${threads}
    UNION
    SELECT parent_thread_id FROM projection_threads
    WHERE thread_id IN (${threads}) AND parent_thread_id IS NOT NULL
  )`;
}

function baselineJsonCount(sql: SqlClient.SqlClient, column: string, path: string) {
  return sql.literal(
    `CASE WHEN json_type(${column}, '${path}') IN ('integer', 'real')
      AND json_extract(${column}, '${path}') >= 0
      THEN json_extract(${column}, '${path}') ELSE 0 END`,
  );
}

function baselineModelUsageTokens(sql: SqlClient.SqlClient, entry: string) {
  const count = (field: string) =>
    `CASE WHEN json_type(${entry}, '$.${field}') IN ('integer', 'real')
      AND json_extract(${entry}, '$.${field}') >= 0
      THEN json_extract(${entry}, '$.${field}') ELSE 0 END`;
  return sql.literal(`CASE
    WHEN json_type(${entry}, '$.totalTokens') IN ('integer', 'real')
      AND json_extract(${entry}, '$.totalTokens') > 0
    THEN json_extract(${entry}, '$.totalTokens')
    ELSE ${count("inputTokens")} + ${count("cacheReadInputTokens")}
      + ${count("cacheCreationInputTokens")} + ${count("outputTokens")}
  END`);
}

function baselineTurnModelSelectionCte(sql: SqlClient.SqlClient, scope?: TokenStatsThreadScope) {
  const turnThreadMatch =
    scope && "threadId" in scope
      ? sql`${scope.threadId}`
      : sql.literal("json_extract(e.payload_json, '$.threadId')");
  const eventThreadScope = !scope
    ? sql.literal("")
    : "threadId" in scope
      ? sql`AND COALESCE(json_extract(e.payload_json, '$.threadId'), e.stream_id) = ${scope.threadId}`
      : sql`AND e.stream_id IN (${scope.threadIdsQuery})`;
  return sql`
    SELECT
      pt.thread_id AS thread_id,
      pt.turn_id AS turn_id,
      MAX(json_extract(e.payload_json, '$.modelSelection.provider')) AS provider,
      MAX(COALESCE(
        json_extract(e.payload_json, '$.modelSelection.instanceId'),
        json_extract(e.payload_json, '$.modelSelection.provider')
      )) AS instanceId,
      MAX(json_extract(e.payload_json, '$.modelSelection.model')) AS model,
      MAX(COALESCE(
        json_extract(e.payload_json, '$.modelSelection.options.reasoningEffort'),
        json_extract(e.payload_json, '$.modelSelection.options.effort')
      )) AS reasoning
    FROM orchestration_events e
    JOIN projection_turns pt
      ON pt.thread_id = ${turnThreadMatch}
     AND pt.pending_message_id = json_extract(e.payload_json, '$.messageId')
    WHERE e.event_type = 'thread.turn-start-requested'
      ${eventThreadScope}
      AND pt.turn_id IS NOT NULL
      AND json_type(e.payload_json, '$.modelSelection') = 'object'
    GROUP BY pt.thread_id, pt.turn_id
  `;
}

function baselineClaudeTokenActivityCtes(sql: SqlClient.SqlClient, scope?: TokenStatsThreadScope) {
  const request = (field: string) =>
    baselineJsonCount(sql, "a.payload_json", `$.claudeCache.lastRequest.${field}`);
  return sql`
    claude_completed_source AS (
      SELECT
        a.thread_id, a.turn_id, a.activity_id, a.sequence, a.created_at,
        CASE WHEN json_valid(a.payload_json) THEN a.payload_json ELSE '{}' END AS payload_json
      FROM projection_thread_activities a
      WHERE a.kind = 'turn.completed' AND a.turn_id IS NOT NULL
        ${baselineTokenStatsLineageFilter(sql, sql.literal("a.thread_id"), scope)}
    ),
    claude_request_observations AS (
      SELECT
        a.thread_id, a.turn_id, a.created_at, a.sequence, a.activity_id,
        json_extract(a.payload_json, '$.claudeCache.lifecycleGeneration') AS lifecycle_generation,
        CASE WHEN json_type(a.payload_json, '$.claudeCache.processId') = 'text'
          THEN NULLIF(json_extract(a.payload_json, '$.claudeCache.processId'), '')
        END AS process_id,
        json_extract(a.payload_json, '$.claudeCache.nativeSessionId') AS native_session_id,
        COALESCE(json_extract(a.payload_json, '$.claudeCache.lastRequest.messageId'), a.activity_id) AS message_id,
        ${request("cacheReadInputTokens")} AS cache_read_tokens
      FROM projection_thread_activities a
      WHERE a.kind = 'context-window.updated'
        ${baselineTokenStatsLineageFilter(sql, sql.literal("a.thread_id"), scope)}
        AND json_valid(a.payload_json)
        AND json_type(a.payload_json, '$.claudeCache') = 'object'
    ),
    claude_request_source AS (
      SELECT r.*,
        COALESCE('process:' || process_id, 'legacy:' || lifecycle_generation)
          || ':' || COALESCE(native_session_id, '') AS generation
      FROM claude_request_observations r
    ),
    claude_turn_requests AS (
      SELECT thread_id, turn_id, MIN(generation) AS generation,
        MIN(native_session_id) AS native_session_id, SUM(cache_read_tokens) AS cache_read_tokens
      FROM (
        SELECT r.*, ROW_NUMBER() OVER (PARTITION BY r.thread_id, r.message_id ORDER BY r.created_at ASC) AS response_rank
        FROM claude_request_source r
      )
      WHERE response_rank = 1 AND turn_id IS NOT NULL
      GROUP BY thread_id, turn_id
    ),
    claude_generation_starts AS (
      SELECT thread_id, native_session_id, generation, MIN(created_at) AS started_at
      FROM claude_request_source
      WHERE generation IS NOT NULL AND native_session_id IS NOT NULL
      GROUP BY thread_id, native_session_id, generation
    ),
    claude_generation_turns AS (
      SELECT c.thread_id, c.turn_id, t.generation, t.native_session_id, MIN(c.created_at) AS completed_at
      FROM claude_completed_source c
      JOIN claude_turn_requests t ON t.thread_id = c.thread_id AND t.turn_id = c.turn_id
      WHERE t.generation IS NOT NULL AND t.native_session_id IS NOT NULL
      GROUP BY c.thread_id, c.turn_id, t.generation, t.native_session_id
    ),
    claude_resumed_first_turns AS (
      SELECT g.thread_id, g.turn_id
      FROM (
        SELECT thread_id, turn_id, generation, native_session_id,
          ROW_NUMBER() OVER (
            PARTITION BY thread_id, native_session_id, generation ORDER BY completed_at ASC, turn_id ASC
          ) AS generation_rank
        FROM claude_generation_turns
      ) g
      JOIN claude_generation_starts current_generation
        ON current_generation.thread_id = g.thread_id
       AND current_generation.native_session_id = g.native_session_id
       AND current_generation.generation = g.generation
      WHERE g.generation_rank = 1
        AND EXISTS (
          SELECT 1 FROM claude_generation_starts earlier
          WHERE earlier.thread_id = current_generation.thread_id
            AND earlier.native_session_id = current_generation.native_session_id
            AND earlier.started_at < current_generation.started_at
        )
    ),
    claude_settled_results AS (
      SELECT c.thread_id, c.activity_id, c.sequence, c.created_at, t.generation,
        ROW_NUMBER() OVER (PARTITION BY c.thread_id ORDER BY c.created_at, c.sequence, c.activity_id) AS settlement_index,
        CASE WHEN resumed.turn_id IS NULL
          AND json_extract(c.payload_json, '$.tokenAccountingVersion') = 1
          AND json_type(c.payload_json, '$.modelUsage') = 'object'
          AND EXISTS (
            SELECT 1 FROM json_each(json_extract(c.payload_json, '$.modelUsage')) m
            WHERE m.type = 'object' AND ${baselineModelUsageTokens(sql, "m.value")} > 0
          )
          THEN 1 ELSE 0
        END AS trusted
      FROM claude_completed_source c
      LEFT JOIN claude_turn_requests t ON t.thread_id = c.thread_id AND t.turn_id = c.turn_id
      LEFT JOIN claude_resumed_first_turns resumed
        ON resumed.thread_id = c.thread_id AND resumed.turn_id = c.turn_id
      WHERE json_extract(c.payload_json, '$.claudeResultObserved') IS NOT 0
    ),
    claude_ordered_processes AS (
      SELECT thread_id, generation, started_at,
        ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY started_at, generation, native_session_id) AS process_index
      FROM claude_generation_starts
    ),
    claude_process_timeline AS (
      SELECT thread_id, started_at AS created_at, NULL AS activity_id, 0 AS is_child, process_index
      FROM claude_ordered_processes
      UNION ALL
      SELECT th.parent_thread_id, child.created_at, child.activity_id, 1, NULL
      FROM claude_completed_source child
      JOIN projection_threads th ON th.thread_id = child.thread_id
      WHERE th.creation_source = 'provider_native' AND th.parent_thread_id IS NOT NULL
    ),
    claude_process_assignments AS (
      SELECT *, MAX(process_index) OVER (
        PARTITION BY thread_id ORDER BY created_at, is_child, activity_id ROWS UNBOUNDED PRECEDING
      ) AS parent_process
      FROM claude_process_timeline
    ),
    claude_child_turns AS (
      SELECT child.activity_id, child.created_at, child.thread_id AS parent_thread_id,
        process.generation AS parent_generation
      FROM claude_process_assignments child
      LEFT JOIN claude_ordered_processes process
        ON process.thread_id = child.thread_id AND process.process_index = child.parent_process
      WHERE child.is_child = 1
    ),
    claude_settlement_timeline AS (
      SELECT parent_thread_id AS thread_id, activity_id, created_at, NULL AS sequence, 0 AS is_result, NULL AS settlement_index, parent_generation
      FROM claude_child_turns
      UNION ALL
      SELECT thread_id, activity_id, created_at, sequence, 1, settlement_index, NULL
      FROM claude_settled_results
    ),
    claude_next_settlements AS (
      SELECT *, MIN(settlement_index) OVER (
        PARTITION BY thread_id ORDER BY created_at, is_result, sequence, activity_id
        ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING
      ) AS next_settlement
      FROM claude_settlement_timeline
    ),
    claude_children_in_parent AS (
      SELECT child.activity_id
      FROM claude_next_settlements child
      JOIN claude_settled_results settled
        ON settled.thread_id = child.thread_id AND settled.settlement_index = child.next_settlement
      WHERE child.is_result = 0 AND settled.trusted = 1
        AND (child.parent_generation IS NULL OR settled.generation IS NULL OR settled.generation = child.parent_generation)
    ),
    claude_completed_ranked AS (
      SELECT a.thread_id, a.turn_id, a.activity_id, a.created_at, a.payload_json,
        COALESCE(tm.model, CASE WHEN json_valid(th.model_selection_json)
          AND (json_extract(a.payload_json, '$.provider') IS NULL
            OR json_extract(a.payload_json, '$.provider') = json_extract(th.model_selection_json, '$.provider'))
          THEN json_extract(th.model_selection_json, '$.model') END, 'unknown') AS model,
        pm.dispatch_origin,
        ROW_NUMBER() OVER (PARTITION BY a.thread_id, a.turn_id ORDER BY a.sequence DESC, a.created_at DESC, a.activity_id DESC) AS rank
      FROM claude_completed_source a
      JOIN projection_threads th ON th.thread_id = a.thread_id
      LEFT JOIN turn_model tm ON tm.thread_id = a.thread_id AND tm.turn_id = a.turn_id
      LEFT JOIN projection_turns pt ON pt.thread_id = a.thread_id AND pt.turn_id = a.turn_id
      LEFT JOIN projection_thread_messages pm
        ON pm.thread_id = pt.thread_id AND pm.message_id = pt.pending_message_id
      WHERE NOT EXISTS (SELECT 1 FROM claude_children_in_parent counted WHERE counted.activity_id = a.activity_id)
        ${tokenStatsThreadFilter(sql, sql.literal("a.thread_id"), scope)}
        AND COALESCE(
          json_extract(a.payload_json, '$.provider'), tm.provider,
          CASE WHEN json_valid(th.model_selection_json) THEN json_extract(th.model_selection_json, '$.provider') END
        ) = 'claudeAgent'
    ),
    claude_completed AS (
      SELECT c.*,
        CASE WHEN json_extract(payload_json, '$.tokenAccountingVersion') = 1
          AND json_type(payload_json, '$.modelUsage') = 'object'
          AND resumed.turn_id IS NULL
          THEN json_extract(payload_json, '$.modelUsage') END AS models,
        CASE WHEN json_extract(payload_json, '$.tokenAccountingVersion') = 1
          AND json_type(payload_json, '$.mainLoopTokens') IN ('integer', 'real')
          AND json_extract(payload_json, '$.mainLoopTokens') >= 0
          THEN CAST(json_extract(payload_json, '$.mainLoopTokens') AS INTEGER)
          ELSE legacy.tokens
        END AS main_tokens,
        CASE WHEN json_extract(payload_json, '$.tokenAccountingVersion') = 1
          AND json_type(payload_json, '$.mainLoopCacheReadTokens') IN ('integer', 'real')
          AND json_extract(payload_json, '$.mainLoopCacheReadTokens') >= 0
          THEN CAST(json_extract(payload_json, '$.mainLoopCacheReadTokens') AS INTEGER)
        END AS main_cache_read_tokens,
        requests.cache_read_tokens AS request_cache_read_tokens
      FROM claude_completed_ranked c
      LEFT JOIN profile_stats_claude_legacy_usage legacy
        ON legacy.thread_id = c.thread_id AND legacy.turn_id = c.turn_id
      LEFT JOIN claude_resumed_first_turns resumed
        ON resumed.thread_id = c.thread_id AND resumed.turn_id = c.turn_id
      LEFT JOIN claude_turn_requests requests
        ON requests.thread_id = c.thread_id AND requests.turn_id = c.turn_id
      WHERE rank = 1
    ),
    claude_model_usage_entries AS (
      SELECT c.activity_id, c.thread_id, c.turn_id, c.created_at, c.dispatch_origin,
        c.model AS fallback_model, m.key AS model,
        CASE WHEN json_valid(m.value) THEN CASE WHEN json_type(m.value) = 'object' THEN m.value ELSE '{}' END ELSE '{}' END AS usage
      FROM claude_completed c, json_each(c.models) m
    ),
    claude_model_token_candidates AS (
      SELECT activity_id, thread_id, turn_id, created_at, dispatch_origin,
        COALESCE(NULLIF(TRIM(CAST(model AS TEXT)), ''), fallback_model) AS model,
        CAST(${baselineModelUsageTokens(sql, "usage")} AS INTEGER) AS tokens,
        CAST(${baselineJsonCount(sql, "usage", "$.cacheReadInputTokens")} AS INTEGER) AS cache_tokens
      FROM claude_model_usage_entries
    ),
    claude_model_token_rows AS (
      SELECT activity_id, thread_id, turn_id, created_at, dispatch_origin, model, tokens,
        MIN(tokens, cache_tokens) AS cache_tokens
      FROM claude_model_token_candidates WHERE tokens > 0
    ),
    claude_token_rows AS (
      SELECT thread_id, turn_id, created_at, dispatch_origin, model, tokens, cache_tokens
      FROM claude_model_token_rows
      UNION ALL
      SELECT c.thread_id, c.turn_id, c.created_at, c.dispatch_origin, c.model,
        CAST(c.main_tokens AS INTEGER) AS tokens,
        CAST(MIN(c.main_tokens, COALESCE(c.main_cache_read_tokens, c.request_cache_read_tokens, 0)) AS INTEGER) AS cache_tokens
      FROM claude_completed c
      WHERE c.main_tokens > 0
        AND NOT EXISTS (SELECT 1 FROM claude_model_token_rows m WHERE m.activity_id = c.activity_id)
    )
  `;
}

function baselineTokenDeltaCtes(sql: SqlClient.SqlClient, scope?: TokenStatsThreadScope) {
  const deltaOrder = sql.literal(`
    ORDER BY CASE WHEN sequence IS NULL THEN 0 ELSE 1 END ASC, sequence ASC, created_at ASC, activity_id ASC
  `);
  return sql`
    turn_model AS (${baselineTurnModelSelectionCte(sql, scope)}),
    ${baselineClaudeTokenActivityCtes(sql, scope)},
    token_activity AS (
      SELECT
        a.thread_id AS thread_id, a.turn_id AS turn_id,
        COALESCE(
          tm.provider,
          CASE WHEN tm.instanceId = s.provider_instance_id THEN s.provider_name ELSE tm.instanceId END,
          json_extract(a.payload_json, '$.provider'),
          CASE WHEN th.model_selection_json IS NOT NULL AND json_valid(th.model_selection_json) THEN json_extract(th.model_selection_json, '$.provider') END,
          CASE WHEN th.model_selection_json IS NOT NULL AND json_valid(th.model_selection_json) THEN
            CASE WHEN json_extract(th.model_selection_json, '$.instanceId') = s.provider_instance_id THEN s.provider_name ELSE json_extract(th.model_selection_json, '$.instanceId') END
          END,
          s.provider_name, 'unknown'
        ) AS provider,
        COALESCE(
          tm.instanceId,
          CASE WHEN th.model_selection_json IS NOT NULL AND json_valid(th.model_selection_json) THEN json_extract(th.model_selection_json, '$.instanceId') END,
          s.provider_instance_id, tm.provider,
          CASE WHEN th.model_selection_json IS NOT NULL AND json_valid(th.model_selection_json) THEN json_extract(th.model_selection_json, '$.provider') END,
          s.provider_name, 'unknown'
        ) AS instanceId,
        COALESCE(
          json_extract(a.payload_json, '$.provider'), tm.provider,
          CASE WHEN th.model_selection_json IS NOT NULL AND json_valid(th.model_selection_json) THEN json_extract(th.model_selection_json, '$.provider') END,
          'unknown'
        ) AS counter_provider,
        COALESCE(
          tm.model,
          CASE WHEN th.model_selection_json IS NOT NULL AND json_valid(th.model_selection_json)
            AND (json_extract(a.payload_json, '$.provider') IS NULL OR json_extract(a.payload_json, '$.provider') = json_extract(th.model_selection_json, '$.provider'))
          THEN json_extract(th.model_selection_json, '$.model') END,
          'unknown'
        ) AS model,
        CASE
          WHEN json_extract(a.payload_json, '$.provider') = 'codex' AND INSTR(json_extract(a.payload_json, '$.usageSessionId'), ':') > 0
          THEN SUBSTR(json_extract(a.payload_json, '$.usageSessionId'), 1, INSTR(json_extract(a.payload_json, '$.usageSessionId'), ':') - 1)
          ELSE COALESCE(CAST(json_extract(a.payload_json, '$.usageSessionId') AS TEXT), '')
        END AS usageSessionId,
        COALESCE(tm.reasoning, CASE WHEN tm.model IS NULL AND json_valid(th.model_selection_json)
          THEN COALESCE(json_extract(th.model_selection_json, '$.options.reasoningEffort'), json_extract(th.model_selection_json, '$.options.effort')) END) AS reasoning,
        CAST(COALESCE(json_extract(a.payload_json, '$.totalProcessedTokens'),
          CASE WHEN json_extract(a.payload_json, '$.provider') = 'codex'
            AND json_extract(a.payload_json, '$.cumulativeUsage.inputTokens') + json_extract(a.payload_json, '$.cumulativeUsage.outputTokens') = json_extract(a.payload_json, '$.usedTokens')
            THEN json_extract(a.payload_json, '$.usedTokens') END
        ) AS INTEGER) AS tp,
        CAST(json_extract(a.payload_json, '$.usedTokens') AS INTEGER) AS ut,
        CAST(json_extract(a.payload_json, '$.cumulativeUsage.cachedInputTokens') AS INTEGER) AS ct,
        CAST(json_extract(a.payload_json, '$.cumulativeUsage.outputTokens') AS INTEGER) AS ot,
        CAST(json_extract(a.payload_json, '$.cumulativeUsage.cacheCreationInputTokens') AS INTEGER) AS wt,
        pm.dispatch_origin AS dispatch_origin, a.sequence AS sequence, a.created_at AS created_at, a.activity_id AS activity_id
      FROM projection_thread_activities a
      JOIN projection_threads th ON th.thread_id = a.thread_id
      LEFT JOIN projection_thread_sessions s ON s.thread_id = th.thread_id
      LEFT JOIN turn_model tm ON tm.thread_id = a.thread_id AND tm.turn_id = a.turn_id
      LEFT JOIN projection_turns pt ON pt.thread_id = a.thread_id AND pt.turn_id = a.turn_id
      LEFT JOIN projection_thread_messages pm ON pm.thread_id = pt.thread_id AND pm.message_id = pt.pending_message_id
      WHERE a.kind = 'context-window.updated'
        ${tokenStatsThreadFilter(sql, sql.literal("a.thread_id"), scope)}
        AND COALESCE(json_extract(a.payload_json, '$.totalProcessedTokens'), json_extract(a.payload_json, '$.usedTokens')) IS NOT NULL
    ),
    ev AS (SELECT * FROM token_activity WHERE provider != 'claudeAgent'),
    provider_model_scale AS (
      SELECT thread_id, provider, instanceId, model, usageSessionId, MAX(tp IS NOT NULL) AS has_cumulative
      FROM ev GROUP BY thread_id, provider, instanceId, model, usageSessionId
    ),
    cumulative_kept AS (
      SELECT thread_id, turn_id, counter_provider, provider, instanceId, model, usageSessionId, reasoning,
        tp AS tot, ut AS request_tokens, ct AS cached_tot, ot AS output_tot, wt AS write_tot,
        dispatch_origin, sequence, created_at, activity_id
      FROM ev WHERE tp IS NOT NULL
    ),
    cumulative_delta AS (
      SELECT thread_id, turn_id, created_at, provider, instanceId, model, reasoning, dispatch_origin, d, request_tokens,
        MIN(d, CASE WHEN cached_tot IS NULL THEN 0 WHEN previous_tot IS NULL OR tot < previous_tot THEN cached_tot WHEN previous_cached_tot IS NULL THEN 0 ELSE MAX(0, cached_tot - previous_cached_tot) END) AS cache_d,
        MIN(d, CASE WHEN output_tot IS NULL THEN NULL WHEN previous_tot IS NULL OR tot < previous_tot THEN output_tot WHEN previous_output_tot IS NULL THEN NULL ELSE MAX(0, output_tot - previous_output_tot) END) AS output_d,
        MIN(d, CASE WHEN write_tot IS NULL THEN NULL WHEN previous_tot IS NULL OR tot < previous_tot THEN write_tot WHEN previous_write_tot IS NULL THEN NULL ELSE MAX(0, write_tot - previous_write_tot) END) AS write_d
      FROM (
        SELECT *, CASE WHEN previous_tot IS NULL OR tot < previous_tot THEN tot ELSE MAX(0, tot - previous_tot) END AS d
        FROM (
          SELECT thread_id, turn_id, counter_provider, created_at, provider, instanceId, model, usageSessionId, reasoning, dispatch_origin, tot, request_tokens, cached_tot, output_tot, write_tot,
            LAG(tot) OVER (PARTITION BY thread_id, counter_provider, usageSessionId ${deltaOrder}) AS previous_tot,
            LAG(cached_tot) OVER (PARTITION BY thread_id, counter_provider, usageSessionId ${deltaOrder}) AS previous_cached_tot,
            LAG(output_tot) OVER (PARTITION BY thread_id, counter_provider, usageSessionId ${deltaOrder}) AS previous_output_tot,
            LAG(write_tot) OVER (PARTITION BY thread_id, counter_provider, usageSessionId ${deltaOrder}) AS previous_write_tot
          FROM cumulative_kept
        )
      )
    ),
    used_only_kept AS (
      SELECT ev.thread_id, ev.turn_id, ev.counter_provider, ev.provider, ev.instanceId, ev.model, ev.usageSessionId, ev.reasoning,
        ev.ut AS tot, ev.ct AS cached_tot, ev.ot AS output_tot, ev.wt AS write_tot, ev.dispatch_origin, ev.sequence, ev.created_at, ev.activity_id
      FROM ev
      JOIN provider_model_scale pms ON pms.thread_id = ev.thread_id AND pms.provider = ev.provider AND pms.instanceId = ev.instanceId AND pms.model = ev.model AND pms.usageSessionId = ev.usageSessionId
      WHERE ev.tp IS NULL AND ev.ut IS NOT NULL AND NOT pms.has_cumulative
    ),
    used_only_delta AS (
      SELECT thread_id, turn_id, created_at, provider, instanceId, model, usageSessionId, reasoning, dispatch_origin, d,
        CASE WHEN restarted THEN output_tot WHEN output_tot IS NULL OR previous_output_tot IS NULL THEN NULL ELSE MAX(0, output_tot - previous_output_tot) END AS output_d,
        CASE WHEN restarted THEN write_tot WHEN write_tot IS NULL OR previous_write_tot IS NULL THEN NULL ELSE MAX(0, write_tot - previous_write_tot) END AS write_d,
        CASE WHEN restarted THEN cached_tot WHEN cached_tot IS NULL OR previous_cached_tot IS NULL THEN NULL ELSE MAX(0, cached_tot - previous_cached_tot) END AS split_cache_d
      FROM (
        SELECT *, CASE WHEN previous_tot IS NULL THEN tot WHEN restarted THEN tot ELSE MAX(0, tot - previous_tot) END AS d
        FROM (
          SELECT *, previous_tot IS NULL OR (tot < previous_tot AND (provider != previous_provider OR instanceId != previous_instance_id OR model != previous_model)) AS restarted
          FROM (
            SELECT thread_id, turn_id, counter_provider, created_at, provider, instanceId, model, usageSessionId, reasoning, dispatch_origin, tot, cached_tot, output_tot, write_tot,
              LAG(tot) OVER (PARTITION BY thread_id, counter_provider, usageSessionId ${deltaOrder}) AS previous_tot,
              LAG(cached_tot) OVER (PARTITION BY thread_id, counter_provider, usageSessionId ${deltaOrder}) AS previous_cached_tot,
              LAG(output_tot) OVER (PARTITION BY thread_id, counter_provider, usageSessionId ${deltaOrder}) AS previous_output_tot,
              LAG(write_tot) OVER (PARTITION BY thread_id, counter_provider, usageSessionId ${deltaOrder}) AS previous_write_tot,
              LAG(provider) OVER (PARTITION BY thread_id, counter_provider, usageSessionId ${deltaOrder}) AS previous_provider,
              LAG(instanceId) OVER (PARTITION BY thread_id, counter_provider, usageSessionId ${deltaOrder}) AS previous_instance_id,
              LAG(model) OVER (PARTITION BY thread_id, counter_provider, usageSessionId ${deltaOrder}) AS previous_model
            FROM used_only_kept
          )
        )
      )
    ),
    token_delta_rows AS (
      SELECT thread_id, turn_id, created_at, provider, instanceId, model, reasoning, dispatch_origin, d AS tokens,
        cache_d AS cache_tokens, output_d AS output_tokens, write_d AS cache_write_tokens, cache_d AS split_cache_tokens,
        CASE WHEN provider = 'codex' AND request_tokens = d THEN d - output_d END AS prompt_tokens
      FROM cumulative_delta
      UNION ALL
      SELECT thread_id, turn_id, created_at, provider, instanceId, model, reasoning, dispatch_origin, d AS tokens,
        0 AS cache_tokens, MIN(d, output_d) AS output_tokens, MIN(d, write_d) AS cache_write_tokens, MIN(d, split_cache_d) AS split_cache_tokens, NULL AS prompt_tokens
      FROM used_only_delta
      UNION ALL
      SELECT c.thread_id, c.turn_id, c.created_at, 'claudeAgent', COALESCE(tm.instanceId, s.provider_instance_id, 'claudeAgent'),
        c.model, tm.reasoning, c.dispatch_origin, c.tokens, c.cache_tokens, NULL, NULL, NULL, NULL
      FROM claude_token_rows c
      LEFT JOIN turn_model tm ON tm.thread_id = c.thread_id AND tm.turn_id = c.turn_id
      LEFT JOIN projection_thread_sessions s ON s.thread_id = c.thread_id
    )
  `;
}

const BASELINE_SKILL_REGEX = new RegExp(
  `(^|[\\s([{<])([$/])([A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?(?::[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?)*)(?=$|[\\s.,!?;)\\]}>])`,
  "giu",
);
const BASELINE_TRAILING = [
  /\n*<pasted_text>\n[\s\S]*?\n<\/pasted_text>\s*$/u,
  /\n*<file_comments>\n[\s\S]*?\n<\/file_comments>\s*$/u,
  /\n*<terminal_context>\n[\s\S]*?\n<\/terminal_context>\s*$/u,
  /\n*<assistant_selection>\n[\s\S]*?\n<\/assistant_selection>\s*$/u,
] as const;

function baselineNormalizeUsageName(value: unknown): string | null {
  const name = nonEmptyString(value);
  if (!name) return null;
  const withoutPrefix = name.replace(/^[$/@]+/u, "").trim();
  return withoutPrefix.length > 0 ? withoutPrefix : null;
}

function baselineParseRefs(json: string | null): string[] {
  const val = nonEmptyString(json);
  if (!val) return [];
  try {
    const parsed: unknown = JSON.parse(val);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      if (entry && typeof entry === "object" && "name" in entry) {
        const name = baselineNormalizeUsageName((entry as { readonly name?: unknown }).name);
        return name ? [name] : [];
      }
      return [];
    });
  } catch {
    return [];
  }
}

function baselineAggregateProfileSkillUsageRows(
  rows: ReadonlyArray<{
    readonly messageId: string | null;
    readonly text: string | null;
    readonly skillsJson: string | null;
    readonly mentionsJson: string | null;
  }>,
): ProfileStats["skills"] {
  const counts = new Map<string, { name: string; kind: "skill" | "agent"; runCount: number }>();
  for (const row of rows) {
    const messageSkillCounts = new Map<
      string,
      { name: string; structuredCount: number; textCount: number }
    >();
    const messageAgentUsages = new Map<string, { name: string; kind: "agent" }>();
    const addSkill = (rawName: string, source: "structured" | "text") => {
      const name = baselineNormalizeUsageName(rawName);
      if (!name) return;
      const key = `skill\u0000${name.toLowerCase()}`;
      const next = messageSkillCounts.get(key) ?? { name, structuredCount: 0, textCount: 0 };
      if (source === "structured") next.structuredCount += 1;
      else next.textCount += 1;
      messageSkillCounts.set(key, next);
    };
    for (const name of baselineParseRefs(row.skillsJson)) addSkill(name, "structured");
    const prompt = nonEmptyString(row.text);
    if (prompt) {
      let visible = prompt;
      let stripped = true;
      while (stripped) {
        stripped = false;
        for (const pattern of BASELINE_TRAILING) {
          const next = visible.replace(pattern, "").replace(/\n+$/u, "");
          if (next !== visible) {
            visible = next;
            stripped = true;
            break;
          }
        }
      }
      if (visible.trim().length > 0) {
        BASELINE_SKILL_REGEX.lastIndex = 0;
        for (const match of visible.matchAll(BASELINE_SKILL_REGEX)) {
          const b = match[1] ?? "";
          const p = match[2] ?? "";
          const r = match[3] ?? "";
          if (b === "<" && p === "/") continue;
          if (p === "/" && isBuiltInComposerSlashCommandName(r)) continue;
          const hasExplicit = r.toLowerCase().startsWith("skill:");
          const normRaw = r.toLowerCase().startsWith("skill:") ? r.slice(6) : r;
          const name = baselineNormalizeUsageName(normRaw);
          if (name) {
            if (
              p === "$" &&
              !hasExplicit &&
              (/^\d/u.test(name) || /^[A-Z_][A-Z0-9_]*$/u.test(name))
            )
              continue;
            addSkill(name, "text");
          }
        }
      }
    }
    for (const name of baselineParseRefs(row.mentionsJson)) {
      const norm = baselineNormalizeUsageName(name);
      if (!norm) continue;
      const key = `agent\u0000${norm.toLowerCase()}`;
      if (!messageAgentUsages.has(key)) messageAgentUsages.set(key, { name: norm, kind: "agent" });
    }
    for (const usage of messageSkillCounts.values()) {
      const inc = Math.max(usage.structuredCount, usage.textCount);
      if (inc <= 0) continue;
      const key = `skill\u0000${usage.name.toLowerCase()}`;
      const existing = counts.get(key);
      if (existing) existing.runCount += inc;
      else counts.set(key, { name: usage.name, kind: "skill", runCount: inc });
    }
    for (const usage of messageAgentUsages.values()) {
      const key = `agent\u0000${usage.name.toLowerCase()}`;
      const existing = counts.get(key);
      if (existing) existing.runCount += 1;
      else counts.set(key, { ...usage, runCount: 1 });
    }
  }
  return [...counts.values()]
    .toSorted(
      (l, r) =>
        r.runCount - l.runCount ||
        (l.kind === "skill" ? 0 : 1) - (r.kind === "skill" ? 0 : 1) ||
        l.name.localeCompare(r.name),
    )
    .map((r) => ({
      name: r.name,
      displayName: `${r.kind === "skill" ? "$" : "@"}${r.name}`,
      kind: r.kind,
      runCount: r.runCount,
    }));
}

function baselineAddDays(day: string, delta: number): string {
  const [y = 1970, m = 1, d = 1] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + delta * 86_400_000).toISOString().slice(0, 10);
}

function baselineGetProfileStats(
  sql: SqlClient.SqlClient,
  input: StatsGetProfileStatsInput,
): Effect.Effect<{ readonly totalPromptsSent: number; readonly skillsCount: number }, unknown> {
  return Effect.gen(function* () {
    const tz = sqliteModifierFromUtcOffsetMinutes(input.utcOffsetMinutes);
    const todayKey = new Date(Date.now() + input.utcOffsetMinutes * 60_000)
      .toISOString()
      .slice(0, 10);
    const promptActivityRows = yield* sql<{
      readonly day: string | null;
      readonly hour: number | null;
      readonly count: number;
    }>`
      WITH prompt_events AS (${userPromptEventsQuery(sql)})
      SELECT STRFTIME('%Y-%m-%d', DATETIME(created_at, ${tz})) AS day,
        CAST(STRFTIME('%H', DATETIME(created_at, ${tz})) AS INTEGER) AS hour,
        COUNT(*) AS count
      FROM prompt_events GROUP BY day, hour ORDER BY day ASC, hour ASC
    `;
    yield* sql`SELECT (SELECT COUNT(*) FROM projection_threads) + (SELECT COUNT(*) FROM profile_stats_deleted_threads) AS count`;
    yield* sql`
      WITH per_turn AS (
        SELECT
          CASE WHEN json_type(e.payload_json, '$.modelSelection') = 'object'
            THEN COALESCE(json_extract(e.payload_json, '$.modelSelection.provider'), json_extract(e.payload_json, '$.modelSelection.instanceId'),
              CASE WHEN t.model_selection_json IS NOT NULL AND json_valid(t.model_selection_json) THEN COALESCE(json_extract(t.model_selection_json, '$.provider'), json_extract(t.model_selection_json, '$.instanceId')) END, s.provider_name)
            ELSE CASE WHEN t.model_selection_json IS NOT NULL AND json_valid(t.model_selection_json) THEN COALESCE(json_extract(t.model_selection_json, '$.provider'), json_extract(t.model_selection_json, '$.instanceId')) ELSE s.provider_name END
          END AS provider,
          CASE WHEN json_type(e.payload_json, '$.modelSelection') = 'object'
            THEN COALESCE(json_extract(e.payload_json, '$.modelSelection.instanceId'), s.provider_instance_id,
              CASE WHEN t.model_selection_json IS NOT NULL AND json_valid(t.model_selection_json) THEN json_extract(t.model_selection_json, '$.instanceId') END, json_extract(e.payload_json, '$.modelSelection.provider'), s.provider_name)
            ELSE CASE WHEN t.model_selection_json IS NOT NULL AND json_valid(t.model_selection_json) THEN COALESCE(json_extract(t.model_selection_json, '$.instanceId'), s.provider_instance_id, json_extract(t.model_selection_json, '$.provider'), s.provider_name) ELSE COALESCE(s.provider_instance_id, s.provider_name) END
          END AS instanceId,
          CASE WHEN json_type(e.payload_json, '$.modelSelection') = 'object' THEN json_extract(e.payload_json, '$.modelSelection.model')
            ELSE CASE WHEN t.model_selection_json IS NOT NULL AND json_valid(t.model_selection_json) THEN json_extract(t.model_selection_json, '$.model') END END AS model,
          CASE WHEN json_type(e.payload_json, '$.modelSelection') = 'object' THEN
            CASE WHEN json_type(e.payload_json, '$.modelSelection.options') = 'array' THEN
              (SELECT json_extract(option_entry.value, '$.value') FROM json_each(e.payload_json, '$.modelSelection.options') AS option_entry
               WHERE json_extract(option_entry.value, '$.id') IN ('reasoningEffort', 'effort')
               ORDER BY CASE json_extract(option_entry.value, '$.id') WHEN 'reasoningEffort' THEN 0 ELSE 1 END LIMIT 1)
            ELSE COALESCE(json_extract(e.payload_json, '$.modelSelection.options.reasoningEffort'), json_extract(e.payload_json, '$.modelSelection.options.effort')) END
          ELSE CASE WHEN t.model_selection_json IS NOT NULL AND json_valid(t.model_selection_json) THEN
            CASE WHEN json_type(t.model_selection_json, '$.options') = 'array' THEN
              (SELECT json_extract(option_entry.value, '$.value') FROM json_each(t.model_selection_json, '$.options') AS option_entry
               WHERE json_extract(option_entry.value, '$.id') IN ('reasoningEffort', 'effort')
               ORDER BY CASE json_extract(option_entry.value, '$.id') WHEN 'reasoningEffort' THEN 0 ELSE 1 END LIMIT 1)
            ELSE COALESCE(json_extract(t.model_selection_json, '$.options.reasoningEffort'), json_extract(t.model_selection_json, '$.options.effort')) END
          END END AS reasoning
        FROM orchestration_events e
        JOIN projection_threads t ON t.thread_id = COALESCE(json_extract(e.payload_json, '$.threadId'), e.stream_id)
        LEFT JOIN projection_thread_sessions s ON s.thread_id = t.thread_id
        LEFT JOIN projection_thread_messages um ON um.thread_id = COALESCE(json_extract(e.payload_json, '$.threadId'), e.stream_id) AND um.message_id = json_extract(e.payload_json, '$.messageId')
        WHERE e.event_type = 'thread.turn-start-requested' AND (um.dispatch_origin IS NULL OR um.dispatch_origin = 'user')
      ),
      turn_counts AS (
        SELECT provider, instanceId, model, reasoning, COUNT(*) AS count FROM per_turn GROUP BY provider, instanceId, model, reasoning
        UNION ALL
        SELECT provider, COALESCE(provider_instance_id, provider), model, reasoning, turn_count FROM profile_stats_deleted_turns
      )
      SELECT provider, instanceId, model, reasoning, SUM(count) AS count
      FROM turn_counts GROUP BY provider, instanceId, model, reasoning
      ORDER BY count DESC, provider ASC, instanceId ASC, model ASC, reasoning ASC
    `;
    const skillRows = yield* sql<{
      readonly messageId: string | null;
      readonly text: string | null;
      readonly skillsJson: string | null;
      readonly mentionsJson: string | null;
    }>`
      SELECT m.message_id AS messageId,
        CASE WHEN m.text GLOB '*$[A-Za-z0-9]*' OR m.text GLOB '*/[A-Za-z0-9]*' THEN m.text ELSE NULL END AS text,
        m.skills_json AS skillsJson, m.mentions_json AS mentionsJson
      FROM projection_thread_messages m
      JOIN projection_threads t ON t.thread_id = m.thread_id
      WHERE m.role = 'user' AND m.source = 'native'
        AND (m.dispatch_origin IS NULL OR m.dispatch_origin = 'user')
        AND ((m.skills_json IS NOT NULL AND TRIM(m.skills_json) NOT IN ('', '[]'))
          OR (m.mentions_json IS NOT NULL AND TRIM(m.mentions_json) NOT IN ('', '[]'))
          OR m.text GLOB '*$[A-Za-z0-9]*' OR m.text GLOB '*/[A-Za-z0-9]*')
      ORDER BY m.created_at ASC, m.message_id ASC
    `;
    yield* sql`SELECT name, kind, run_count AS runCount FROM profile_stats_deleted_skills`;
    yield* sql`
      WITH project_prompts AS (${userPromptEventsQuery(sql)})
      SELECT p.project_id, p.title, p.workspace_root, COUNT(*) AS promptCount,
        COUNT(DISTINCT e.thread_id) AS threadCount,
        COUNT(DISTINCT STRFTIME('%Y-%m-%d', DATETIME(e.created_at, ${tz}))) AS activeDays,
        MAX(e.created_at) AS lastWorkedAt
      FROM project_prompts e JOIN projection_projects p ON p.project_id = e.project_id
      WHERE p.kind = 'project' GROUP BY p.project_id, p.title, p.workspace_root
      ORDER BY promptCount DESC, activeDays DESC, lastWorkedAt DESC, p.title ASC LIMIT 1
    `;
    const countByDay = new Map<string, number>();
    let totalPromptsSent = 0;
    for (const row of promptActivityRows) {
      const day = nonEmptyString(row.day);
      const count = num(row.count);
      if (day) countByDay.set(day, (countByDay.get(day) ?? 0) + count);
      totalPromptsSent += count;
    }
    const windowStart = baselineAddDays(todayKey, -273);
    const activeCounts: number[] = [];
    for (const [d, c] of countByDay) {
      if (d >= windowStart && d <= todayKey && c > 0) activeCounts.push(c);
    }
    const sortedActiveCounts = activeCounts.toSorted((a, b) => a - b);
    for (let offset = 0; offset < 274; offset += 1) {
      const day = baselineAddDays(windowStart, offset);
      heatmapIntensity(countByDay.get(day) ?? 0, sortedActiveCounts);
    }
    const skills = baselineAggregateProfileSkillUsageRows(skillRows);
    return { totalPromptsSent, skillsCount: skills.length };
  });
}

function baselineGetProfileTokenStats(
  sql: SqlClient.SqlClient,
  input: StatsGetProfileTokenStatsInput,
): Effect.Effect<ProfileTokenStats, unknown> {
  return Effect.gen(function* () {
    const tz = sqliteModifierFromUtcOffsetMinutes(input.utcOffsetMinutes);
    const todayKey = new Date(Date.now() + input.utcOffsetMinutes * 60_000)
      .toISOString()
      .slice(0, 10);
    const rows = yield* sql<{
      readonly day: string | null;
      readonly provider: string | null;
      readonly instanceId: string | null;
      readonly model: string | null;
      readonly tokens: number;
    }>`
      WITH ${baselineTokenDeltaCtes(sql)},
      all_tokens AS (
        SELECT created_at, provider, instanceId, model, tokens AS d
        FROM token_delta_rows WHERE dispatch_origin IS NULL OR dispatch_origin = 'user'
        UNION ALL
        SELECT a.created_at, COALESCE(a.provider, 'unknown'), COALESCE(a.provider_instance_id, a.provider, 'unknown'), COALESCE(a.model, 'unknown'), a.tokens
        FROM profile_stats_deleted_tokens a
        WHERE COALESCE(a.provider, 'unknown') != 'claudeAgent' OR a.token_accounting_version = 1
      )
      SELECT STRFTIME('%Y-%m-%d', DATETIME(created_at, ${tz})) AS day, provider, instanceId, model, SUM(d) AS tokens
      FROM all_tokens GROUP BY day, provider, instanceId, model
    `;
    const turnInsightRows = yield* sql<{
      readonly provider: string | null;
      readonly model: string | null;
    }>`
      WITH per_turn AS (
        SELECT
          CASE WHEN json_type(e.payload_json, '$.modelSelection') = 'object'
            THEN COALESCE(json_extract(e.payload_json, '$.modelSelection.provider'), json_extract(e.payload_json, '$.modelSelection.instanceId'),
              CASE WHEN t.model_selection_json IS NOT NULL AND json_valid(t.model_selection_json) THEN COALESCE(json_extract(t.model_selection_json, '$.provider'), json_extract(t.model_selection_json, '$.instanceId')) END, s.provider_name)
            ELSE CASE WHEN t.model_selection_json IS NOT NULL AND json_valid(t.model_selection_json) THEN COALESCE(json_extract(t.model_selection_json, '$.provider'), json_extract(t.model_selection_json, '$.instanceId')) ELSE s.provider_name END
          END AS provider,
          CASE WHEN json_type(e.payload_json, '$.modelSelection') = 'object'
            THEN COALESCE(json_extract(e.payload_json, '$.modelSelection.instanceId'), s.provider_instance_id,
              CASE WHEN t.model_selection_json IS NOT NULL AND json_valid(t.model_selection_json) THEN json_extract(t.model_selection_json, '$.instanceId') END, json_extract(e.payload_json, '$.modelSelection.provider'), s.provider_name)
            ELSE CASE WHEN t.model_selection_json IS NOT NULL AND json_valid(t.model_selection_json) THEN COALESCE(json_extract(t.model_selection_json, '$.instanceId'), s.provider_instance_id, json_extract(t.model_selection_json, '$.provider'), s.provider_name) ELSE COALESCE(s.provider_instance_id, s.provider_name) END
          END AS instanceId,
          CASE WHEN json_type(e.payload_json, '$.modelSelection') = 'object' THEN json_extract(e.payload_json, '$.modelSelection.model')
            ELSE CASE WHEN t.model_selection_json IS NOT NULL AND json_valid(t.model_selection_json) THEN json_extract(t.model_selection_json, '$.model') END END AS model,
          CASE WHEN json_type(e.payload_json, '$.modelSelection') = 'object' THEN
            CASE WHEN json_type(e.payload_json, '$.modelSelection.options') = 'array' THEN
              (SELECT json_extract(option_entry.value, '$.value') FROM json_each(e.payload_json, '$.modelSelection.options') AS option_entry
               WHERE json_extract(option_entry.value, '$.id') IN ('reasoningEffort', 'effort')
               ORDER BY CASE json_extract(option_entry.value, '$.id') WHEN 'reasoningEffort' THEN 0 ELSE 1 END LIMIT 1)
            ELSE COALESCE(json_extract(e.payload_json, '$.modelSelection.options.reasoningEffort'), json_extract(e.payload_json, '$.modelSelection.options.effort')) END
          ELSE CASE WHEN t.model_selection_json IS NOT NULL AND json_valid(t.model_selection_json) THEN
            CASE WHEN json_type(t.model_selection_json, '$.options') = 'array' THEN
              (SELECT json_extract(option_entry.value, '$.value') FROM json_each(t.model_selection_json, '$.options') AS option_entry
               WHERE json_extract(option_entry.value, '$.id') IN ('reasoningEffort', 'effort')
               ORDER BY CASE json_extract(option_entry.value, '$.id') WHEN 'reasoningEffort' THEN 0 ELSE 1 END LIMIT 1)
            ELSE COALESCE(json_extract(t.model_selection_json, '$.options.reasoningEffort'), json_extract(t.model_selection_json, '$.options.effort')) END
          END END AS reasoning
        FROM orchestration_events e
        JOIN projection_threads t ON t.thread_id = COALESCE(json_extract(e.payload_json, '$.threadId'), e.stream_id)
        LEFT JOIN projection_thread_sessions s ON s.thread_id = t.thread_id
        LEFT JOIN projection_thread_messages um ON um.thread_id = COALESCE(json_extract(e.payload_json, '$.threadId'), e.stream_id) AND um.message_id = json_extract(e.payload_json, '$.messageId')
        WHERE e.event_type = 'thread.turn-start-requested' AND (um.dispatch_origin IS NULL OR um.dispatch_origin = 'user')
      ),
      turn_counts AS (
        SELECT provider, instanceId, model, reasoning, COUNT(*) AS count FROM per_turn GROUP BY provider, instanceId, model, reasoning
        UNION ALL
        SELECT provider, COALESCE(provider_instance_id, provider), model, reasoning, turn_count FROM profile_stats_deleted_turns
      )
      SELECT provider, instanceId, model, reasoning, SUM(count) AS count
      FROM turn_counts GROUP BY provider, instanceId, model, reasoning
      ORDER BY count DESC, provider ASC, instanceId ASC, model ASC, reasoning ASC
    `;
    const tokensByDay = new Map<string, number>();
    const tokensByProvider = new Map<ProviderKind, number>();
    const tokensByProviderModel = new Map<
      string,
      {
        provider: ProviderKind | "unknown";
        instanceId: ProviderInstanceId | "unknown";
        model: string;
        tokens: number;
      }
    >();
    let lifetime = 0;
    for (const row of rows) {
      const day = nonEmptyString(row.day);
      const tokens = num(row.tokens);
      if (!day || tokens <= 0) continue;
      tokensByDay.set(day, (tokensByDay.get(day) ?? 0) + tokens);
      lifetime += tokens;
      const provider = normalizeProviderKind(row.provider, row.model);
      if (provider !== "unknown")
        tokensByProvider.set(provider, (tokensByProvider.get(provider) ?? 0) + tokens);
      const rawInst = nonEmptyString(row.instanceId);
      const instanceId: ProviderInstanceId | "unknown" =
        rawInst && Schema.is(ProviderInstanceId)(rawInst) ? rawInst : "unknown";
      const model = nonEmptyString(row.model) ?? "unknown";
      const key = `${provider}\u0000${instanceId}\u0000${model}`;
      const existing = tokensByProviderModel.get(key);
      if (existing) existing.tokens += tokens;
      else tokensByProviderModel.set(key, { provider, instanceId, model, tokens });
    }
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
    const providersWithTurns = new Set<ProviderKind>();
    for (const row of turnInsightRows) {
      const provider = normalizeProviderKind(row.provider, row.model);
      if (provider !== "unknown") providersWithTurns.add(provider);
    }
    const unavailableProviders = [...providersWithTurns]
      .filter((p) => !tokensByProvider.has(p))
      .toSorted();
    const totalProviderTokens = [...tokensByProvider.values()].reduce((s, v) => s + v, 0);
    const topProvider = providers[0] ?? null;
    const topProviderPercent =
      topProvider && totalProviderTokens > 0
        ? Math.round(((tokensByProvider.get(topProvider) ?? 0) / totalProviderTokens) * 1000) / 10
        : null;
    const models = [...tokensByProviderModel.values()]
      .filter((r) => r.tokens > 0)
      .toSorted(
        (l, r) =>
          r.tokens - l.tokens ||
          l.provider.localeCompare(r.provider) ||
          l.instanceId.localeCompare(r.instanceId) ||
          l.model.localeCompare(r.model),
      )
      .slice(0, 8)
      .map((r) => ({
        provider: r.provider,
        instanceId: r.instanceId,
        model: r.model,
        tokens: r.tokens,
        percent: lifetime > 0 ? Math.round((r.tokens / lifetime) * 1000) / 10 : 0,
      }));
    const windowStart = baselineAddDays(todayKey, -273);
    const activeCounts: number[] = [];
    for (const [d, c] of tokensByDay) {
      if (d >= windowStart && d <= todayKey && c > 0) activeCounts.push(c);
    }
    const sortedActiveCounts = activeCounts.toSorted((a, b) => a - b);
    const heatmap = Array.from({ length: 274 }, (_, offset) => {
      const day = baselineAddDays(windowStart, offset);
      const count = tokensByDay.get(day) ?? 0;
      const [y = 1970, m = 1, d = 1] = day.split("-").map(Number);
      return {
        day,
        count,
        weekday: new Date(Date.UTC(y, m - 1, d)).getUTCDay(),
        intensity: heatmapIntensity(count, sortedActiveCounts),
      };
    });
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
      heatmap,
    };
  });
}

function baselineEmptyRecapSlot(range: RecapRange) {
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

function baselineIsWithin(ms: number, r: RecapRange) {
  return ms >= r.fromMs && ms < r.toMs;
}

function baselineOverlap(
  span: { readonly startMs: number; readonly endMs: number },
  r: RecapRange,
) {
  const ms = Math.min(span.endMs, r.toMs) - Math.max(span.startMs, r.fromMs);
  return ms > 0 ? Math.round(ms) : 0;
}

function baselineBuildRecap(input: {
  readonly ranges: RecapRanges;
  readonly promptRows: ReadonlyArray<{
    readonly threadId: string;
    readonly createdAt: string;
    readonly projectId: string | null;
    readonly projectTitle: string | null;
  }>;
  readonly tokenRows: ReadonlyArray<{
    readonly bucket: number;
    readonly origin: string | null;
    readonly provider: string | null;
    readonly model: string | null;
    readonly projectId: string | null;
    readonly title: string | null;
    readonly tokens: number;
    readonly cacheTokens: number;
  }>;
  readonly turnRows: ReadonlyArray<{
    readonly requestedAt: string | null;
    readonly startedAt: string | null;
    readonly completedAt: string | null;
    readonly state: string | null;
    readonly provider: string | null;
    readonly model: string | null;
  }>;
  readonly nowMs: number;
}): StatsGetRecapResult {
  const { ranges } = input;
  const buckets = [ranges.window, ...ranges.slots].map((range) => ({
    range,
    slot: baselineEmptyRecapSlot(range),
  }));
  const [totals = baselineEmptyRecapSlot(ranges.window), ...slots] = buckets.map((b) => b.slot);
  const projects = new Map<
    string,
    { projectId: string; title: string; prompts: number; chats: number; tokens: number }
  >();
  const projectFor = (idRaw: string | null, titleRaw: string | null) => {
    const id = nonEmptyString(idRaw);
    const title = nonEmptyString(titleRaw);
    if (!id || !title) return null;
    const existing = projects.get(id);
    if (existing) return existing;
    const created = { projectId: id, title, prompts: 0, chats: 0, tokens: 0 };
    projects.set(id, created);
    return created;
  };
  const chatsByBucket = buckets.map(() => new Set<string>());
  const chatsByProject = new Map<string, Set<string>>();
  for (const row of input.promptRows) {
    const createdMs = Date.parse(row.createdAt);
    buckets.forEach(({ range, slot }, index) => {
      if (!baselineIsWithin(createdMs, range)) return;
      slot.prompts += 1;
      chatsByBucket[index]?.add(row.threadId);
    });
    const project = baselineIsWithin(createdMs, ranges.window)
      ? projectFor(row.projectId, row.projectTitle)
      : null;
    if (!project) continue;
    project.prompts += 1;
    const chats = chatsByProject.get(project.projectId) ?? new Set<string>();
    chats.add(row.threadId);
    chatsByProject.set(project.projectId, chats);
  }
  buckets.forEach(({ slot }, index) => {
    slot.chats = chatsByBucket[index]?.size ?? 0;
  });
  for (const p of projects.values()) p.chats = chatsByProject.get(p.projectId)?.size ?? 0;
  const models = new Map<
    string,
    { provider: ProviderKind | "unknown"; model: string; turns: number; tokens: number }
  >();
  const modelFor = (provider: string | null, model: string | null) => {
    const p = normalizeProviderKind(provider);
    const m = recapModelName(p, model);
    const k = `${p}\u0000${m}`;
    const existing = models.get(k);
    if (existing) return existing;
    const created = { provider: p, model: m, turns: 0, tokens: 0 };
    models.set(k, created);
    return created;
  };
  const providersWithTokens = new Set<ProviderKind>();
  for (const row of input.tokenRows) {
    const slot = buckets[num(row.bucket)]?.slot;
    const tokens = Math.round(num(row.tokens));
    if (!slot || tokens <= 0) continue;
    const origin: keyof StatsRecapTokens =
      row.origin === "automation" || row.origin === "agent" ? row.origin : "user";
    slot.tokens[origin] += tokens;
    slot.cacheReadTokens += Math.min(tokens, Math.max(0, Math.round(num(row.cacheTokens))));
    if (slot !== totals) continue;
    const p = normalizeProviderKind(row.provider);
    if (p !== "unknown") providersWithTokens.add(p);
    modelFor(row.provider, row.model).tokens += tokens;
    const proj = projectFor(row.projectId, row.title);
    if (proj) proj.tokens += tokens;
  }
  const providersWithCompletedTurns = new Set<ProviderKind>();
  for (const turn of input.turnRows) {
    const span = turnRunSpan(turn, input.nowMs);
    const requestedMs = Date.parse(turn.requestedAt ?? "");
    for (const { range, slot } of buckets) {
      if (span) slot.agentWorkMs += baselineOverlap(span, range);
      if (baselineIsWithin(requestedMs, range)) {
        slot.turns += 1;
        if (turn.state === "error") slot.failedTurns += 1;
      }
    }
    if (!baselineIsWithin(requestedMs, ranges.window)) continue;
    modelFor(turn.provider, turn.model).turns += 1;
    const p = normalizeProviderKind(turn.provider);
    if (p !== "unknown" && turn.state === "completed") providersWithCompletedTurns.add(p);
  }
  return {
    generatedAt: new Date(input.nowMs).toISOString(),
    totals: totals as StatsRecapSlot,
    slots: slots as StatsRecapSlot[],
    projects: [...projects.values()]
      .filter((p) => p.prompts > 0 || p.tokens > 0)
      .toSorted(
        (l, r) => r.prompts - l.prompts || r.tokens - l.tokens || l.title.localeCompare(r.title),
      )
      .slice(0, 5) as StatsRecapProject[],
    models: [...models.values()]
      .filter((m) => m.turns > 0 || m.tokens > 0)
      .toSorted(
        (l, r) => r.tokens - l.tokens || r.turns - l.turns || l.model.localeCompare(r.model),
      )
      .slice(0, 5) as StatsRecapModel[],
    unavailableProviders: [...providersWithCompletedTurns]
      .filter((p) => !providersWithTokens.has(p))
      .toSorted(),
  };
}

function baselineGetRecap(
  sql: SqlClient.SqlClient,
  input: StatsGetRecapInput,
  nowMs: number,
): Effect.Effect<StatsGetRecapResult, unknown> {
  return Effect.gen(function* () {
    const ranges = resolveRecapRanges(input);
    if ("error" in ranges) throw new Error(ranges.error);
    const { window } = ranges;
    const bucketsCte = sql.join(
      " UNION ALL ",
      false,
    )(
      [ranges.window, ...ranges.slots].map(
        (range, index) =>
          sql`SELECT ${index} AS bucket, ${range.from} AS bucket_from, ${range.to} AS bucket_to`,
      ),
    );
    const runningSince = new Date(window.fromMs - 24 * 3_600_000).toISOString();
    const overlapsWindow = (turns: string) => {
      const alias = sql.literal(turns);
      return sql`
        ${alias}.turn_id IS NOT NULL AND ${alias}.requested_at < ${window.to}
        AND (${alias}.requested_at >= ${window.from} OR ${alias}.completed_at >= ${window.from}
          OR (${alias}.completed_at IS NULL AND ${alias}.state = 'running' AND ${alias}.started_at >= ${runningSince}))
      `;
    };
    const rows = yield* sql.withTransaction(
      Effect.all({
        promptRows: sql<{
          readonly threadId: string;
          readonly createdAt: string;
          readonly projectId: string | null;
          readonly projectTitle: string | null;
        }>`
          WITH prompt_events AS (${userPromptEventsQuery(sql, ranges.window)})
          SELECT e.thread_id AS threadId, e.created_at AS createdAt, p.project_id AS projectId, p.title AS projectTitle
          FROM prompt_events e
          LEFT JOIN projection_projects p ON p.project_id = e.project_id AND p.kind = 'project' AND p.deleted_at IS NULL
        `,
        tokenRows: sql<{
          readonly bucket: number;
          readonly origin: string | null;
          readonly provider: string | null;
          readonly model: string | null;
          readonly projectId: string | null;
          readonly title: string | null;
          readonly tokens: number;
          readonly cacheTokens: number;
        }>`
          WITH recap_threads AS (
            SELECT DISTINCT thread_id FROM projection_thread_activities
            WHERE kind IN ('context-window.updated', 'turn.completed')
              AND created_at >= ${window.from} AND created_at < ${window.to}
          ),
          ${baselineTokenDeltaCtes(sql, { threadIdsQuery: sql`SELECT thread_id FROM recap_threads` })},
          recap_buckets AS (${bucketsCte}),
          recap_token_rows AS (
            SELECT r.created_at, r.dispatch_origin AS origin, r.provider, r.model, t.project_id, r.tokens, r.cache_tokens
            FROM token_delta_rows r JOIN projection_threads t ON t.thread_id = r.thread_id
            WHERE r.created_at >= ${window.from} AND r.created_at < ${window.to}
            UNION ALL
            SELECT d.created_at, 'user', COALESCE(d.provider, 'unknown'), COALESCE(d.model, 'unknown'), dt.project_id, d.tokens, 0
            FROM profile_stats_deleted_tokens d LEFT JOIN profile_stats_deleted_threads dt ON dt.thread_id = d.thread_id
            WHERE d.created_at >= ${window.from} AND d.created_at < ${window.to}
              AND (COALESCE(d.provider, 'unknown') != 'claudeAgent' OR d.token_accounting_version = 1)
          )
          SELECT b.bucket AS bucket, r.origin AS origin, r.provider AS provider, r.model AS model,
            p.project_id AS projectId, p.title AS title, SUM(r.tokens) AS tokens, SUM(r.cache_tokens) AS cacheTokens
          FROM recap_buckets b
          JOIN recap_token_rows r ON r.created_at >= b.bucket_from AND r.created_at < b.bucket_to
          LEFT JOIN projection_projects p ON p.project_id = r.project_id AND p.kind = 'project' AND p.deleted_at IS NULL
          GROUP BY b.bucket, r.origin, r.provider, r.model, p.project_id, p.title
        `,
        turnRows: sql<{
          readonly requestedAt: string | null;
          readonly startedAt: string | null;
          readonly completedAt: string | null;
          readonly state: string | null;
          readonly provider: string | null;
          readonly model: string | null;
        }>`
          WITH turn_model AS (
            ${baselineTurnModelSelectionCte(sql, {
              threadIdsQuery: sql`SELECT scoped.thread_id FROM projection_turns scoped WHERE ${overlapsWindow("scoped")}`,
            })}
          )
          SELECT pt.requested_at AS requestedAt, pt.started_at AS startedAt, pt.completed_at AS completedAt, pt.state AS state,
            COALESCE(tm.provider, CASE WHEN tm.instanceId = s.provider_instance_id THEN s.provider_name ELSE tm.instanceId END,
              CASE WHEN json_valid(th.model_selection_json) THEN json_extract(th.model_selection_json, '$.provider') END,
              CASE WHEN json_valid(th.model_selection_json) THEN CASE WHEN json_extract(th.model_selection_json, '$.instanceId') = s.provider_instance_id THEN s.provider_name ELSE json_extract(th.model_selection_json, '$.instanceId') END END,
              s.provider_name) AS provider,
            COALESCE(tm.model, CASE WHEN json_valid(th.model_selection_json) THEN json_extract(th.model_selection_json, '$.model') END) AS model
          FROM projection_turns pt
          JOIN projection_threads th ON th.thread_id = pt.thread_id
          LEFT JOIN turn_model tm ON tm.thread_id = pt.thread_id AND tm.turn_id = pt.turn_id
          LEFT JOIN projection_thread_sessions s ON s.thread_id = pt.thread_id
          WHERE ${overlapsWindow("pt")} AND COALESCE(th.creation_source, '') != 'provider_native'
        `,
      }),
    );
    return baselineBuildRecap({ ranges, ...rows, nowMs });
  });
}

const BASELINE_QH = (column: string) =>
  `substr(${column}, 1, 14) || printf('%02d', (CAST(substr(${column}, 15, 2) AS INTEGER) / 15) * 15)`;

function baselineHourInstant(v: string | null): string | null {
  const slot = nonEmptyString(v);
  if (!slot || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/u.test(slot)) return null;
  return `${slot}:00.000Z`;
}

function baselineBuildUsageAnalytics(input: {
  readonly window: { readonly from: string; readonly to: string };
  readonly tokenRows: ReadonlyArray<BenchTokenHourRow>;
  readonly turnRows: ReadonlyArray<BenchTurnHourRow>;
  readonly costRows: ReadonlyArray<BenchCostHourRow>;
  readonly prices: PriceTable;
  readonly nowMs: number;
}): StatsGetUsageAnalyticsResult {
  const projects = new Map<string, StatsUsageAnalyticsProject>();
  const projectFor = (idRaw: string | null, titleRaw: string | null) => {
    const id = nonEmptyString(idRaw);
    const title = nonEmptyString(titleRaw);
    if (!id || !title) return null;
    if (!projects.has(id)) projects.set(id, { projectId: id, title });
    return id;
  };
  const identity = (provider: string | null, model: string | null) => {
    const p = normalizeProviderKind(provider);
    const n = p === "antigravity" && model ? antigravityUsageModel(model) : model;
    return { provider: p, model: recapModelName(p, n) };
  };
  const costs = new Map<string, StatsUsageAnalyticsCostRow & { costUsd: number; turns: number }>();
  const addCost = (row: StatsUsageAnalyticsCostRow) => {
    const k = [row.hour, row.provider, row.model, row.projectId ?? "", row.source].join("\u0000");
    const e = costs.get(k);
    if (e) {
      e.costUsd += row.costUsd;
      e.turns += row.turns;
    } else {
      costs.set(k, { ...row });
    }
  };
  const tokens = new Map<
    string,
    StatsUsageAnalyticsTokenRow & {
      tokens: number;
      cacheReadTokens: number;
      unpricedTokens: number;
      unsplitTokens: number;
    }
  >();
  const providersWithTokens = new Set<ProviderKind>();
  for (const row of input.tokenRows) {
    const hour = baselineHourInstant(row.hour);
    const total = Math.round(num(row.tokens));
    if (!hour || total <= 0) continue;
    const { provider, model } = identity(row.provider, row.model);
    if (provider !== "unknown") providersWithTokens.add(provider);
    const projectId = projectFor(row.projectId, row.title);
    const origin: StatsUsageAnalyticsOrigin =
      row.origin === "automation" || row.origin === "agent" ? row.origin : "user";
    const estimate = row.reported
      ? { costUsd: 0, unpricedTokens: 0, unsplitTokens: 0 }
      : estimateCost(input.prices, model, total, row);
    if (estimate.costUsd > 0) {
      addCost({
        hour,
        provider,
        model,
        projectId,
        source: "estimated",
        costUsd: estimate.costUsd,
        turns: 0,
      });
    }
    const k = [hour, provider, model, projectId ?? "", origin].join("\u0000");
    const next = {
      hour,
      provider,
      model,
      projectId,
      origin,
      tokens: total,
      cacheReadTokens: Math.min(total, Math.max(0, Math.round(num(row.cacheTokens)))),
      unpricedTokens: estimate.unpricedTokens,
      unsplitTokens: estimate.unsplitTokens,
    };
    const e = tokens.get(k);
    if (e) {
      e.tokens += next.tokens;
      e.cacheReadTokens += next.cacheReadTokens;
      e.unpricedTokens += next.unpricedTokens;
      e.unsplitTokens += next.unsplitTokens;
    } else tokens.set(k, next);
  }
  const turns = new Map<
    string,
    StatsUsageAnalyticsTurnRow & { turns: number; failedTurns: number }
  >();
  const providersWithCompletedTurns = new Set<ProviderKind>();
  for (const row of input.turnRows) {
    const hour = baselineHourInstant(row.hour);
    const count = Math.round(num(row.turns));
    if (!hour || count <= 0) continue;
    const { provider, model } = identity(row.provider, row.model);
    if (provider !== "unknown" && num(row.completedTurns) > 0)
      providersWithCompletedTurns.add(provider);
    const projectId = projectFor(row.projectId, row.title);
    const k = [hour, provider, model, projectId ?? ""].join("\u0000");
    const next = {
      hour,
      provider,
      model,
      projectId,
      turns: count,
      failedTurns: Math.min(count, Math.max(0, Math.round(num(row.failedTurns)))),
    };
    const e = turns.get(k);
    if (e) {
      e.turns += next.turns;
      e.failedTurns += next.failedTurns;
    } else turns.set(k, next);
  }
  for (const row of input.costRows) {
    const hour = baselineHourInstant(row.hour);
    const costUsd = num(row.costUsd);
    if (!hour || !(costUsd > 0)) continue;
    const { provider, model } = identity(row.provider, row.model);
    const projectId = projectFor(row.projectId, row.title);
    let parts: Array<readonly [string, number]> = [[model, row.costUsd]];
    if (row.modelUsage) {
      const entries = Object.entries(
        JSON.parse(row.modelUsage) as Record<string, { costUSD?: number } | null>,
      );
      if (entries.length === 1) parts = [[entries[0]![0], row.costUsd]];
      else {
        const valid = entries.flatMap(([m, e]) =>
          typeof e?.costUSD === "number" && Number.isFinite(e.costUSD) && e.costUSD >= 0
            ? [[m, e.costUSD] as const]
            : [],
        );
        const sum = valid.reduce((s, [, c]) => s + c, 0);
        if (valid.length === entries.length && sum > 0 && Math.abs(sum - row.costUsd) < 1e-8) {
          parts = valid.filter(([, c]) => c > 0);
        }
      }
    }
    for (const [index, [name, amount]] of parts.entries()) {
      addCost({
        hour,
        provider,
        model: recapModelName(provider, name),
        projectId,
        source: "reported",
        costUsd: amount,
        turns: index === 0 ? row.turns : 0,
      });
    }
  }
  return {
    generatedAt: new Date(input.nowMs).toISOString(),
    from: input.window.from,
    to: input.window.to,
    tokens: [...tokens.values()],
    turns: [...turns.values()],
    costs: [...costs.values()],
    pricing: { status: input.prices.status, fetchedAt: input.prices.fetchedAt },
    scope: "qooqi",
    sessionFileProviders: [],
    projects: [...projects.values()].toSorted((l, r) => l.title.localeCompare(r.title)),
    unavailableProviders: [...providersWithCompletedTurns]
      .filter((p) => !providersWithTokens.has(p))
      .toSorted(),
  };
}

function baselineGetUsageAnalytics(
  sql: SqlClient.SqlClient,
  input: StatsGetUsageAnalyticsInput,
  prices: PriceTable,
  nowMs: number,
): Effect.Effect<StatsGetUsageAnalyticsResult, unknown> {
  return Effect.gen(function* () {
    const window = {
      from: new Date(Date.parse(input.from)).toISOString(),
      to: new Date(Date.parse(input.to)).toISOString(),
    };
    const providerColumn = sql.literal(`
      COALESCE(
        tm.provider,
        CASE WHEN tm.instanceId = s.provider_instance_id THEN s.provider_name ELSE tm.instanceId END,
        CASE WHEN json_valid(th.model_selection_json) THEN json_extract(th.model_selection_json, '$.provider') END,
        CASE WHEN json_valid(th.model_selection_json) THEN
          CASE WHEN json_extract(th.model_selection_json, '$.instanceId') = s.provider_instance_id THEN s.provider_name ELSE json_extract(th.model_selection_json, '$.instanceId') END
        END,
        s.provider_name
      )
    `);
    const modelColumn = sql.literal(`
      COALESCE(tm.model, CASE WHEN json_valid(th.model_selection_json) THEN json_extract(th.model_selection_json, '$.model') END)
    `);
    const realProjectJoin = (col: string) =>
      sql.literal(
        `LEFT JOIN projection_projects p ON p.project_id = ${col} AND p.kind = 'project' AND p.deleted_at IS NULL`,
      );
    const rows = yield* sql.withTransaction(
      Effect.all({
        usage: sql<BenchTokenHourRow | BenchCostHourRow>`
          WITH analytics_threads AS (
            SELECT DISTINCT thread_id FROM projection_thread_activities
            WHERE kind IN ('context-window.updated', 'turn.completed')
              AND created_at >= ${window.from} AND created_at < ${window.to}
          ),
          ${baselineTokenDeltaCtes(sql, { threadIdsQuery: sql`SELECT thread_id FROM analytics_threads` })},
          completed AS (
            SELECT a.thread_id, a.turn_id, a.created_at, a.sequence, a.activity_id,
              CASE WHEN json_valid(a.payload_json) THEN json_extract(a.payload_json, '$.totalCostUsd') END AS turn_cost,
              CASE WHEN json_valid(a.payload_json) THEN json_extract(a.payload_json, '$.cumulativeCostUsd') END AS cumulative_cost,
              CASE WHEN json_valid(a.payload_json) THEN json_extract(a.payload_json, '$.provider') END AS payload_provider,
              CASE WHEN json_valid(a.payload_json) THEN json_extract(a.payload_json, '$.tokenAccountingVersion') END AS accounting_version,
              CASE WHEN json_valid(a.payload_json) THEN CASE WHEN json_type(a.payload_json, '$.modelUsage') = 'object' THEN json_extract(a.payload_json, '$.modelUsage') END END AS model_usage
            FROM projection_thread_activities a
            WHERE a.kind = 'turn.completed' AND a.thread_id IN (SELECT thread_id FROM analytics_threads)
          ),
          cumulative AS (
            SELECT thread_id, turn_id, created_at, cumulative_cost, payload_provider, accounting_version,
              LAG(cumulative_cost) OVER (PARTITION BY thread_id, COALESCE(payload_provider, '') ORDER BY CASE WHEN sequence IS NULL THEN 0 ELSE 1 END ASC, sequence ASC, created_at ASC, activity_id ASC) AS previous_cost
            FROM completed WHERE typeof(cumulative_cost) IN ('integer', 'real')
          ),
          cost_rows AS (
            SELECT thread_id, turn_id, created_at, turn_cost AS cost, payload_provider, accounting_version, model_usage
            FROM completed WHERE typeof(cumulative_cost) NOT IN ('integer', 'real') AND typeof(turn_cost) IN ('integer', 'real')
            UNION ALL
            SELECT thread_id, turn_id, created_at, CASE WHEN previous_cost IS NULL OR cumulative_cost < previous_cost THEN cumulative_cost ELSE cumulative_cost - previous_cost END, payload_provider, accounting_version, NULL
            FROM cumulative
          ),
          reported_costs AS (
            SELECT c.thread_id, c.turn_id, c.created_at, c.cost, th.project_id,
              COALESCE(c.payload_provider, ${providerColumn}) AS provider,
              CASE WHEN tm.turn_id IS NOT NULL AND (c.payload_provider IS NULL OR c.payload_provider = ${providerColumn}) THEN tm.model
                WHEN tm.turn_id IS NULL AND c.model_usage IS NOT NULL THEN (SELECT CASE WHEN COUNT(*) = 1 THEN MAX(key) END FROM json_each(c.model_usage)) END AS model,
              CASE WHEN COALESCE(c.payload_provider, ${providerColumn}) = 'claudeAgent' THEN c.model_usage END AS model_usage
            FROM cost_rows c
            JOIN projection_threads th ON th.thread_id = c.thread_id
            LEFT JOIN turn_model tm ON tm.thread_id = c.thread_id AND tm.turn_id = c.turn_id
            LEFT JOIN projection_thread_sessions s ON s.thread_id = c.thread_id
            LEFT JOIN claude_resumed_first_turns resumed ON resumed.thread_id = c.thread_id AND resumed.turn_id = c.turn_id
            WHERE c.cost >= 0 AND (COALESCE(c.payload_provider, ${providerColumn}, '') != 'claudeAgent' OR (c.accounting_version = 1 AND resumed.turn_id IS NULL))
          ),
          covered_turns AS (SELECT DISTINCT thread_id, turn_id, provider FROM reported_costs WHERE turn_id IS NOT NULL),
          unlinked_completions AS (
            SELECT c.thread_id, c.turn_id, MIN(c.payload_provider) AS provider,
              CASE WHEN COUNT(DISTINCT c.payload_provider) <= 1 AND COUNT(DISTINCT m.key) = 1 THEN MIN(m.key) END AS model
            FROM completed c
            LEFT JOIN turn_model tm ON tm.thread_id = c.thread_id AND tm.turn_id = c.turn_id
            LEFT JOIN json_each(c.model_usage) m
            WHERE c.turn_id IS NOT NULL AND tm.turn_id IS NULL
            GROUP BY c.thread_id, c.turn_id
          ),
          agy_conversations AS (
            SELECT thread_id,
              CASE json_type(resume_cursor_json) WHEN 'text' THEN json_extract(resume_cursor_json, '$')
                WHEN 'object' THEN COALESCE(json_extract(resume_cursor_json, '$.sessionId'), json_extract(resume_cursor_json, '$.conversationId'), json_extract(resume_cursor_json, '$.providerThreadId'), json_extract(resume_cursor_json, '$.id'))
              END AS conversation_id
            FROM provider_session_runtime
            WHERE provider_name = 'antigravity' AND json_valid(resume_cursor_json) AND thread_id IN (SELECT thread_id FROM analytics_threads)
          ),
          analytics_token_rows AS (
            SELECT r.created_at, r.dispatch_origin AS origin, r.provider,
              CASE WHEN completion.turn_id IS NULL THEN r.model WHEN completion.provider IS NULL OR completion.provider = r.provider THEN COALESCE(completion.model, 'unknown') ELSE 'unknown' END AS model,
              t.project_id, r.tokens, r.cache_tokens, r.output_tokens, r.cache_write_tokens, r.split_cache_tokens,
              agy.conversation_id, NULL AS archived_antigravity_digest, 0 AS is_archived,
              covered.turn_id IS NOT NULL AS reported, CASE WHEN covered.turn_id IS NULL THEN r.prompt_tokens END AS prompt_tokens
            FROM token_delta_rows r
            JOIN projection_threads t ON t.thread_id = r.thread_id
            LEFT JOIN covered_turns covered ON covered.thread_id = r.thread_id AND covered.turn_id = r.turn_id AND covered.provider = r.provider
            LEFT JOIN unlinked_completions completion ON completion.thread_id = r.thread_id AND completion.turn_id = r.turn_id
            LEFT JOIN agy_conversations agy ON agy.thread_id = r.thread_id
            WHERE r.created_at >= ${window.from} AND r.created_at < ${window.to}
            UNION ALL
            SELECT d.created_at, 'user', COALESCE(d.provider, 'unknown'), COALESCE(d.model, 'unknown'), dt.project_id, d.tokens, 0, NULL, NULL, NULL, NULL, d.antigravity_session_digest, 1, 0, NULL
            FROM profile_stats_deleted_tokens d LEFT JOIN profile_stats_deleted_threads dt ON dt.thread_id = d.thread_id
            WHERE d.created_at >= ${window.from} AND d.created_at < ${window.to} AND (COALESCE(d.provider, 'unknown') != 'claudeAgent' OR d.token_accounting_version = 1)
            UNION ALL
            SELECT d.created_at, d.dispatch_origin, d.provider, d.model, d.project_id, d.tokens, 0, NULL, NULL, NULL, NULL, d.antigravity_session_digest, 1, 0, NULL
            FROM usage_analytics_deleted_tokens d WHERE d.created_at >= ${window.from} AND d.created_at < ${window.to}
          )
          SELECT ${sql.literal(BASELINE_QH("r.created_at"))} AS hour, r.origin, r.provider, r.model, p.project_id AS projectId, p.title,
            SUM(r.tokens) AS tokens, SUM(r.cache_tokens) AS cacheTokens,
            SUM(CASE WHEN r.output_tokens IS NOT NULL THEN r.tokens ELSE 0 END) AS splitTokens,
            SUM(CASE WHEN r.output_tokens IS NOT NULL THEN COALESCE(r.split_cache_tokens, 0) ELSE 0 END) AS splitCacheTokens,
            SUM(COALESCE(r.output_tokens, 0)) AS outputTokens,
            SUM(CASE WHEN r.output_tokens IS NOT NULL THEN COALESCE(r.cache_write_tokens, 0) ELSE 0 END) AS cacheWriteTokens,
            r.conversation_id AS conversationId, r.archived_antigravity_digest AS archivedAntigravityDigest,
            MAX(CASE WHEN r.is_archived = 1 AND r.provider = 'antigravity' AND r.archived_antigravity_digest IS NULL THEN 1 ELSE 0 END) AS hasLegacyAntigravityArchive,
            r.reported, r.prompt_tokens AS promptTokens, NULL AS costUsd, NULL AS turns, NULL AS modelUsage
          FROM analytics_token_rows r ${realProjectJoin("r.project_id")}
          GROUP BY hour, r.origin, r.provider, r.model, p.project_id, p.title, r.conversation_id, r.archived_antigravity_digest, r.reported, r.prompt_tokens
          UNION ALL
          SELECT ${sql.literal(BASELINE_QH("c.created_at"))}, NULL, c.provider, c.model, p.project_id, p.title,
            NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, c.cost, 1, c.model_usage
          FROM reported_costs c ${realProjectJoin("c.project_id")}
          WHERE c.created_at >= ${window.from} AND c.created_at < ${window.to} AND c.cost > 0
        `,
        turnRows: sql<BenchTurnHourRow>`
          WITH turn_model AS (
            ${baselineTurnModelSelectionCte(sql, {
              threadIdsQuery: sql`
                SELECT scoped.thread_id FROM projection_turns scoped
                WHERE scoped.turn_id IS NOT NULL AND scoped.requested_at >= ${window.from} AND scoped.requested_at < ${window.to}
              `,
            })}
          ),
          finished AS (
            SELECT thread_id, turn_id, MAX(json_extract(payload_json, '$.provider')) AS provider,
              CASE WHEN COUNT(*) = 1 AND json_type(payload_json, '$.modelUsage') = 'object'
                THEN (SELECT CASE WHEN COUNT(*) = 1 THEN MAX(key) END FROM json_each(payload_json, '$.modelUsage')) END AS model
            FROM projection_thread_activities
            WHERE kind = 'turn.completed' AND json_valid(payload_json) AND created_at >= ${window.from} AND turn_id IS NOT NULL
            GROUP BY thread_id, turn_id
          )
          SELECT hour, provider, model, projectId, title, COUNT(*) AS turns,
            SUM(CASE WHEN state = 'error' THEN 1 ELSE 0 END) AS failedTurns,
            SUM(CASE WHEN state = 'completed' THEN 1 ELSE 0 END) AS completedTurns
          FROM (
            SELECT ${sql.literal(BASELINE_QH("pt.requested_at"))} AS hour, COALESCE(f.provider, ${providerColumn}) AS provider,
              CASE WHEN f.turn_id IS NOT NULL THEN f.model ELSE ${modelColumn} END AS model,
              p.project_id AS projectId, p.title AS title, pt.state AS state
            FROM projection_turns pt
            JOIN projection_threads th ON th.thread_id = pt.thread_id
            LEFT JOIN turn_model tm ON tm.thread_id = pt.thread_id AND tm.turn_id = pt.turn_id
            LEFT JOIN finished f ON tm.turn_id IS NULL AND f.thread_id = pt.thread_id AND f.turn_id = pt.turn_id
            LEFT JOIN projection_thread_sessions s ON s.thread_id = pt.thread_id
            ${realProjectJoin("th.project_id")}
            WHERE pt.turn_id IS NOT NULL AND pt.requested_at >= ${window.from} AND pt.requested_at < ${window.to}
              AND COALESCE(th.creation_source, '') != 'provider_native'
          )
          GROUP BY hour, provider, model, projectId, title
        `,
      }),
    );
    const tokenRows: BenchTokenHourRow[] = [];
    const costRows: BenchCostHourRow[] = [];
    for (const row of rows.usage) {
      if (row.costUsd === null) tokenRows.push(row);
      else costRows.push(row);
    }
    return baselineBuildUsageAnalytics({
      window,
      tokenRows,
      turnRows: rows.turnRows,
      costRows,
      prices,
      nowMs,
    });
  });
}

function baselineUtcHour(ms: number): string {
  return new Date(Math.floor(ms / (15 * 60 * 1000)) * (15 * 60 * 1000)).toISOString();
}

function baselineBuildTranscriptRows(input: {
  readonly scan: { readonly files: ReadonlyArray<ReadonlyArray<TranscriptRecord>> };
  readonly window: { readonly from: string; readonly to: string };
  readonly prices: PriceTable;
  readonly projectRoots: ReadonlyArray<ProjectRoot>;
  readonly fileContexts?: ReadonlyArray<SessionFileContext | undefined>;
}): SessionFileRows {
  const fromMs = Date.parse(input.window.from);
  const toMs = Date.parse(input.window.to);
  const seen = new Set<string>();
  const claudeResponses = new Map<string, TranscriptUsageRecord>();
  const codexLedgerTurns = new Map<number, Set<string>>();
  for (const [fileIndex, file] of input.scan.files.entries()) {
    for (const row of file) {
      if (row.kind !== "usage" || row.dedupeKey === null) continue;
      if (row.provider === "claudeAgent") {
        const first = claudeResponses.get(row.dedupeKey);
        if (first) {
          const a = first.tokens;
          const b = row.tokens;
          const writes = Math.max(
            a.cacheWrite5mTokens + a.cacheWrite1hTokens,
            b.cacheWrite5mTokens + b.cacheWrite1hTokens,
          );
          const oneHour = Math.max(a.cacheWrite1hTokens, b.cacheWrite1hTokens);
          claudeResponses.set(row.dedupeKey, {
            ...first,
            tokens: {
              inputTokens: Math.max(a.inputTokens, b.inputTokens),
              outputTokens: Math.max(a.outputTokens, b.outputTokens),
              cacheReadTokens: Math.max(a.cacheReadTokens, b.cacheReadTokens),
              cacheWrite5mTokens: writes - oneHour,
              cacheWrite1hTokens: oneHour,
            },
            fast: first.fast || row.fast,
            reportedCostUsd:
              first.reportedCostUsd === null || row.reportedCostUsd === null
                ? (first.reportedCostUsd ?? row.reportedCostUsd)
                : Math.max(first.reportedCostUsd, row.reportedCostUsd),
          });
        } else {
          claudeResponses.set(row.dedupeKey, row);
        }
      } else if (row.provider === "codex" && row.codexTurnId) {
        const t = codexLedgerTurns.get(fileIndex) ?? new Set<string>();
        t.add(row.codexTurnId);
        codexLedgerTurns.set(fileIndex, t);
      }
    }
  }
  const projects = new Map<string, StatsUsageAnalyticsProject>();
  const projectByCwd = new Map<string, StatsUsageAnalyticsProject | null>();
  const projectIdFor = (cwd: string): string | null => {
    let proj = projectByCwd.get(cwd);
    if (proj === undefined) {
      let best: ProjectRoot | null = null;
      for (const root of input.projectRoots) {
        const inside =
          cwd === root.path ||
          (root.project !== null && cwd.startsWith(`${root.path}${nodePath.sep}`));
        if (inside && (!best || root.path.length > best.path.length)) best = root;
      }
      if (best) proj = best.project;
      else {
        const name = nodePath.basename(cwd);
        proj = name ? { projectId: `folder:${name}`, title: name } : null;
      }
      projectByCwd.set(cwd, proj);
    }
    if (proj && !projects.has(proj.projectId)) projects.set(proj.projectId, proj);
    return proj?.projectId ?? null;
  };
  const tokens = new Map<
    string,
    {
      hour: string;
      provider: ProviderKind;
      model: string;
      projectId: string | null;
      origin: StatsUsageAnalyticsOrigin | null;
      tokens: number;
      cacheReadTokens: number;
      unpricedTokens: number;
      unsplitTokens: number;
    }
  >();
  const turns = new Map<
    string,
    {
      hour: string;
      provider: ProviderKind;
      model: string;
      projectId: string | null;
      turns: number;
      failedTurns: number;
    }
  >();
  const costs = new Map<
    string,
    {
      hour: string;
      provider: ProviderKind;
      model: string;
      projectId: string | null;
      source: StatsUsageAnalyticsCostRow["source"];
      costUsd: number;
      turns: number;
    }
  >();
  const turnRow = (h: string, p: ProviderKind, m: string, pid: string | null) => {
    const k = [h, p, m, pid ?? ""].join("\u0000");
    let row = turns.get(k);
    if (!row) {
      row = { hour: h, provider: p, model: m, projectId: pid, turns: 0, failedTurns: 0 };
      turns.set(k, row);
    }
    return row;
  };
  for (const [fileIndex, file] of input.scan.files.entries()) {
    const context = input.fileContexts?.[fileIndex];
    const projectOf = (cwd: string) =>
      context ? (context.project?.projectId ?? null) : projectIdFor(cwd);
    let waiting: BenchClaudeTurn[] = [];
    let activeClaudeTurn: BenchClaudeTurn | undefined;
    let lastModel = "unknown";
    const settle = (rawModel: string) => {
      const m = recapModelName("claudeAgent", rawModel);
      for (const t of waiting) {
        t.row = turnRow(t.hour, "claudeAgent", m, projectOf(t.cwd));
        t.row.turns += 1;
      }
      waiting = [];
    };
    const ledgerTurns = codexLedgerTurns.get(fileIndex);
    for (const original of file) {
      if (
        original.kind === "usage" &&
        original.provider === "codex" &&
        original.dedupeKey === null &&
        original.codexTurnId &&
        ledgerTurns?.has(original.codexTurnId)
      )
        continue;
      const record =
        original.kind === "usage" && original.provider === "claudeAgent" && original.dedupeKey
          ? (claudeResponses.get(original.dedupeKey) ?? original)
          : original;
      if (record.dedupeKey !== null) {
        if (seen.has(record.dedupeKey)) continue;
        seen.add(record.dedupeKey);
      }
      if (
        record.kind === "usage" &&
        record.provider === "claudeAgent" &&
        record.model === "<synthetic>"
      )
        continue;
      if (record.kind === "usage" && record.model) lastModel = record.model;
      if (record.kind === "usage" && record.provider === "claudeAgent" && waiting.length > 0)
        settle(record.model || lastModel);
      if (record.kind === "turn" && record.provider === "claudeAgent") {
        activeClaudeTurn =
          record.timestampMs >= fromMs && record.timestampMs < toMs
            ? { hour: baselineUtcHour(record.timestampMs), cwd: record.cwd }
            : undefined;
        if (activeClaudeTurn) waiting.push(activeClaudeTurn);
        continue;
      }
      if (record.timestampMs < fromMs || record.timestampMs >= toMs) continue;
      const hour = baselineUtcHour(record.timestampMs);
      if (record.kind === "turn") {
        turnRow(
          hour,
          record.provider,
          recapModelName(record.provider, record.model),
          projectOf(record.cwd),
        ).turns += 1;
        continue;
      }
      const model = recapModelName(record.provider, record.model);
      const projectId = projectOf(record.cwd);
      if (record.failed) {
        turnRow(hour, record.provider, model, projectId).failedTurns += 1;
        continue;
      }
      const total = transcriptTokenTotal(record.tokens);
      if (total <= 0) continue;
      const cost = priceTranscriptUsage(input.prices.table, record);
      const tk = [hour, record.provider, model, projectId ?? ""].join("\u0000");
      const origin = context?.origin ?? null;
      const trk = `${tk}\u0000${origin ?? ""}`;
      const tr = tokens.get(trk) ?? {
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
      tr.tokens += total;
      tr.cacheReadTokens += record.tokens.cacheReadTokens;
      if (cost === null) tr.unpricedTokens += total;
      tokens.set(trk, tr);
      if (cost !== null && cost > 0) {
        const source: StatsUsageAnalyticsCostRow["source"] =
          record.reportedCostUsd === null ? "estimated" : "reported";
        const ck = `${tk}\u0000${source}`;
        const cr = costs.get(ck) ?? {
          hour,
          provider: record.provider,
          model,
          projectId,
          source,
          costUsd: 0,
          turns: 0,
        };
        cr.costUsd += cost;
        costs.set(ck, cr);
      }
    }
    if (waiting.length > 0) settle(lastModel);
  }
  for (const row of turns.values()) row.turns = Math.max(row.turns, row.failedTurns);
  const listed = new Set<ProviderKind>();
  for (const row of tokens.values()) listed.add(row.provider);
  const kept = <Row extends { readonly provider: ProviderKind }>(rows: Iterable<Row>): Row[] =>
    [...rows].filter((r) => listed.has(r.provider));
  return {
    providers: [...listed].toSorted(),
    listedProviders: [...listed].toSorted(),
    tokens: kept(tokens.values()),
    turns: kept(turns.values()),
    costs: kept(costs.values()),
    projects: [...projects.values()],
  };
}

// ---------------------------------------------------------------------------
// Interleaved timing helpers
// ---------------------------------------------------------------------------

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function measureSyncPair(
  label: string,
  iterations: number,
  beforeFn: () => void,
  afterFn: () => void,
) {
  beforeFn();
  afterFn();
  const beforeTimes: number[] = [];
  const afterTimes: number[] = [];
  for (let round = 0; round < 5; round += 1) {
    const t0 = performance.now();
    for (let i = 0; i < iterations; i += 1) beforeFn();
    beforeTimes.push(performance.now() - t0);

    const t1 = performance.now();
    for (let i = 0; i < iterations; i += 1) afterFn();
    afterTimes.push(performance.now() - t1);
  }
  const bMed = median(beforeTimes);
  const aMed = median(afterTimes);
  const speedup = aMed > 0 ? bMed / aMed : Number.POSITIVE_INFINITY;
  console.log(
    `BENCH ${label.padEnd(48)} before=${bMed.toFixed(2)}ms  after=${aMed.toFixed(2)}ms  speedup=${speedup.toFixed(2)}x`,
  );
}

async function measureAsyncPair(
  label: string,
  rounds: number,
  beforeFn: () => Promise<void>,
  afterFn: () => Promise<void>,
) {
  await beforeFn();
  await afterFn();
  const beforeTimes: number[] = [];
  const afterTimes: number[] = [];
  for (let round = 0; round < rounds; round += 1) {
    const t0 = performance.now();
    await beforeFn();
    beforeTimes.push(performance.now() - t0);

    const t1 = performance.now();
    await afterFn();
    afterTimes.push(performance.now() - t1);
  }
  const bMed = median(beforeTimes);
  const aMed = median(afterTimes);
  const speedup = aMed > 0 ? bMed / aMed : Number.POSITIVE_INFINITY;
  console.log(
    `BENCH ${label.padEnd(48)} before=${bMed.toFixed(2)}ms  after=${aMed.toFixed(2)}ms  speedup=${speedup.toFixed(2)}x`,
  );
}

function canonicalSortKey(obj: object): string {
  return JSON.stringify(obj);
}

function canonicalUsageAnalytics(result: StatsGetUsageAnalyticsResult) {
  const costs = result.costs
    .map((cost) => ({
      hour: cost.hour,
      provider: cost.provider,
      model: cost.model,
      projectId: cost.projectId,
      source: cost.source,
      costUsd: Math.round(cost.costUsd * 1e9) / 1e9,
      turns: cost.turns,
    }))
    .toSorted((a, b) => canonicalSortKey(a).localeCompare(canonicalSortKey(b)));
  return {
    ...result,
    tokens: [...result.tokens].toSorted((a, b) =>
      canonicalSortKey(a).localeCompare(canonicalSortKey(b)),
    ),
    turns: [...result.turns].toSorted((a, b) =>
      canonicalSortKey(a).localeCompare(canonicalSortKey(b)),
    ),
    costs,
  };
}

// ---------------------------------------------------------------------------
// Main Wave 5 benchmark suite
// ---------------------------------------------------------------------------

it.skipIf(!runBench)(
  "Wave 5 before/after benchmarks with 100% output parity",
  async () => {
    const NOW_MS = Date.parse("2026-09-30T23:59:59.000Z");
    const PRICES: PriceTable = {
      status: "fresh",
      fetchedAt: "2026-09-30T00:00:00.000Z",
      table: new Map([
        [
          "gpt-5-codex",
          {
            input: 1.5e-6,
            output: 1.2e-5,
            cacheRead: 1.5e-7,
            cacheWrite: 1.5e-6,
            cacheWrite1h: 1.5e-6,
            tiers: [],
            fastMultiplier: 1,
          },
        ],
        [
          "claude-sonnet-5",
          {
            input: 3e-6,
            output: 1.5e-5,
            cacheRead: 3e-7,
            cacheWrite: 3.75e-6,
            cacheWrite1h: 6e-6,
            tiers: [],
            fastMultiplier: 1,
          },
        ],
      ]),
    };

    const configLayer = Layer.succeed(ServerConfig, {
      homeDir: "/Users/dev/qooqi-bench",
      stateDir: "/tmp/qooqi-bench",
    } as unknown as ServerConfig["Service"]);

    const layer = Layer.mergeAll(
      ThreadSearchQueryLive,
      ProfileStatsQueryLive,
      Layer.effect(
        RecapStatsQuery,
        makeRecapStatsQuery({ isInboxEnabled: () => true, now: () => NOW_MS }),
      ),
      Layer.effect(
        UsageAnalyticsQuery,
        makeUsageAnalyticsQuery({
          now: () => NOW_MS,
          pricing: { load: async () => PRICES },
        }),
      ),
    ).pipe(
      Layer.provideMerge(SqlitePersistenceMemory),
      Layer.provide(configLayer),
      Layer.provide(NodeServices.layer),
    );

    await Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const search = yield* ThreadSearchQuery;
      const profile = yield* ProfileStatsQuery;
      const recap = yield* RecapStatsQuery;
      const usage = yield* UsageAnalyticsQuery;

      // Seed realistic large workspace database: 12 projects, 300 threads, ~4,200 turns, ~8,400 messages
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let p = 0; p < 12; p += 1) {
            const deletedAt = p >= 10 ? "2026-09-01T00:00:00.000Z" : null;
            const kind = p === 9 ? "chat" : "project";
            yield* sql`
              INSERT INTO projection_projects (
                project_id, title, workspace_root, scripts_json, kind, created_at, updated_at, deleted_at
              ) VALUES (
                ${`proj-${p}`}, ${`Project ${p}`}, ${`/work/proj-${p}`}, '{}', ${kind},
                '2026-01-01T00:00:00.000Z', '2026-09-30T00:00:00.000Z', ${deletedAt}
              )
            `;
          }

          const numThreads = 300;
          const baseMs = Date.parse("2026-01-10T08:00:00.000Z");
          const providers = ["codex", "claudeAgent", "cursor"] as const;
          const models = ["gpt-5-codex", "claude-sonnet-5-20260801", "cursor-auto"] as const;
          const filler =
            "Implementing modular server query pipeline with streaming updates and state snapshots. ".repeat(
              24,
            );

          for (let t = 0; t < numThreads; t += 1) {
            const projIdx = t % 12;
            const threadId = `thread-${String(t).padStart(4, "0")}`;
            const isArchived = t % 3 === 1 ? "2026-09-15T00:00:00.000Z" : null;
            const isDeleted = t % 7 === 0 ? "2026-09-20T00:00:00.000Z" : null;
            const parentId =
              t % 11 === 0 && t > 0 ? `thread-${String(t - 1).padStart(4, "0")}` : null;
            const provIdx = t % 3;
            const prov = providers[provIdx]!;
            const model = models[provIdx]!;
            const threadStartMs = baseMs + Math.floor((t / numThreads) * 260 * 86_400_000);
            const threadUpdatedMs = Math.min(NOW_MS - 60_000, threadStartMs + 36 * 3_600_000);
            const msJson = JSON.stringify({
              provider: prov,
              model,
              options: [{ id: "reasoningEffort", value: t % 2 === 0 ? "high" : "medium" }],
            });

            yield* sql`
              INSERT INTO projection_threads (
                thread_id, project_id, title, model_selection_json, runtime_mode,
                interaction_mode, env_mode, created_at, updated_at, deleted_at, archived_at, parent_thread_id
              ) VALUES (
                ${threadId}, ${`proj-${projIdx}`}, ${`Thread ${t}`}, ${msJson},
                'full-access', 'default', 'local',
                ${new Date(threadStartMs).toISOString()}, ${new Date(threadUpdatedMs).toISOString()},
                ${isDeleted}, ${isArchived}, ${parentId}
              )
            `;
            yield* sql`
              INSERT INTO projection_thread_sessions (
                thread_id, status, provider_name, provider_instance_id, runtime_mode, updated_at
              ) VALUES (
                ${threadId}, 'idle', ${prov}, ${prov}, 'full-access', ${new Date(threadUpdatedMs).toISOString()}
              )
            `;

            let cumTokens = 0;
            let cumCache = 0;
            let cumOut = 0;
            const turnsInThread = t >= numThreads - 30 ? 30 : 12;
            for (let k = 0; k < turnsInThread; k += 1) {
              const msgId = `m-${t}-${k}-u`;
              const asstId = `m-${t}-${k}-a`;
              const turnId = `turn-${t}-${k}`;
              const tsMs =
                t >= numThreads - 30
                  ? Date.parse("2026-09-29T00:00:00.000Z") + (k * 45 + (t % 30) * 2) * 60_000
                  : threadStartMs + k * 3_600_000;
              const tsIso = new Date(tsMs).toISOString();
              const doneIso = new Date(tsMs + 45_000).toISOString();
              const hasCommon = t % 2 === 0 && k % 3 === 0;
              const hasRare = t === 250 && k === 10;
              const skillTag = k % 4 === 0 ? " $refactor-pipeline /review-code" : "";
              const userText = `Please investigate telemetry latency ${hasCommon ? "webhook retry queue" : ""} ${hasRare ? "zephyr-quasar-4242" : ""}${skillTag} ${filler.slice(0, 200)}`;
              const asstText = `Analysis complete for turn ${k}: ${hasCommon ? "webhook retry policy verified" : ""} ${filler}`;
              const skillsJson =
                k % 4 === 0 ? JSON.stringify([{ name: "refactor-pipeline" }]) : null;

              yield* sql`
                INSERT INTO projection_thread_messages (
                  message_id, thread_id, turn_id, role, text, is_streaming, source, dispatch_origin,
                  skills_json, created_at, updated_at
                ) VALUES
                  (${msgId}, ${threadId}, ${turnId}, 'user', ${userText}, 0, 'native', 'user', ${skillsJson}, ${tsIso}, ${tsIso}),
                  (${asstId}, ${threadId}, ${turnId}, 'assistant', ${asstText}, 0, 'native', 'user', NULL, ${doneIso}, ${doneIso})
              `;
              yield* sql`
                INSERT INTO orchestration_events (
                  event_id, aggregate_kind, stream_id, stream_version, event_type,
                  occurred_at, actor_kind, payload_json, metadata_json
                ) VALUES (
                  ${`ev-${t}-${k}`}, 'thread', ${threadId}, ${k + 1}, 'thread.turn-start-requested',
                  ${tsIso}, 'client',
                  ${JSON.stringify({
                    threadId,
                    messageId: msgId,
                    modelSelection: {
                      provider: prov,
                      model,
                      options: [{ id: "reasoningEffort", value: k % 2 === 0 ? "high" : "medium" }],
                    },
                  })},
                  '{}'
                )
              `;
              yield* sql`
                INSERT INTO projection_turns (
                  thread_id, turn_id, pending_message_id, state, requested_at, started_at, completed_at,
                  checkpoint_files_json
                ) VALUES (
                  ${threadId}, ${turnId}, ${msgId}, ${k % 10 === 9 ? "error" : "completed"},
                  ${tsIso}, ${tsIso}, ${doneIso}, '[]'
                )
              `;

              if (prov === "claudeAgent") {
                yield* sql`
                  INSERT INTO projection_thread_activities (
                    activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at
                  ) VALUES (
                    ${`act-${t}-${k}-done`}, ${threadId}, ${turnId}, 'info', 'turn.completed', 'done',
                    ${JSON.stringify({
                      provider: "claudeAgent",
                      tokenAccountingVersion: 1,
                      totalCostUsd: 0.042,
                      modelUsage: {
                        [model]: {
                          inputTokens: 1200,
                          cacheReadInputTokens: 4000,
                          cacheCreationInputTokens: 300,
                          outputTokens: 500,
                        },
                      },
                    })},
                    ${k * 2 + 2}, ${doneIso}
                  )
                `;
              } else {
                cumTokens += 4000;
                cumCache += 1500;
                cumOut += 400;
                yield* sql`
                  INSERT INTO projection_thread_activities (
                    activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at
                  ) VALUES (
                    ${`act-${t}-${k}-ctx`}, ${threadId}, ${turnId}, 'info', 'context-window.updated', 'ctx',
                    ${JSON.stringify({
                      provider: prov,
                      totalProcessedTokens: cumTokens,
                      usedTokens: 4000,
                      cumulativeUsage: { cachedInputTokens: cumCache, outputTokens: cumOut },
                    })},
                    ${k * 2 + 1}, ${doneIso}
                  )
                `;
                if (prov === "cursor") {
                  yield* sql`
                    INSERT INTO projection_thread_activities (
                      activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at
                    ) VALUES (
                      ${`act-${t}-${k}-done`}, ${threadId}, ${turnId}, 'info', 'turn.completed', 'done',
                      ${JSON.stringify({ provider: "cursor", totalCostUsd: 0.015 })},
                      ${k * 2 + 2}, ${doneIso}
                    )
                  `;
                }
              }
            }
          }
        }),
      );

      // 1. threadSearch SQLite benchmarks
      const commonQuery = { query: "webhook retry queue", limit: 20 };
      const rareQuery = { query: "zephyr-quasar-4242 latency", limit: 20 };
      const missQuery = { query: "nonexistent token xyzzy", limit: 20 };
      expect(yield* search.searchThreads(commonQuery)).toEqual(
        yield* baselineSearchThreads(sql, commonQuery),
      );
      expect(yield* search.searchThreads(rareQuery)).toEqual(
        yield* baselineSearchThreads(sql, rareQuery),
      );
      expect(yield* search.searchThreads(missQuery)).toEqual(
        yield* baselineSearchThreads(sql, missQuery),
      );

      yield* Effect.promise(() =>
        measureAsyncPair(
          "threadSearch: common 3 tokens (limit 20)",
          7,
          () => Effect.runPromise(baselineSearchThreads(sql, commonQuery)).then(() => undefined),
          () => Effect.runPromise(search.searchThreads(commonQuery)).then(() => undefined),
        ),
      );
      yield* Effect.promise(() =>
        measureAsyncPair(
          "threadSearch: rare 2 tokens (live threads)",
          7,
          () => Effect.runPromise(baselineSearchThreads(sql, rareQuery)).then(() => undefined),
          () => Effect.runPromise(search.searchThreads(rareQuery)).then(() => undefined),
        ),
      );
      yield* Effect.promise(() =>
        measureAsyncPair(
          "threadSearch: miss 3 tokens (live threads)",
          7,
          () => Effect.runPromise(baselineSearchThreads(sql, missQuery)).then(() => undefined),
          () => Effect.runPromise(search.searchThreads(missQuery)).then(() => undefined),
        ),
      );

      // 2. profileStats: getProfileStats & getProfileTokenStats SQLite benchmarks
      const profileInput: StatsGetProfileStatsInput = { utcOffsetMinutes: 120 };
      const beforePs = yield* baselineGetProfileStats(sql, profileInput);
      const afterPs = yield* profile.getProfileStats(profileInput);
      expect(afterPs.activity.totalPromptsSent).toBe(beforePs.totalPromptsSent);
      expect(afterPs.insights.skillsExplored).toBe(beforePs.skillsCount);

      yield* Effect.promise(() =>
        measureAsyncPair(
          "profileStats: getProfileStats (full DB)",
          5,
          () => Effect.runPromise(baselineGetProfileStats(sql, profileInput)).then(() => undefined),
          () => Effect.runPromise(profile.getProfileStats(profileInput)).then(() => undefined),
        ),
      );

      const tokenStatsInput: StatsGetProfileTokenStatsInput = { utcOffsetMinutes: 120 };
      const beforePts = yield* baselineGetProfileTokenStats(sql, tokenStatsInput);
      const afterPts = yield* profile.getProfileTokenStats(tokenStatsInput);
      expect(afterPts).toEqual(beforePts);

      yield* Effect.promise(() =>
        measureAsyncPair(
          "profileStats: getProfileTokenStats (full DB)",
          5,
          () =>
            Effect.runPromise(baselineGetProfileTokenStats(sql, tokenStatsInput)).then(
              () => undefined,
            ),
          () =>
            Effect.runPromise(profile.getProfileTokenStats(tokenStatsInput)).then(() => undefined),
        ),
      );

      // 3. recapStats: getRecap SQLite benchmark (48h, 48 hourly slots)
      const recapFrom = Date.parse("2026-09-29T00:00:00.000Z");
      const boundaries = Array.from({ length: 47 }, (_, i) =>
        new Date(recapFrom + (i + 1) * 3_600_000).toISOString(),
      );
      const recapInput: StatsGetRecapInput = {
        from: "2026-09-29T00:00:00.000Z",
        to: "2026-10-01T00:00:00.000Z",
        slotBoundaries: boundaries,
      };
      const beforeRecap = yield* baselineGetRecap(sql, recapInput, NOW_MS);
      const afterRecap = yield* recap.getRecap(recapInput);
      expect(afterRecap).toEqual(beforeRecap);

      yield* Effect.promise(() =>
        measureAsyncPair(
          "recapStats: getRecap (48h, 48 slots)",
          7,
          () => Effect.runPromise(baselineGetRecap(sql, recapInput, NOW_MS)).then(() => undefined),
          () => Effect.runPromise(recap.getRecap(recapInput)).then(() => undefined),
        ),
      );

      // 4. usageAnalyticsStats: getUsageAnalytics SQLite benchmarks (7d & 90d)
      const ua7Input: StatsGetUsageAnalyticsInput = {
        from: "2026-09-24T00:00:00.000Z",
        to: "2026-10-01T00:00:00.000Z",
        scope: "qooqi",
      };
      const ua90Input: StatsGetUsageAnalyticsInput = {
        from: "2026-07-02T00:00:00.000Z",
        to: "2026-10-01T00:00:00.000Z",
        scope: "qooqi",
      };
      expect(canonicalUsageAnalytics(yield* usage.getUsageAnalytics(ua7Input))).toEqual(
        canonicalUsageAnalytics(yield* baselineGetUsageAnalytics(sql, ua7Input, PRICES, NOW_MS)),
      );
      expect(canonicalUsageAnalytics(yield* usage.getUsageAnalytics(ua90Input))).toEqual(
        canonicalUsageAnalytics(yield* baselineGetUsageAnalytics(sql, ua90Input, PRICES, NOW_MS)),
      );

      yield* Effect.promise(() =>
        measureAsyncPair(
          "usageAnalytics: getUsageAnalytics (7d SQLite)",
          5,
          () =>
            Effect.runPromise(baselineGetUsageAnalytics(sql, ua7Input, PRICES, NOW_MS)).then(
              () => undefined,
            ),
          () => Effect.runPromise(usage.getUsageAnalytics(ua7Input)).then(() => undefined),
        ),
      );
      yield* Effect.promise(() =>
        measureAsyncPair(
          "usageAnalytics: getUsageAnalytics (90d SQLite)",
          5,
          () =>
            Effect.runPromise(baselineGetUsageAnalytics(sql, ua90Input, PRICES, NOW_MS)).then(
              () => undefined,
            ),
          () => Effect.runPromise(usage.getUsageAnalytics(ua90Input)).then(() => undefined),
        ),
      );

      // 5. Pure-TS algorithmic hot paths
      const skillRows = Array.from({ length: 4_000 }, (_, i) => ({
        messageId: `m-${i}`,
        text:
          i % 3 === 0
            ? `Run $deploy-worker and /review-diff on module ${i} with $HOME and $100 prices`
            : `Regular prompt number ${i} discussing query performance without trailing tags`,
        skillsJson: i % 3 === 0 ? JSON.stringify([{ name: "deploy-worker" }]) : null,
        mentionsJson: i % 5 === 0 ? JSON.stringify([{ name: "verifier" }]) : null,
      }));
      expect(aggregateProfileSkillUsageRows(skillRows)).toEqual(
        baselineAggregateProfileSkillUsageRows(skillRows),
      );
      measureSyncPair(
        "profileStats: aggregateProfileSkillUsageRows (4k)",
        5,
        () => baselineAggregateProfileSkillUsageRows(skillRows),
        () => aggregateProfileSkillUsageRows(skillRows),
      );

      const recapRanges = resolveRecapRanges(recapInput);
      if ("error" in recapRanges) throw new Error(recapRanges.error);
      const syntheticPrompts = Array.from({ length: 3_000 }, (_, i) => ({
        threadId: `th-${i % 120}`,
        createdAt: new Date(recapFrom + ((i * 57_600) % (48 * 3_600_000))).toISOString(),
        projectId: `proj-${i % 6}`,
        projectTitle: `Project ${i % 6}`,
      }));
      const syntheticTurns = Array.from({ length: 6_000 }, (_, i) => {
        const s = recapFrom + ((i * 28_800) % (48 * 3_600_000));
        return {
          requestedAt: new Date(s).toISOString(),
          startedAt: new Date(s + 500).toISOString(),
          completedAt: new Date(s + 45_000).toISOString(),
          state: i % 15 === 0 ? "error" : "completed",
          provider: i % 2 === 0 ? "codex" : "claudeAgent",
          model: i % 2 === 0 ? "gpt-5-codex" : "claude-sonnet-5-20260801",
        };
      });
      const syntheticTokenBuckets = Array.from({ length: 1_500 }, (_, i) => ({
        bucket: i % 49,
        origin: "user",
        provider: i % 2 === 0 ? "codex" : "claudeAgent",
        model: i % 2 === 0 ? "gpt-5-codex" : "claude-sonnet-5-20260801",
        projectId: `proj-${i % 6}`,
        title: `Project ${i % 6}`,
        tokens: 2_500,
        cacheTokens: 1_000,
      }));
      expect(
        buildRecap({
          ranges: recapRanges,
          promptRows: syntheticPrompts,
          tokenRows: syntheticTokenBuckets,
          turnRows: syntheticTurns,
          nowMs: NOW_MS,
        }),
      ).toEqual(
        baselineBuildRecap({
          ranges: recapRanges,
          promptRows: syntheticPrompts,
          tokenRows: syntheticTokenBuckets,
          turnRows: syntheticTurns,
          nowMs: NOW_MS,
        }),
      );
      measureSyncPair(
        "recapStats: buildRecap (48 slots, 3k+6k rows)",
        5,
        () =>
          baselineBuildRecap({
            ranges: recapRanges,
            promptRows: syntheticPrompts,
            tokenRows: syntheticTokenBuckets,
            turnRows: syntheticTurns,
            nowMs: NOW_MS,
          }),
        () =>
          buildRecap({
            ranges: recapRanges,
            promptRows: syntheticPrompts,
            tokenRows: syntheticTokenBuckets,
            turnRows: syntheticTurns,
            nowMs: NOW_MS,
          }),
      );

      const uaWindow = { from: "2026-09-01T00:00:00.000Z", to: "2026-10-01T00:00:00.000Z" };
      const synthUaTokens: BenchTokenHourRow[] = Array.from({ length: 8_000 }, (_, i) => ({
        costUsd: null,
        hour: `2026-09-${String((i % 28) + 1).padStart(2, "0")}T${String((i >> 2) % 24).padStart(2, "0")}:${String((i % 4) * 15).padStart(2, "0")}`,
        origin: "user",
        provider: i % 2 === 0 ? "codex" : "claudeAgent",
        model: i % 2 === 0 ? "gpt-5-codex" : "claude-sonnet-5-20260801",
        projectId: `proj-${i % 8}`,
        title: `Project ${i % 8}`,
        tokens: 5_000,
        cacheTokens: 2_000,
        splitTokens: 5_000,
        reported: i % 2 === 0 ? 0 : 1,
        promptTokens: 4_500,
        splitCacheTokens: 2_000,
        outputTokens: 500,
        cacheWriteTokens: 0,
      }));
      const synthUaTurns: BenchTurnHourRow[] = Array.from({ length: 4_000 }, (_, i) => ({
        hour: `2026-09-${String((i % 28) + 1).padStart(2, "0")}T${String((i >> 2) % 24).padStart(2, "0")}:${String((i % 4) * 15).padStart(2, "0")}`,
        provider: i % 2 === 0 ? "codex" : "claudeAgent",
        model: i % 2 === 0 ? "gpt-5-codex" : "claude-sonnet-5-20260801",
        projectId: `proj-${i % 8}`,
        title: `Project ${i % 8}`,
        turns: 3,
        failedTurns: i % 10 === 0 ? 1 : 0,
        completedTurns: 2,
      }));
      const synthUaCosts: BenchCostHourRow[] = Array.from({ length: 2_000 }, (_, i) => ({
        modelUsage:
          i % 2 === 0
            ? JSON.stringify({ "claude-sonnet-5-20260801": { costUSD: 0.042 } })
            : JSON.stringify({
                "claude-sonnet-5-20260801": { costUSD: 0.03 },
                "claude-opus-4-1": { costUSD: 0.02 },
              }),
        hour: `2026-09-${String((i % 28) + 1).padStart(2, "0")}T${String((i >> 2) % 24).padStart(2, "0")}:${String((i % 4) * 15).padStart(2, "0")}`,
        provider: "claudeAgent",
        model: "claude-sonnet-5-20260801",
        projectId: `proj-${i % 8}`,
        title: `Project ${i % 8}`,
        costUsd: i % 2 === 0 ? 0.042 : 0.05,
        turns: 1,
      }));
      expect(
        canonicalUsageAnalytics(
          buildUsageAnalytics({
            window: uaWindow,
            tokenRows: synthUaTokens,
            turnRows: synthUaTurns,
            costRows: synthUaCosts,
            prices: PRICES,
            nowMs: NOW_MS,
          }),
        ),
      ).toEqual(
        canonicalUsageAnalytics(
          baselineBuildUsageAnalytics({
            window: uaWindow,
            tokenRows: synthUaTokens,
            turnRows: synthUaTurns,
            costRows: synthUaCosts,
            prices: PRICES,
            nowMs: NOW_MS,
          }),
        ),
      );
      measureSyncPair(
        "usageAnalytics: buildUsageAnalytics (14k rows)",
        5,
        () =>
          baselineBuildUsageAnalytics({
            window: uaWindow,
            tokenRows: synthUaTokens,
            turnRows: synthUaTurns,
            costRows: synthUaCosts,
            prices: PRICES,
            nowMs: NOW_MS,
          }),
        () =>
          buildUsageAnalytics({
            window: uaWindow,
            tokenRows: synthUaTokens,
            turnRows: synthUaTurns,
            costRows: synthUaCosts,
            prices: PRICES,
            nowMs: NOW_MS,
          }),
      );

      const transcriptBaseMs = Date.parse("2026-09-15T10:00:00.000Z");
      const synthFiles: Array<Array<TranscriptRecord>> = Array.from({ length: 40 }, (_, f) =>
        Array.from({ length: 300 }, (_, r) => {
          const ts = transcriptBaseMs + f * 3_600_000 + r * 2_000;
          if (r % 6 === 0) {
            return {
              kind: "turn",
              provider: f % 2 === 0 ? "claudeAgent" : "codex",
              timestampMs: ts,
              model: f % 2 === 0 ? "" : "gpt-5-codex",
              cwd: `/work/proj-${f % 6}/packages/core`,
              dedupeKey: `t:${f}:${r}`,
            } satisfies TranscriptRecord;
          }
          return {
            kind: "usage",
            provider: f % 2 === 0 ? "claudeAgent" : "codex",
            timestampMs: ts,
            model: f % 2 === 0 ? "claude-sonnet-5-20260801" : "gpt-5-codex",
            cwd: `/work/proj-${f % 6}/packages/core`,
            tokens: {
              inputTokens: 1_200,
              cacheReadTokens: 3_000,
              cacheWrite5mTokens: 200,
              cacheWrite1hTokens: 0,
              outputTokens: 350,
            },
            reportedCostUsd: null,
            fast: false,
            failed: false,
            dedupeKey: f % 2 === 0 ? `u:${f}:${Math.floor(r / 3)}` : `u:${f}:${r}`,
          } satisfies TranscriptRecord;
        }),
      );
      const synthRoots: ProjectRoot[] = Array.from({ length: 6 }, (_, i) => ({
        path: `/work/proj-${i}`,
        project: { projectId: `proj-${i}`, title: `Project ${i}` },
      }));
      expect(
        buildTranscriptRows({
          scan: { files: synthFiles },
          window: uaWindow,
          prices: PRICES,
          projectRoots: synthRoots,
        }),
      ).toEqual(
        baselineBuildTranscriptRows({
          scan: { files: synthFiles },
          window: uaWindow,
          prices: PRICES,
          projectRoots: synthRoots,
        }),
      );
      measureSyncPair(
        "usageAnalytics: buildTranscriptRows (12k records)",
        5,
        () =>
          baselineBuildTranscriptRows({
            scan: { files: synthFiles },
            window: uaWindow,
            prices: PRICES,
            projectRoots: synthRoots,
          }),
        () =>
          buildTranscriptRows({
            scan: { files: synthFiles },
            window: uaWindow,
            prices: PRICES,
            projectRoots: synthRoots,
          }),
      );

      const longBody = `${"Leading narrative context about distributed telemetry pipelines. ".repeat(25)}Critical refund webhook retry threshold exceeded.${" Trailing operational notes and diagnostics output. ".repeat(25)}`;
      const excerptTokens = ["nonmatching-first", "webhook", "retry", "threshold"];
      expect(buildThreadSearchExcerpt(longBody, "missing phrase", excerptTokens)).toBe(
        baselineBuildThreadSearchExcerpt(longBody, "missing phrase", excerptTokens),
      );
      measureSyncPair(
        "threadSearch: buildThreadSearchExcerpt (2k calls)",
        2_000,
        () => baselineBuildThreadSearchExcerpt(longBody, "missing phrase", excerptTokens),
        () => buildThreadSearchExcerpt(longBody, "missing phrase", excerptTokens),
      );
    }).pipe(Effect.provide(layer), Effect.scoped, Effect.runPromise);
  },
  120_000,
);
