// Shared read-time Claude accounting for Profile Stats and deletion snapshots.
// Old compact modelUsage may be process-cumulative: only versioned results or
// retained per-turn main-loop usage are safe. Never infer a version from dates.
// A versioned result that opened a resumed process is cumulative too; its turn
// counts its main loop instead.
// Rows keep every dispatch origin; callers pick which origins count.
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import type * as Statement from "effect/unstable/sql/Statement";

// Restricts token CTEs to one thread (delete-time archive) or to the threads a
// subquery returns (time-range recaps), so they skip unrelated history.
export type TokenStatsThreadScope =
  | { readonly threadId: string }
  | { readonly threadIdsQuery: Statement.Fragment };

export function tokenStatsThreadFilter(
  sql: SqlClient.SqlClient,
  column: Statement.Fragment,
  scope: TokenStatsThreadScope | undefined,
): Statement.Fragment {
  if (!scope) {
    return sql.literal("");
  }
  return "threadId" in scope
    ? sql`AND ${column} = ${scope.threadId}`
    : sql`AND ${column} IN (${scope.threadIdsQuery})`;
}

// The scope plus its threads' parents: a subagent's usage is judged against its
// parent's results even when the parent is outside the scope. One IN list, not
// two joined by OR, so SQLite can seek (kind, thread_id) instead of reading
// every activity of the kind.
function tokenStatsLineageFilter(
  sql: SqlClient.SqlClient,
  column: Statement.Fragment,
  scope: TokenStatsThreadScope | undefined,
): Statement.Fragment {
  if (!scope) {
    return sql.literal("");
  }
  const threads = "threadId" in scope ? sql`SELECT ${scope.threadId}` : scope.threadIdsQuery;
  return sql`AND ${column} IN (
    ${threads}
    UNION
    SELECT parent_thread_id FROM projection_threads
    WHERE thread_id IN (${threads}) AND parent_thread_id IS NOT NULL
  )`;
}

// A non-negative JSON number at `path`, else 0. Paths are constants, never input.
function jsonCount(sql: SqlClient.SqlClient, column: string, path: string): Statement.Fragment {
  return sql.literal(
    `CASE WHEN json_type(${column}, '${path}') IN ('integer', 'real')
      AND json_extract(${column}, '${path}') >= 0
      THEN json_extract(${column}, '${path}') ELSE 0 END`,
  );
}

// Tokens in one modelUsage entry (`entry` holds an object).
function modelUsageTokens(sql: SqlClient.SqlClient, entry: string): Statement.Fragment {
  const count = (field: string) =>
    `CASE WHEN json_type(${entry}, '$.${field}') IN ('integer', 'real')
      AND json_extract(${entry}, '$.${field}') >= 0
      THEN json_extract(${entry}, '$.${field}') ELSE 0 END`;
  return sql.literal(`CASE
    -- Private builds of this PR briefly stored a compact form whose
    -- inputTokens already included cache reads/writes. Its explicit
    -- total is authoritative so those cache subsets are not added twice.
    WHEN json_type(${entry}, '$.totalTokens') IN ('integer', 'real')
      AND json_extract(${entry}, '$.totalTokens') > 0
    THEN json_extract(${entry}, '$.totalTokens')
    -- The SDK modelUsage shape has no totalTokens. Its inputTokens is
    -- uncached input, so all four disjoint counters form the total.
    ELSE ${count("inputTokens")} + ${count("cacheReadInputTokens")}
      + ${count("cacheCreationInputTokens")} + ${count("outputTokens")}
  END`);
}

export function claudeTokenActivityCtes(sql: SqlClient.SqlClient, scope?: TokenStatsThreadScope) {
  return sql`
    -- Materialize once per query: four downstream CTEs inspect turn.completed
    -- rows, and extracting top-level fields here avoids repeating json_valid
    -- and json_extract across every pass. Kept flat (no nested FROM subqueries)
    -- so SQLite CTE/subquery nesting depth stays well below runtime limits.
    claude_completed_source AS MATERIALIZED (
      SELECT
        a.thread_id,
        a.turn_id,
        a.activity_id,
        a.sequence,
        a.created_at,
        CASE WHEN json_valid(a.payload_json) THEN a.payload_json ELSE '{}' END AS payload_json,
        CASE WHEN json_valid(a.payload_json)
          THEN json_extract(a.payload_json, '$.provider')
        END AS payload_provider,
        CASE WHEN json_valid(a.payload_json)
          THEN json_extract(a.payload_json, '$.tokenAccountingVersion')
        END AS token_accounting_version,
        CASE
          WHEN (instr(a.payload_json, 'claudeResultObserved') > 0 OR instr(a.payload_json, '\\u') > 0)
            AND json_valid(a.payload_json)
          THEN json_extract(a.payload_json, '$.claudeResultObserved')
        END AS claude_result_observed,
        CASE
          WHEN (instr(a.payload_json, 'modelUsage') > 0 OR instr(a.payload_json, '\\u') > 0)
            AND json_valid(a.payload_json)
            AND json_type(a.payload_json, '$.modelUsage') = 'object'
          THEN json_extract(a.payload_json, '$.modelUsage')
        END AS model_usage_json
      FROM projection_thread_activities a
      WHERE a.kind = 'turn.completed' AND a.turn_id IS NOT NULL
        ${tokenStatsLineageFilter(sql, sql.literal("a.thread_id"), scope)}
    ),
    -- Query identity is stable across repeated hooks and independent of reused
    -- ownership generations. Legacy rows fall back to known native ownership;
    -- observation timestamps never imply a new process.
    -- Materialized once so generation_starts and turn_requests never scan
    -- context-window.updated twice. The substring prefilter skips non-Claude
    -- context-window rows before invoking json_valid/json_type.
    claude_request_source AS MATERIALIZED (
      SELECT
        a.thread_id,
        a.turn_id,
        a.created_at,
        a.sequence,
        a.activity_id,
        json_extract(a.payload_json, '$.claudeCache.nativeSessionId') AS native_session_id,
        COALESCE(
          json_extract(a.payload_json, '$.claudeCache.lastRequest.messageId'),
          a.activity_id
        ) AS message_id,
        ${jsonCount(sql, "a.payload_json", "$.claudeCache.lastRequest.cacheReadInputTokens")} AS cache_read_tokens,
        COALESCE(
          'process:' || CASE WHEN json_type(a.payload_json, '$.claudeCache.processId') = 'text'
            THEN NULLIF(json_extract(a.payload_json, '$.claudeCache.processId'), '')
          END,
          'legacy:' || json_extract(a.payload_json, '$.claudeCache.lifecycleGeneration')
        ) || ':' || COALESCE(json_extract(a.payload_json, '$.claudeCache.nativeSessionId'), '') AS generation
      FROM projection_thread_activities a
      WHERE a.kind = 'context-window.updated'
        ${tokenStatsLineageFilter(sql, sql.literal("a.thread_id"), scope)}
        AND (instr(a.payload_json, 'claudeCache') > 0 OR instr(a.payload_json, '\\u') > 0)
        AND json_valid(a.payload_json)
        AND json_type(a.payload_json, '$.claudeCache') = 'object'
    ),
    -- Later rows repeat a response's request (output updates, the settled
    -- result), so each response counts once, in the turn that first showed it.
    claude_turn_requests AS (
      SELECT
        thread_id,
        turn_id,
        MIN(generation) AS generation,
        MIN(native_session_id) AS native_session_id,
        SUM(cache_read_tokens) AS cache_read_tokens
      FROM (
        SELECT r.*,
          ROW_NUMBER() OVER (
            PARTITION BY r.thread_id, r.message_id ORDER BY r.created_at ASC
          ) AS response_rank
        FROM claude_request_source r
      )
      WHERE response_rank = 1 AND turn_id IS NOT NULL
      GROUP BY thread_id, turn_id
    ),
    claude_generation_starts AS (
      SELECT
        thread_id,
        native_session_id,
        generation,
        MIN(created_at) AS started_at,
        MIN(MIN(created_at)) OVER (PARTITION BY thread_id, native_session_id) AS first_started_at
      FROM claude_request_source
      WHERE generation IS NOT NULL AND native_session_id IS NOT NULL
      GROUP BY thread_id, native_session_id, generation
    ),
    -- Claude Code restores a resumed session's saved usage totals into the
    -- first result of each new process, so that result's modelUsage spans
    -- earlier turns. Results written before Qooqi withheld it still carry it:
    -- find the first turn of every process that resumed an earlier one.
    -- Single-process sessions skip early via started_at > first_started_at.
    claude_resumed_first_turns AS (
      SELECT g.thread_id, g.turn_id
      FROM (
        SELECT
          c.thread_id,
          c.turn_id,
          ROW_NUMBER() OVER (
            PARTITION BY c.thread_id, t.native_session_id, t.generation
            ORDER BY MIN(c.created_at) ASC, c.turn_id ASC
          ) AS generation_rank
        FROM claude_generation_starts gs
        JOIN claude_turn_requests t
          ON t.thread_id = gs.thread_id
         AND t.native_session_id = gs.native_session_id
         AND t.generation = gs.generation
        JOIN claude_completed_source c
          ON c.thread_id = t.thread_id
         AND c.turn_id = t.turn_id
        WHERE gs.started_at > gs.first_started_at
        GROUP BY c.thread_id, c.turn_id, t.generation, t.native_session_id
      ) g
      WHERE g.generation_rank = 1
    ),
    -- Identify subagent completions first so parent settlement/process windowing
    -- runs ONLY for parent threads that actually spawned subagents.
    claude_child_completed AS (
      SELECT child.activity_id, child.created_at, th.parent_thread_id
      FROM claude_completed_source child
      JOIN projection_threads th ON th.thread_id = child.thread_id
      WHERE th.creation_source = 'provider_native' AND th.parent_thread_id IS NOT NULL
    ),
    -- A versioned result's modelUsage covers every request its process made
    -- since the previous result, subagents included. A withheld result (one
    -- that opened a resumed process) or an unusable breakdown still closes
    -- that span, but the parent does not count it.
    claude_settled_results AS (
      SELECT c.thread_id, c.activity_id, c.sequence, c.created_at, t.generation,
        ROW_NUMBER() OVER (
          PARTITION BY c.thread_id ORDER BY c.created_at, c.sequence, c.activity_id
        ) AS settlement_index,
        CASE WHEN resumed.turn_id IS NULL
          AND c.token_accounting_version = 1
          AND c.model_usage_json IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM json_each(c.model_usage_json) m
            WHERE m.type = 'object' AND ${modelUsageTokens(sql, "m.value")} > 0
          )
          THEN 1 ELSE 0
        END AS trusted
      FROM claude_completed_source c
      LEFT JOIN claude_turn_requests t ON t.thread_id = c.thread_id AND t.turn_id = c.turn_id
      LEFT JOIN claude_resumed_first_turns resumed
        ON resumed.thread_id = c.thread_id AND resumed.turn_id = c.turn_id
      -- Every actual result closes its span, even without trusted usage. Older
      -- completions without a marker are ambiguous; do not attribute their
      -- children to a later result. Explicitly resultless UI turns do not close it.
      WHERE c.claude_result_observed IS NOT 0
        AND EXISTS (
          SELECT 1 FROM claude_child_completed cc WHERE cc.parent_thread_id = c.thread_id
        )
    ),
    -- Assign the latest process preceding each child on an ordered timeline.
    -- Packing (process_index, generation) avoids re-joining claude_ordered_processes
    -- downstream, keeping SQLite CTE expansion counts low.
    claude_ordered_processes AS (
      SELECT gs.thread_id, gs.generation, gs.started_at,
        ROW_NUMBER() OVER (
          PARTITION BY gs.thread_id ORDER BY gs.started_at, gs.generation, gs.native_session_id
        ) AS process_index
      FROM claude_generation_starts gs
      WHERE EXISTS (
        SELECT 1 FROM claude_child_completed cc WHERE cc.parent_thread_id = gs.thread_id
      )
    ),
    claude_process_timeline AS (
      SELECT thread_id, started_at AS created_at, NULL AS activity_id,
        0 AS is_child, printf('%010d:%s', process_index, generation) AS process_info
      FROM claude_ordered_processes
      UNION ALL
      SELECT parent_thread_id, created_at, activity_id, 1, NULL
      FROM claude_child_completed
    ),
    claude_process_assignments AS (
      SELECT *, MAX(process_info) OVER (
        PARTITION BY thread_id ORDER BY created_at, is_child, activity_id
        ROWS UNBOUNDED PRECEDING
      ) AS parent_process_info
      FROM claude_process_timeline
    ),
    -- Merge children and results into one ordered timeline instead of joining
    -- every child to every future result. At equal timestamps a child precedes
    -- results; sequence and id retain the previous result tie-breaking order.
    -- Packing (settlement_index, trusted, generation) avoids re-joining
    -- claude_settled_results in claude_children_in_parent.
    claude_settlement_timeline AS (
      SELECT thread_id, activity_id, created_at,
        NULL AS sequence, 0 AS is_result,
        NULL AS settlement_info,
        NULLIF(substr(parent_process_info, 12), '') AS parent_generation
      FROM claude_process_assignments
      WHERE is_child = 1
      UNION ALL
      SELECT thread_id, activity_id, created_at, sequence, 1,
        printf('%010d:%d:%s', settlement_index, trusted, COALESCE(generation, '')),
        NULL
      FROM claude_settled_results
    ),
    claude_next_settlements AS (
      SELECT *, MIN(settlement_info) OVER (
        PARTITION BY thread_id ORDER BY created_at, is_result, sequence, activity_id
        ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING
      ) AS next_settlement_info
      FROM claude_settlement_timeline
    ),
    -- A subagent counts through its next parent result only when that result
    -- actually retained usage from the process in which the subagent ran.
    claude_children_in_parent AS (
      SELECT DISTINCT child.activity_id
      FROM claude_next_settlements child
      WHERE child.is_result = 0
        AND child.next_settlement_info IS NOT NULL
        AND substr(child.next_settlement_info, 12, 1) = '1'
        AND (
          child.parent_generation IS NULL
          OR NULLIF(substr(child.next_settlement_info, 14), '') IS NULL
          OR NULLIF(substr(child.next_settlement_info, 14), '') = child.parent_generation
        )
    ),
    claude_completed_ranked AS (
      SELECT src.thread_id, src.turn_id, src.activity_id, src.created_at, src.payload_json,
        src.token_accounting_version, src.model_usage_json,
        COALESCE(tm.model, CASE WHEN json_valid(th.model_selection_json)
          AND (src.payload_provider IS NULL
            OR src.payload_provider = json_extract(th.model_selection_json, '$.provider'))
          THEN json_extract(th.model_selection_json, '$.model') END, 'unknown') AS model,
        pm.dispatch_origin,
        ROW_NUMBER() OVER (
          PARTITION BY src.thread_id, src.turn_id
          ORDER BY src.sequence DESC, src.created_at DESC, src.activity_id DESC
        ) AS rank
      FROM claude_completed_source src
      JOIN projection_threads th ON th.thread_id = src.thread_id
      LEFT JOIN turn_model tm ON tm.thread_id = src.thread_id AND tm.turn_id = src.turn_id
      LEFT JOIN projection_turns pt ON pt.thread_id = src.thread_id AND pt.turn_id = src.turn_id
      LEFT JOIN projection_thread_messages pm
        ON pm.thread_id = pt.thread_id AND pm.message_id = pt.pending_message_id
      LEFT JOIN claude_children_in_parent counted ON counted.activity_id = src.activity_id
      -- A subagent counts on its own only when no parent result counted it,
      -- e.g. after an interrupted, result-less, or withheld parent result.
      WHERE (src.payload_provider IS NULL OR src.payload_provider = 'claudeAgent')
        AND counted.activity_id IS NULL
        ${tokenStatsThreadFilter(sql, sql.literal("src.thread_id"), scope)}
        AND COALESCE(
          src.payload_provider, tm.provider,
          CASE WHEN json_valid(th.model_selection_json)
            THEN json_extract(th.model_selection_json, '$.provider') END
        ) = 'claudeAgent'
    ),
    claude_completed AS MATERIALIZED (
      SELECT c.activity_id, c.thread_id, c.turn_id, c.created_at, c.dispatch_origin, c.model,
        CASE WHEN c.token_accounting_version = 1
          AND c.model_usage_json IS NOT NULL
          AND resumed.turn_id IS NULL
          THEN c.model_usage_json END AS models,
        CASE WHEN c.token_accounting_version = 1
          AND c.model_usage_json IS NOT NULL
          AND resumed.turn_id IS NULL
          AND EXISTS (
            SELECT 1 FROM json_each(c.model_usage_json) m
            WHERE m.type = 'object' AND CAST(${modelUsageTokens(sql, "m.value")} AS INTEGER) > 0
          )
          THEN 1 ELSE 0 END AS has_model_usage_tokens,
        CASE WHEN c.token_accounting_version = 1
          AND (instr(c.payload_json, 'mainLoopTokens') > 0 OR instr(c.payload_json, '\\u') > 0)
          AND json_type(c.payload_json, '$.mainLoopTokens') IN ('integer', 'real')
          AND json_extract(c.payload_json, '$.mainLoopTokens') >= 0
          THEN CAST(json_extract(c.payload_json, '$.mainLoopTokens') AS INTEGER)
        END AS main_loop_tokens,
        CASE WHEN c.token_accounting_version = 1
          AND (instr(c.payload_json, 'mainLoopCacheReadTokens') > 0 OR instr(c.payload_json, '\\u') > 0)
          AND json_type(c.payload_json, '$.mainLoopCacheReadTokens') IN ('integer', 'real')
          AND json_extract(c.payload_json, '$.mainLoopCacheReadTokens') >= 0
          THEN CAST(json_extract(c.payload_json, '$.mainLoopCacheReadTokens') AS INTEGER)
        END AS main_cache_read_tokens
      FROM claude_completed_ranked c
      LEFT JOIN claude_resumed_first_turns resumed
        ON resumed.thread_id = c.thread_id AND resumed.turn_id = c.turn_id
      WHERE c.rank = 1
    ),
    claude_model_token_rows AS MATERIALIZED (
      SELECT
        c.activity_id,
        c.thread_id,
        c.turn_id,
        c.created_at,
        c.dispatch_origin,
        COALESCE(NULLIF(TRIM(CAST(m.key AS TEXT)), ''), c.model) AS model,
        CAST(${modelUsageTokens(sql, "m.value")} AS INTEGER) AS tokens,
        MIN(
          CAST(${modelUsageTokens(sql, "m.value")} AS INTEGER),
          CAST(${jsonCount(sql, "m.value", "$.cacheReadInputTokens")} AS INTEGER)
        ) AS cache_tokens
      FROM claude_completed c, json_each(c.models) m
      WHERE c.has_model_usage_tokens = 1
        AND m.type = 'object'
        AND CAST(${modelUsageTokens(sql, "m.value")} AS INTEGER) > 0
    ),
    -- cache_tokens is the part of tokens read from the prompt cache. A main
    -- loop without an exact result split retains only observed cache reads;
    -- output tokens must never inherit the prompt's cache ratio.
    claude_token_rows AS (
      SELECT thread_id, turn_id, created_at, dispatch_origin, model, tokens, cache_tokens
      FROM claude_model_token_rows
      UNION ALL
      SELECT
        c.thread_id,
        c.turn_id,
        c.created_at,
        c.dispatch_origin,
        c.model,
        CAST(COALESCE(c.main_loop_tokens, legacy.tokens) AS INTEGER) AS tokens,
        CAST(MIN(
          COALESCE(c.main_loop_tokens, legacy.tokens),
          COALESCE(c.main_cache_read_tokens, requests.cache_read_tokens, 0)
        ) AS INTEGER) AS cache_tokens
      FROM claude_completed c
      LEFT JOIN profile_stats_claude_legacy_usage legacy
        ON legacy.thread_id = c.thread_id AND legacy.turn_id = c.turn_id
      LEFT JOIN claude_turn_requests requests
        ON requests.thread_id = c.thread_id AND requests.turn_id = c.turn_id
      WHERE c.has_model_usage_tokens = 0
        AND COALESCE(c.main_loop_tokens, legacy.tokens) > 0
    )
  `;
}
