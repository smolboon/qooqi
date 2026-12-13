// FILE: 158_OrchestrationEventCompactionIndex.ts
// Purpose: Add a minimal, strictly additive partial composite index on
//          `orchestration_events` for bounded, indexed compaction of bulky
//          `thread.activity-appended` payloads.
//
//          Why a partial index instead of a full `(event_type, sequence)` index:
//          Migration 087 dropped unused full indexes on `orchestration_events`
//          because full-table indexes add ~40+ MiB and write overhead on every
//          append. Scoping the index to `event_type = 'thread.activity-appended'`
//          AND `length(payload_json) >= 4096` keeps hot streaming appends
//          (`thread.message-sent`, small activities) completely off the index,
//          avoids JSON parsing during INSERT/UPDATE, and automatically removes
//          rows from the index as soon as in-place compaction shrinks them.
//
//          Strictly additive, idempotent, replay-safe, and safe to ignore on
//          Stable flavors.
// Layer: Persistence migration

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orch_events_activity_compaction
    ON orchestration_events(event_type, sequence)
    WHERE event_type = 'thread.activity-appended'
      AND length(payload_json) >= 4096
  `;
});
