// FILE: threadSearch.ts
// Purpose: Message-content search over persisted chat history for the sidebar palette.
// The web client only keeps message bodies for recently opened threads, so this
// read covers every live thread regardless of what a client has hydrated.
// Layer: server read query service (SqlClient). Available in all builds.

import {
  ORCHESTRATION_SEARCH_THREADS_MAX_EXCERPT_LENGTH,
  ORCHESTRATION_SEARCH_THREADS_MAX_LIMIT,
  type OrchestrationSearchThreadsInput,
  type OrchestrationSearchThreadsResult,
  ThreadId,
} from "@qooqi/contracts";
import { Effect, Layer, ServiceMap } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { type PersistenceSqlError, toPersistenceSqlError } from "./persistence/Errors.ts";

const DEFAULT_LIMIT = 20;
// The RPC schema bounds the whole query to 200 characters; never discard
// words here because every distinct token must match.
const EXCERPT_CONTEXT_BEFORE = 80;
const ELLIPSIS = "...";
// Matches only whitespace runs that actually change when collapsed to one space:
// a run starting with a non-space character, or a space followed by more
// whitespace. Single spaces between words (most of any prose) are left alone,
// which yields the same string as replacing every `\s+` run with " ".
const COLLAPSIBLE_WHITESPACE_RUN_PATTERN = /[^\S ]\s*| \s+/g;

interface SearchRow {
  readonly threadId: string;
  readonly body: string;
  readonly matchCount: number;
}

function normalizeWhitespace(value: string): string {
  return value.trim().replace(COLLAPSIBLE_WHITESPACE_RUN_PATTERN, " ");
}

// SQLite `length(text)` counts Unicode code points rather than JS UTF-16 code
// units, so astral characters (surrogate pairs such as emoji) count as 1.
function unicodeCodePointLength(value: string): number {
  let count = 0;
  for (let index = 0; index < value.length; ) {
    const codePoint = value.codePointAt(index)!;
    index += codePoint > 0xffff ? 2 : 1;
    count += 1;
  }
  return count;
}

export function tokenizeThreadSearchQuery(query: string): string[] {
  return tokenizeNormalizedThreadSearchQuery(normalizeWhitespace(query).toLowerCase());
}

function tokenizeNormalizedThreadSearchQuery(normalized: string): string[] {
  if (normalized.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const token of normalized.split(" ")) {
    if (token.length > 0 && !seen.has(token)) {
      seen.add(token);
      tokens.push(token);
    }
  }
  return tokens;
}

function buildThreadSearchExcerptFromNormalizedQuery(
  text: string,
  normalizedQueryLower: string,
  tokens: readonly string[],
): string {
  const display = normalizeWhitespace(text);
  const maxBody = ORCHESTRATION_SEARCH_THREADS_MAX_EXCERPT_LENGTH - ELLIPSIS.length * 2;
  if (display.length <= ORCHESTRATION_SEARCH_THREADS_MAX_EXCERPT_LENGTH) {
    return display;
  }
  const lower = display.toLowerCase();
  let hitIndex = lower.indexOf(normalizedQueryLower);
  if (hitIndex < 0) {
    let earliest = Number.POSITIVE_INFINITY;
    for (const token of tokens) {
      const idx = lower.indexOf(token);
      if (idx >= 0 && idx < earliest) {
        earliest = idx;
      }
    }
    hitIndex = Number.isFinite(earliest) ? earliest : 0;
  }
  const start = Math.min(
    Math.max(0, hitIndex - EXCERPT_CONTEXT_BEFORE),
    Math.max(0, display.length - maxBody),
  );
  const end = Math.min(display.length, start + maxBody);
  const prefix = start > 0 ? ELLIPSIS : "";
  const suffix = end < display.length ? ELLIPSIS : "";
  return `${prefix}${display.slice(start, end).trim()}${suffix}`;
}

/** A window around the phrase (or earliest token) so the client can build its own snippet. */
export function buildThreadSearchExcerpt(
  text: string,
  query: string,
  tokens: readonly string[],
): string {
  return buildThreadSearchExcerptFromNormalizedQuery(
    text,
    normalizeWhitespace(query).toLowerCase(),
    tokens,
  );
}

export interface ThreadSearchQueryShape {
  readonly searchThreads: (
    input: OrchestrationSearchThreadsInput,
  ) => Effect.Effect<OrchestrationSearchThreadsResult, PersistenceSqlError>;
}

export class ThreadSearchQuery extends ServiceMap.Service<
  ThreadSearchQuery,
  ThreadSearchQueryShape
>()("qooqi/threadSearch/ThreadSearchQuery") {}

export const makeThreadSearchQuery = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const searchThreads: ThreadSearchQueryShape["searchThreads"] = (input) =>
    Effect.gen(function* () {
      const normalizedQueryLower = normalizeWhitespace(input.query).toLowerCase();
      const tokens = tokenizeNormalizedThreadSearchQuery(normalizedQueryLower);
      if (tokens.length === 0) {
        return { matches: [] };
      }
      const limit = Math.min(input.limit ?? DEFAULT_LIMIT, ORCHESTRATION_SEARCH_THREADS_MAX_LIMIT);
      // Test the longest (most selective) token first so non-matching messages
      // short-circuit before running additional `instr` checks. Compute
      // `minBodyLength` in Unicode code points to match SQLite `length(text)`.
      let sqlTokens: readonly string[];
      let minBodyLength: number;
      if (tokens.length === 1) {
        sqlTokens = tokens;
        minBodyLength = unicodeCodePointLength(tokens[0]!);
      } else {
        const sqlTokensWithCodePoints = tokens
          .map((token) => ({ token, codePoints: unicodeCodePointLength(token) }))
          .toSorted((left, right) => right.codePoints - left.codePoints);
        sqlTokens = sqlTokensWithCodePoints.map((entry) => entry.token);
        minBodyLength = sqlTokensWithCodePoints[0]?.codePoints ?? 0;
      }
      const bodyExpr = sql.literal(
        "CASE WHEN messages.text_json IS NULL THEN messages.text ELSE COALESCE(json_extract(messages.text_json, '$'), messages.text) END",
      );
      // Settled bodies live in `text`, or JSON-encoded in `text_json` when they
      // carry NULs or lone surrogates; streaming rows are skipped.
      // Literal substring matching avoids wildcard interpretation and LIKE's
      // truncation at NUL in decoded persisted bodies. SQLite lower remains
      // ASCII-only, matching the existing search case-folding contract.
      const tokenPredicates = sql.join(
        " AND ",
        false,
      )(sqlTokens.map((token) => sql`instr(lower(${bodyExpr}), ${token}) > 0`));
      // Filter and order live top-level threads first so SQLite seeks
      // `idx_projection_thread_messages_thread_role_created_desc(thread_id, role)`
      // only for live threads and stops once `LIMIT` threads match.
      // CROSS JOIN forces `ranked` to probe ONLY the <= `limit` winning threads
      // instead of letting SQLite flip the join to scan all messages globally.
      const rows = yield* sql<SearchRow>`
        WITH live_threads AS MATERIALIZED (
          SELECT
            threads.thread_id,
            threads.updated_at AS thread_updated_at
          FROM projection_threads AS threads
          INNER JOIN projection_projects AS projects
            ON projects.project_id = threads.project_id
          WHERE threads.deleted_at IS NULL
            AND threads.archived_at IS NULL
            AND threads.parent_thread_id IS NULL
            AND projects.deleted_at IS NULL
          ORDER BY threads.updated_at DESC, threads.thread_id ASC
          LIMIT -1
        ),
        matched_threads AS MATERIALIZED (
          SELECT
            lt.thread_id,
            lt.thread_updated_at
          FROM live_threads AS lt
          WHERE EXISTS (
            SELECT 1
            FROM projection_thread_messages AS messages
            WHERE messages.thread_id = lt.thread_id
              AND messages.role IN ('user', 'assistant')
              AND messages.is_streaming = 0
              AND (messages.text_json IS NOT NULL OR length(messages.text) >= ${minBodyLength})
              AND ${tokenPredicates}
          )
          LIMIT ${limit}
        ),
        ranked AS (
          SELECT
            mt.thread_id,
            messages.message_id,
            mt.thread_updated_at,
            COUNT(*) OVER (PARTITION BY mt.thread_id) AS match_count,
            ROW_NUMBER() OVER (
              PARTITION BY mt.thread_id
              ORDER BY CASE messages.role WHEN 'user' THEN 0 ELSE 1 END, messages.created_at DESC, messages.message_id
            ) AS thread_rank
          FROM matched_threads AS mt
          CROSS JOIN projection_thread_messages AS messages
            ON messages.thread_id = mt.thread_id
          WHERE messages.role IN ('user', 'assistant')
            AND messages.is_streaming = 0
            AND (messages.text_json IS NOT NULL OR length(messages.text) >= ${minBodyLength})
            AND ${tokenPredicates}
        )
        SELECT
          ranked.thread_id AS "threadId",
          CASE
            WHEN messages.text_json IS NULL THEN messages.text
            ELSE COALESCE(json_extract(messages.text_json, '$'), messages.text)
          END AS body,
          ranked.match_count AS "matchCount"
        FROM ranked
        CROSS JOIN projection_thread_messages AS messages
          ON messages.thread_id = ranked.thread_id
         AND messages.message_id = ranked.message_id
        WHERE ranked.thread_rank = 1
        ORDER BY ranked.thread_updated_at DESC, ranked.thread_id ASC
      `.pipe(Effect.mapError(toPersistenceSqlError("ThreadSearchQuery.searchThreads")));

      return {
        matches: rows.map((row) => ({
          threadId: ThreadId.makeUnsafe(row.threadId),
          excerpt: buildThreadSearchExcerptFromNormalizedQuery(
            row.body,
            normalizedQueryLower,
            tokens,
          ),
          matchCount: row.matchCount,
        })),
      };
    });

  return { searchThreads } satisfies ThreadSearchQueryShape;
});

export const ThreadSearchQueryLive = Layer.effect(ThreadSearchQuery, makeThreadSearchQuery);
