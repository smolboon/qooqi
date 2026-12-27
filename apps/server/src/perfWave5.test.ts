// FILE: perfWave5.test.ts
// Purpose: Parity regression tests and SQLite EXPLAIN QUERY PLAN indexed-seek
//          guards for Wave 5 search/stats/analytics hot-path optimizations.
// Layer: Server read query & stats tests.

import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Layer } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";

import { ServerConfig } from "./config.ts";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite.ts";
import {
  aggregateProfileSkillUsageRows,
  ProfileStatsQuery,
  ProfileStatsQueryLive,
  tokenDeltaCtes,
  turnModelSelectionCte,
} from "./profileStats.ts";
import {
  buildRecap,
  makeRecapStatsQuery,
  RecapStatsQuery,
  resolveRecapRanges,
} from "./recapStats.ts";
import {
  buildThreadSearchExcerpt,
  ThreadSearchQuery,
  ThreadSearchQueryLive,
  tokenizeThreadSearchQuery,
} from "./threadSearch.ts";
import type { TranscriptRecord } from "./transcriptUsageParsers.ts";
import {
  buildTranscriptRows,
  buildUsageAnalytics,
  makeUsageAnalyticsQuery,
  replaceAntigravityRows,
  UsageAnalyticsQuery,
} from "./usageAnalyticsStats.ts";
import type { PriceTable } from "./usagePricing.ts";

const NOW_MS = Date.parse("2026-09-30T20:00:00.000Z");

const TEST_PRICES: PriceTable = {
  status: "fresh",
  fetchedAt: "2026-09-30T00:00:00.000Z",
  table: new Map([
    [
      "gpt-5-codex",
      {
        input: 1e-6,
        output: 1e-5,
        cacheRead: 1e-7,
        cacheWrite: 1e-6,
        cacheWrite1h: 1e-6,
        tiers: [
          {
            aboveTokens: 200_000,
            rates: {
              input: 2e-6,
              output: 2e-5,
              cacheRead: 2e-7,
              cacheWrite: 2e-6,
              cacheWrite1h: 2e-6,
            },
          },
        ],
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
        fastMultiplier: 2,
      },
    ],
  ]),
};

function makeTestLayer() {
  const configLayer = Layer.succeed(ServerConfig, {
    homeDir: "/Users/dev/qooqi-wave5-test",
    stateDir: "/tmp/qooqi-wave5-test",
  } as unknown as ServerConfig["Service"]);

  return Layer.mergeAll(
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
        pricing: { load: async () => TEST_PRICES },
      }),
    ),
  ).pipe(
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provide(configLayer),
    Layer.provide(NodeServices.layer),
  );
}

function runDbTest<A, E>(
  effect: Effect.Effect<
    A,
    E,
    | SqlClient.SqlClient
    | ThreadSearchQuery
    | ProfileStatsQuery
    | RecapStatsQuery
    | UsageAnalyticsQuery
  >,
) {
  return effect.pipe(Effect.provide(makeTestLayer()), Effect.scoped, Effect.runPromise);
}

describe("Wave 5 EXPLAIN QUERY PLAN indexed-seek & materialization guards", () => {
  it("guards threadSearch against global projection_thread_messages scans", async () => {
    await runDbTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const bodyExpr = sql.literal(
          "CASE WHEN messages.text_json IS NULL THEN messages.text ELSE COALESCE(json_extract(messages.text_json, '$'), messages.text) END",
        );
        const plan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          WITH live_threads AS MATERIALIZED (
            SELECT threads.thread_id, threads.updated_at AS thread_updated_at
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
            SELECT lt.thread_id, lt.thread_updated_at
            FROM live_threads AS lt
            WHERE EXISTS (
              SELECT 1
              FROM projection_thread_messages AS messages
              WHERE messages.thread_id = lt.thread_id
                AND messages.role IN ('user', 'assistant')
                AND messages.is_streaming = 0
                AND (messages.text_json IS NOT NULL OR length(messages.text) >= 7)
                AND instr(lower(${bodyExpr}), 'webhook') > 0
                AND instr(lower(${bodyExpr}), 'retry') > 0
            )
            LIMIT 20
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
              AND (messages.text_json IS NOT NULL OR length(messages.text) >= 7)
              AND instr(lower(${bodyExpr}), 'webhook') > 0
              AND instr(lower(${bodyExpr}), 'retry') > 0
          )
          SELECT ranked.thread_id, messages.text, ranked.match_count
          FROM ranked
          CROSS JOIN projection_thread_messages AS messages
            ON messages.thread_id = ranked.thread_id
           AND messages.message_id = ranked.message_id
          WHERE ranked.thread_rank = 1
          ORDER BY ranked.thread_updated_at DESC, ranked.thread_id ASC
        `.pipe(Effect.map((rows) => rows.map((row) => row.detail)));

        // Live-thread-first materialization + indexed per-thread message seeks
        expect(plan).toContain("MATERIALIZE live_threads");
        expect(plan).toContain("MATERIALIZE matched_threads");
        const messageOps = plan.filter((detail) => /\bmessages\b/.test(detail));
        expect(messageOps.length).toBeGreaterThanOrEqual(3);
        for (const op of messageOps) {
          expect(op).toContain("thread_id=?");
          expect(op).not.toContain("idx_projection_thread_messages_profile_prompt_activity");
        }
      }),
    );
  });

  it("guards tokenDeltaCtes single-pass materialization and scoped indexed seeks", async () => {
    await runDbTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const plan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          WITH scoped_threads AS MATERIALIZED (
            SELECT t.thread_id
            FROM projection_threads t
            WHERE EXISTS (
              SELECT 1
              FROM projection_thread_activities a
              WHERE a.thread_id = t.thread_id
                AND a.created_at >= '2026-09-29T00:00:00.000Z'
                AND a.created_at < '2026-10-01T00:00:00.000Z'
                AND +a.kind IN ('context-window.updated', 'turn.completed')
            )
          ),
          ${tokenDeltaCtes(sql, { threadIdsQuery: sql`SELECT thread_id FROM scoped_threads` })}
          SELECT COUNT(*) FROM token_delta_rows
        `.pipe(Effect.map((rows) => rows.map((row) => row.detail)));

        expect(plan).toContain("MATERIALIZE ev");
        expect(plan).toContain("MATERIALIZE claude_completed_source");
        expect(plan).toContain("MATERIALIZE claude_request_source");
        expect(plan).toContain("MATERIALIZE claude_completed");
        expect(plan).toContain("MATERIALIZE claude_model_token_rows");
        expect(
          plan.some((detail) =>
            /^SEARCH a (?:EXISTS )?USING INDEX idx_projection_thread_activities_thread_created \(thread_id=\? AND created_at>\? AND created_at<\?\)$/.test(
              detail,
            ),
          ),
        ).toBe(true);
        // Every activity index scan in tokenDeltaCtes must be thread-scoped.
        const activitySeeks = plan.filter((detail) =>
          detail.includes("idx_projection_thread_activities"),
        );
        expect(activitySeeks.length).toBeGreaterThan(0);
        for (const seek of activitySeeks) {
          expect(seek).toContain("thread_id=?");
        }
      }),
    );
  });

  it("guards usageAnalytics queryTurns against full projection_turns scans", async () => {
    await runDbTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const plan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          WITH scoped_turns AS MATERIALIZED (
            SELECT pt.thread_id, pt.turn_id, pt.requested_at, pt.state, th.project_id, th.model_selection_json
            FROM projection_threads th
            CROSS JOIN projection_turns pt
              ON pt.thread_id = th.thread_id
             AND pt.requested_at >= '2026-09-24T00:00:00.000Z'
             AND pt.requested_at < '2026-10-01T00:00:00.000Z'
            WHERE pt.turn_id IS NOT NULL
              AND COALESCE(th.creation_source, '') != 'provider_native'
          ),
          scoped_threads AS MATERIALIZED (
            SELECT thread_id FROM scoped_turns GROUP BY thread_id
          ),
          turn_model AS MATERIALIZED (
            ${turnModelSelectionCte(sql, { threadIdsQuery: sql`SELECT thread_id FROM scoped_threads` })}
          )
          SELECT COUNT(*) FROM scoped_turns st
          LEFT JOIN turn_model tm ON tm.thread_id = st.thread_id AND tm.turn_id = st.turn_id
        `.pipe(Effect.map((rows) => rows.map((row) => row.detail)));

        expect(plan).toContain(
          "SEARCH pt USING INDEX idx_projection_turns_thread_requested (thread_id=? AND requested_at>? AND requested_at<?)",
        );
        expect(plan.filter((detail) => /^SCAN pt\b/.test(detail))).toEqual([]);
      }),
    );
  });
});

describe("Wave 5 parity: threadSearch edge cases", () => {
  it("handles NUL in text_json, text_json='null' fallback, tie-breaking, and whitespace normalization", async () => {
    await runDbTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const search = yield* ThreadSearchQuery;

        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, scripts_json, kind, created_at, updated_at, deleted_at
          ) VALUES ('p1', 'Core', '/work/core', '{}', 'project', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', NULL)
        `;
        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, model_selection_json, runtime_mode,
            interaction_mode, env_mode, created_at, updated_at, deleted_at, archived_at, parent_thread_id
          ) VALUES
            ('t-b', 'p1', 'B', '{}', 'full-access', 'default', 'local', '2026-09-01T00:00:00.000Z', '2026-09-10T00:00:00.000Z', NULL, NULL, NULL),
            ('t-a', 'p1', 'A', '{}', 'full-access', 'default', 'local', '2026-09-01T00:00:00.000Z', '2026-09-10T00:00:00.000Z', NULL, NULL, NULL),
            ('t-json-null', 'p1', 'NullJson', '{}', 'full-access', 'default', 'local', '2026-09-01T00:00:00.000Z', '2026-09-09T00:00:00.000Z', NULL, NULL, NULL)
        `;
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, text_json, is_streaming, source, created_at, updated_at
          ) VALUES
            ('m-1', 't-a', NULL, 'assistant', 'alpha beta gamma newest assistant', NULL, 0, 'native', '2026-09-10T02:00:00.000Z', '2026-09-10T02:00:00.000Z'),
            ('m-2', 't-a', NULL, 'user', 'alpha beta gamma older user wins', NULL, 0, 'native', '2026-09-10T01:00:00.000Z', '2026-09-10T01:00:00.000Z'),
            ('m-3', 't-b', NULL, 'user', '', ${JSON.stringify("alpha\u0000beta gamma in json")}, 0, 'native', '2026-09-10T01:00:00.000Z', '2026-09-10T01:00:00.000Z'),
            ('m-4', 't-json-null', NULL, 'user', 'alpha beta gamma fallback from null json', 'null', 0, 'native', '2026-09-09T01:00:00.000Z', '2026-09-09T01:00:00.000Z')
        `;

        const res = yield* search.searchThreads({ query: "GAMMA   alpha  beta  alpha" });
        expect(res.matches.map((m) => [m.threadId, m.matchCount])).toEqual([
          ["t-a", 2],
          ["t-b", 1],
          ["t-json-null", 1],
        ]);
        expect(res.matches[0]?.excerpt).toBe("alpha beta gamma older user wins");
        expect(res.matches[2]?.excerpt).toBe("alpha beta gamma fallback from null json");
      }),
    );
  });

  it("matches astral Unicode / emoji surrogate pairs identically when text_json is NULL", async () => {
    await runDbTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const search = yield* ThreadSearchQuery;

        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, scripts_json, kind, created_at, updated_at, deleted_at
          ) VALUES ('p1', 'Core', '/work/core', '{}', 'project', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', NULL)
        `;
        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, model_selection_json, runtime_mode,
            interaction_mode, env_mode, created_at, updated_at, deleted_at, archived_at, parent_thread_id
          ) VALUES
            ('th-rocket', 'p1', 'Rocket', '{}', 'full-access', 'default', 'local', '2026-09-01T00:00:00.000Z', '2026-09-12T00:00:00.000Z', NULL, NULL, NULL),
            ('th-pair', 'p1', 'Pair', '{}', 'full-access', 'default', 'local', '2026-09-01T00:00:00.000Z', '2026-09-11T00:00:00.000Z', NULL, NULL, NULL),
            ('th-pair-bang', 'p1', 'PairBang', '{}', 'full-access', 'default', 'local', '2026-09-01T00:00:00.000Z', '2026-09-10T00:00:00.000Z', NULL, NULL, NULL),
            ('th-cjk', 'p1', 'CjkExtB', '{}', 'full-access', 'default', 'local', '2026-09-01T00:00:00.000Z', '2026-09-09T00:00:00.000Z', NULL, NULL, NULL)
        `;
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, text_json, is_streaming, source, created_at, updated_at
          ) VALUES
            ('m-rocket', 'th-rocket', NULL, 'user', '🚀', NULL, 0, 'native', '2026-09-12T01:00:00.000Z', '2026-09-12T01:00:00.000Z'),
            ('m-pair', 'th-pair', NULL, 'user', '🚀🔥', NULL, 0, 'native', '2026-09-11T01:00:00.000Z', '2026-09-11T01:00:00.000Z'),
            ('m-pair-bang', 'th-pair-bang', NULL, 'assistant', '🚀🔥!', NULL, 0, 'native', '2026-09-10T01:00:00.000Z', '2026-09-10T01:00:00.000Z'),
            ('m-cjk', 'th-cjk', NULL, 'user', '𠀀', NULL, 0, 'native', '2026-09-09T01:00:00.000Z', '2026-09-09T01:00:00.000Z')
        `;

        const rocket = yield* search.searchThreads({ query: "🚀" });
        expect(rocket.matches.map((m) => m.threadId)).toEqual([
          "th-rocket",
          "th-pair",
          "th-pair-bang",
        ]);
        expect(rocket.matches[0]?.excerpt).toBe("🚀");

        const pair = yield* search.searchThreads({ query: "🚀🔥" });
        expect(pair.matches.map((m) => m.threadId)).toEqual(["th-pair", "th-pair-bang"]);
        expect(pair.matches[0]?.excerpt).toBe("🚀🔥");
        expect(pair.matches[1]?.excerpt).toBe("🚀🔥!");

        const cjk = yield* search.searchThreads({ query: "𠀀" });
        expect(cjk.matches.map((m) => m.threadId)).toEqual(["th-cjk"]);
        expect(cjk.matches[0]?.excerpt).toBe("𠀀");
      }),
    );
  });

  it("normalizes ASCII, Unicode whitespace, tabs/newlines, and fallback token windows identically", () => {
    expect(tokenizeThreadSearchQuery("  Alpha\t\nBETA\u00A0alpha  ")).toEqual(["alpha", "beta"]);
    const cases = [
      "plain single-space body with needle here",
      "body   with\tdouble\n\nspaces\u00A0and\u2003em-space around needle",
      `${"word ".repeat(90)}target token in the middle${" tail".repeat(90)}`,
    ];
    for (const body of cases) {
      const actual = buildThreadSearchExcerpt(body, "absent phrase", [
        "missing",
        "needle",
        "target",
      ]);
      const display = body.trim().replaceAll(/\s+/g, " ");
      const maxBody = 320 - 6;
      let expected = display;
      if (display.length > 320) {
        const lower = display.toLowerCase();
        let hit = lower.indexOf("absent phrase");
        if (hit < 0) {
          const hits = ["missing", "needle", "target"]
            .map((t) => lower.indexOf(t))
            .filter((idx) => idx >= 0);
          hit = hits.length > 0 ? Math.min(...hits) : 0;
        }
        const start = Math.min(Math.max(0, hit - 80), Math.max(0, display.length - maxBody));
        const end = Math.min(display.length, start + maxBody);
        expected = `${start > 0 ? "..." : ""}${display.slice(start, end).trim()}${end < display.length ? "..." : ""}`;
      }
      expect(actual).toBe(expected);
    }
  });
});

describe("Wave 5 parity: profileStats & claudeTokenStats edge cases", () => {
  it("distinguishes JSON booleans (true/false) from numeric 1 in Claude modelUsage and respects subagent & used-only series", async () => {
    await runDbTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const profile = yield* ProfileStatsQuery;

        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, scripts_json, kind, created_at, updated_at, deleted_at
          ) VALUES ('p1', 'Core', '/work/core', '{}', 'project', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL)
        `;
        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, model_selection_json, runtime_mode,
            interaction_mode, env_mode, creation_source, parent_thread_id, created_at, updated_at
          ) VALUES
            ('th-claude', 'p1', 'Claude', '{"provider":"claudeAgent","model":"claude-sonnet-5"}', 'full-access', 'default', 'local', 'user', NULL, '2026-09-29T10:00:00.000Z', '2026-09-29T10:00:00.000Z'),
            ('th-sub', 'p1', 'Sub', '{"provider":"claudeAgent","model":"claude-sonnet-5"}', 'full-access', 'default', 'local', 'provider_native', 'th-claude', '2026-09-29T10:01:00.000Z', '2026-09-29T10:01:00.000Z'),
            ('th-used-only', 'p1', 'UsedOnly', '{"provider":"codex","model":"gpt-5-codex"}', 'full-access', 'default', 'local', 'user', NULL, '2026-09-29T10:00:00.000Z', '2026-09-29T10:00:00.000Z'),
            ('th-empty-ms', 'p1', 'EmptyMs', '{}', 'full-access', 'default', 'local', 'user', NULL, '2026-09-29T10:00:00.000Z', '2026-09-29T10:00:00.000Z')
        `;
        yield* sql`
          INSERT INTO projection_thread_sessions (
            thread_id, status, provider_name, provider_instance_id, runtime_mode, updated_at
          ) VALUES
            ('th-empty-ms', 'idle', 'cursor', 'cursor', 'full-access', '2026-09-29T10:00:00.000Z')
        `;
        yield* sql`
          INSERT INTO projection_turns (
            thread_id, turn_id, pending_message_id, state, requested_at, started_at, completed_at, checkpoint_files_json
          ) VALUES
            ('th-claude', 'turn-1', 'msg-1', 'completed', '2026-09-29T10:00:00.000Z', '2026-09-29T10:00:00.000Z', '2026-09-29T10:05:00.000Z', '[]'),
            ('th-sub', 'turn-sub', NULL, 'completed', '2026-09-29T10:01:00.000Z', '2026-09-29T10:01:00.000Z', '2026-09-29T10:02:00.000Z', '[]'),
            ('th-used-only', 'turn-u1', 'msg-u1', 'completed', '2026-09-29T10:00:00.000Z', '2026-09-29T10:00:00.000Z', '2026-09-29T10:01:00.000Z', '[]')
        `;
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, is_streaming, source, dispatch_origin, created_at, updated_at
          ) VALUES
            ('msg-1', 'th-claude', 'turn-1', 'user', 'hi', 0, 'native', 'user', '2026-09-29T10:00:00.000Z', '2026-09-29T10:00:00.000Z'),
            ('msg-u1', 'th-used-only', 'turn-u1', 'user', 'hi', 0, 'native', 'user', '2026-09-29T10:00:00.000Z', '2026-09-29T10:00:00.000Z')
        `;
        // Boolean `true` must NOT be counted as 1, while integer `1` MUST be counted as 1.
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at
          ) VALUES
            ('act-sub', 'th-sub', 'turn-sub', 'info', 'turn.completed', 'sub',
              '{"provider":"claudeAgent","tokenAccountingVersion":1,"modelUsage":{"claude-sonnet-5":{"inputTokens":9999}}}', 1, '2026-09-29T10:02:00.000Z'),
            ('act-parent', 'th-claude', 'turn-1', 'info', 'turn.completed', 'done',
              '{"provider":"claudeAgent","tokenAccountingVersion":1,"modelUsage":{"claude-sonnet-5":{"totalTokens":true,"inputTokens":true,"cacheReadInputTokens":1,"cacheCreationInputTokens":false,"outputTokens":100}}}', 2, '2026-09-29T10:05:00.000Z'),
            ('act-used-1', 'th-used-only', 'turn-u1', 'info', 'context-window.updated', 'u1',
              '{"provider":"codex","usedTokens":300}', 1, '2026-09-29T10:00:30.000Z'),
            ('act-used-2', 'th-used-only', 'turn-u1', 'info', 'context-window.updated', 'u2',
              '{"provider":"codex","usedTokens":550}', 2, '2026-09-29T10:01:00.000Z')
        `;

        const tokenStats = yield* profile.getProfileTokenStats({ utcOffsetMinutes: 0 });
        // Parent Claude counts 1 (cacheReadInputTokens) + 100 (outputTokens) = 101 (NOT totalTokens=true or inputTokens=true),
        // subagent is absorbed by parent settlement, and used-only Codex delta is 300 + 250 = 550.
        expect(tokenStats.lifetimeTotalTokens).toBe(101 + 550);
      }),
    );
  });

  it("preserves exact first-seen casing and prompt-block stripping in aggregateProfileSkillUsageRows", () => {
    const rows = [
      {
        messageId: "m1",
        text: "Use $MySkill twice $myskill and /deploy-check\n<pasted_text>\n$ignored-in-paste\n</pasted_text>",
        skillsJson: JSON.stringify([{ name: "$MySkill" }]),
        mentionsJson: JSON.stringify([{ name: "@Verifier" }, { name: "verifier" }]),
      },
      {
        messageId: "m2",
        text: "Run $HOME $100 /model /review /skill:MySkill",
        skillsJson: null,
        mentionsJson: null,
      },
    ];
    expect(aggregateProfileSkillUsageRows(rows)).toEqual([
      { name: "MySkill", displayName: "$MySkill", kind: "skill", runCount: 3 },
      { name: "deploy-check", displayName: "$deploy-check", kind: "skill", runCount: 1 },
      { name: "Verifier", displayName: "@Verifier", kind: "agent", runCount: 1 },
    ]);
  });
});

describe("Wave 5 parity: recapStats multi-slot binary search & boundary semantics", () => {
  it("matches exact half-open boundaries and multi-slot spanning turns across 48 slots", () => {
    const fromMs = Date.parse("2026-09-29T00:00:00.000Z");
    const slotBoundaries = Array.from({ length: 47 }, (_, i) =>
      new Date(fromMs + (i + 1) * 3_600_000).toISOString(),
    );
    const ranges = resolveRecapRanges({
      from: "2026-09-29T00:00:00.000Z",
      to: "2026-10-01T00:00:00.000Z",
      slotBoundaries,
    });
    expect("error" in ranges).toBe(false);
    if ("error" in ranges) return;

    const result = buildRecap({
      ranges,
      promptRows: [
        // Exactly at window.from (slot 0)
        {
          threadId: "t1",
          createdAt: "2026-09-29T00:00:00.000Z",
          projectId: "p1",
          projectTitle: "P1",
        },
        // Exactly at slot 1 boundary (belongs to slot 1, not slot 0)
        {
          threadId: "t2",
          createdAt: "2026-09-29T01:00:00.000Z",
          projectId: "p1",
          projectTitle: "P1",
        },
        // Exactly at window.to (outside half-open window)
        {
          threadId: "thread-3",
          createdAt: "2026-10-01T00:00:00.000Z",
          projectId: "p1",
          projectTitle: "P1",
        },
      ],
      tokenRows: [],
      turnRows: [
        // Spans from before window.from across slots 0, 1, and half of slot 2
        {
          requestedAt: "2026-09-28T23:30:00.000Z",
          startedAt: "2026-09-28T23:30:00.000Z",
          completedAt: "2026-09-29T02:30:00.000Z",
          state: "completed",
          provider: "codex",
          model: "gpt-5-codex",
        },
        // Running turn starting in slot 43 up to NOW_MS (2026-09-30T20:00:00.000Z = slot 44 boundary)
        {
          requestedAt: "2026-09-30T19:15:00.000Z",
          startedAt: "2026-09-30T19:15:00.000Z",
          completedAt: null,
          state: "running",
          provider: "claudeAgent",
          model: "claude-sonnet-5-20260801",
        },
      ],
      nowMs: NOW_MS,
    });

    expect(result.totals.prompts).toBe(2);
    expect(result.totals.chats).toBe(2);
    expect(result.slots[0]?.prompts).toBe(1);
    expect(result.slots[1]?.prompts).toBe(1);
    expect(result.slots[0]?.agentWorkMs).toBe(3_600_000);
    expect(result.slots[1]?.agentWorkMs).toBe(3_600_000);
    expect(result.slots[2]?.agentWorkMs).toBe(1_800_000);
    expect(result.slots[3]?.agentWorkMs).toBe(0);
    expect(result.slots[43]?.agentWorkMs).toBe(2_700_000);
    expect(result.slots[44]?.agentWorkMs).toBe(0);
    expect(result.totals.agentWorkMs).toBe(3_600_000 * 2 + 1_800_000 + 2_700_000);
  });
});

describe("Wave 5 parity: usageAnalyticsStats edge cases", () => {
  it("groups SQL non-modelUsage reported costs identically while preserving per-turn Claude modelUsage splits", async () => {
    await runDbTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const usage = yield* UsageAnalyticsQuery;

        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, scripts_json, kind, created_at, updated_at, deleted_at
          ) VALUES ('p1', 'Core', '/work/core', '{}', 'project', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', NULL)
        `;
        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, model_selection_json, runtime_mode,
            interaction_mode, env_mode, created_at, updated_at
          ) VALUES
            ('th-cur', 'p1', 'Cur', '{"provider":"cursor","model":"auto"}', 'full-access', 'default', 'local', '2026-09-30T10:00:00.000Z', '2026-09-30T10:10:00.000Z'),
            ('th-cla', 'p1', 'Cla', '{"provider":"claudeAgent","model":"claude-sonnet-5"}', 'full-access', 'default', 'local', '2026-09-30T10:00:00.000Z', '2026-09-30T10:10:00.000Z')
        `;
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at
          ) VALUES
            ('a1', 'th-cur', 't1', 'info', 'turn.completed', 'done', '{"provider":"cursor","totalCostUsd":0.1}', 1, '2026-09-30T10:01:00.000Z'),
            ('a2', 'th-cur', 't2', 'info', 'turn.completed', 'done', '{"provider":"cursor","totalCostUsd":0.25}', 2, '2026-09-30T10:05:00.000Z'),
            ('a3', 'th-cla', 'turn-3', 'info', 'turn.completed', 'done',
              '{"provider":"claudeAgent","tokenAccountingVersion":1,"totalCostUsd":0.05,"modelUsage":{"claude-sonnet-5-20260801":{"costUSD":0.03},"claude-opus-4-1":{"costUSD":0.02}}}',
              1, '2026-09-30T10:02:00.000Z'),
            ('a4', 'th-cla', 't4', 'info', 'turn.completed', 'done',
              '{"provider":"claudeAgent","tokenAccountingVersion":1,"totalCostUsd":0.05,"modelUsage":{"claude-sonnet-5-20260801":{"costUSD":0.03},"claude-opus-4-1":{"costUSD":0.02}}}',
              2, '2026-09-30T10:06:00.000Z')
        `;

        const result = yield* usage.getUsageAnalytics({
          from: "2026-09-30T00:00:00.000Z",
          to: "2026-10-01T00:00:00.000Z",
          scope: "qooqi",
        });

        const cursorCost = result.costs.find((c) => c.provider === "cursor");
        expect(cursorCost?.turns).toBe(2);
        expect(cursorCost?.costUsd).toBeCloseTo(0.35, 9);

        const sonnetCost = result.costs.find(
          (c) => c.provider === "claudeAgent" && c.model === "claude-sonnet-5",
        );
        const opusCost = result.costs.find(
          (c) => c.provider === "claudeAgent" && c.model === "claude-opus-4-1",
        );
        expect(sonnetCost?.turns).toBe(2);
        expect(sonnetCost?.costUsd).toBeCloseTo(0.06, 9);
        expect(opusCost?.turns).toBe(0);
        expect(opusCost?.costUsd).toBeCloseTo(0.04, 9);
      }),
    );
  });

  it("merges streamed Claude responses without mutating caller input records and validates hourInstant edge cases", () => {
    const firstRecord: TranscriptRecord = {
      kind: "usage",
      provider: "claudeAgent",
      timestampMs: Date.parse("2026-09-30T10:00:05.000Z"),
      model: "claude-sonnet-5-20260801",
      cwd: "/work/repo/.claude/worktrees/wt-1",
      tokens: {
        inputTokens: 100,
        cacheReadTokens: 200,
        cacheWrite5mTokens: 50,
        cacheWrite1hTokens: 10,
        outputTokens: 20,
      },
      reportedCostUsd: null,
      fast: false,
      failed: false,
      dedupeKey: "msg:1",
    };
    const secondRecord: TranscriptRecord = {
      ...firstRecord,
      tokens: {
        inputTokens: 150,
        cacheReadTokens: 250,
        cacheWrite5mTokens: 20,
        cacheWrite1hTokens: 80,
        outputTokens: 90,
      },
      fast: true,
    };
    const firstSnapshot = structuredClone(firstRecord);

    const rows = buildTranscriptRows({
      scan: { files: [[firstRecord, secondRecord]] },
      window: { from: "2026-09-30T00:00:00.000Z", to: "2026-10-01T00:00:00.000Z" },
      prices: TEST_PRICES,
      projectRoots: [],
    });

    // Caller input record must NEVER be mutated by in-place merge optimization.
    expect(firstRecord).toEqual(firstSnapshot);
    expect(rows.tokens).toHaveLength(1);
    expect(rows.tokens[0]?.tokens).toBe(150 + 250 + 100 + 90);
    expect(rows.projects).toEqual([{ projectId: "folder:repo", title: "repo" }]);

    // hourInstant rejects invalid slots and accepts padded valid slots cleanly.
    const ua = buildUsageAnalytics({
      window: { from: "2026-09-30T00:00:00.000Z", to: "2026-10-01T00:00:00.000Z" },
      tokenRows: [
        {
          costUsd: null,
          hour: " 2026-09-30T10:15 ",
          origin: "user",
          provider: "codex",
          model: "gpt-5-codex",
          projectId: "p1",
          title: "P1",
          tokens: 1_000,
          cacheTokens: 200,
          splitTokens: 1_000,
          reported: 0,
          promptTokens: 800,
          splitCacheTokens: 200,
          outputTokens: 100,
          cacheWriteTokens: 0,
        },
        {
          costUsd: null,
          hour: "2026-09-30 10:15",
          origin: "user",
          provider: "codex",
          model: "gpt-5-codex",
          projectId: "p1",
          title: "P1",
          tokens: 999,
          cacheTokens: 0,
          splitTokens: 0,
          reported: 0,
          promptTokens: null,
          splitCacheTokens: 0,
          outputTokens: 0,
          cacheWriteTokens: 0,
        },
      ],
      turnRows: [],
      costRows: [],
      prices: TEST_PRICES,
      nowMs: NOW_MS,
    });
    expect(ua.tokens).toHaveLength(1);
    expect(ua.tokens[0]?.hour).toBe("2026-09-30T10:15:00.000Z");

    // replaceAntigravityRows preserves reported conversations untouched.
    const replaced = replaceAntigravityRows({
      tokenRows: [
        {
          costUsd: null,
          hour: "2026-09-30T10:00",
          origin: "user",
          provider: "antigravity",
          model: "gemini-4-neon",
          projectId: "p1",
          title: "P1",
          tokens: 500,
          cacheTokens: 0,
          splitTokens: 0,
          reported: 1,
          promptTokens: null,
          splitCacheTokens: 0,
          outputTokens: 0,
          cacheWriteTokens: 0,
          conversationId: "conv-1",
        },
      ],
      conversations: new Map([
        [
          "conv-1",
          [
            {
              kind: "usage",
              provider: "antigravity",
              timestampMs: Date.parse("2026-09-30T10:05:00.000Z"),
              model: "gemini-4-neon",
              cwd: "/work/p1",
              tokens: {
                inputTokens: 1000,
                cacheReadTokens: 0,
                cacheWrite5mTokens: 0,
                cacheWrite1hTokens: 0,
                outputTokens: 100,
              },
              reportedCostUsd: null,
              fast: false,
              failed: false,
              dedupeKey: "ag:1",
            },
          ],
        ],
      ]),
      window: { from: "2026-09-30T00:00:00.000Z", to: "2026-10-01T00:00:00.000Z" },
      prices: TEST_PRICES,
    });
    expect(replaced.tokenRows).toHaveLength(1);
    expect(replaced.sessionFiles.tokens).toEqual([]);
  });
});
