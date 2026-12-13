import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Exit, Layer, Scope } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ServerConfig } from "../config.ts";
import { clearRegisteredSecrets, registerSecretValue } from "../secrets/runtimeSecretRedaction.ts";
import {
  AGENT_TABLES_DIR_NAME,
  AgentTablesError,
  MAX_BYTES_PER_PAGE,
  MAX_ROWS_PER_PAGE,
  SQLITE_BUSY_TIMEOUT_MS,
  SQLITE_MAX_PAGE_COUNT,
} from "./agentTablesSchema.ts";
import { SandboxedScopeDatabase } from "./agentTablesWorker.ts";
import {
  AgentTablesServiceLive,
  makeAgentTablesServiceLayer,
} from "./Layers/AgentTablesService.ts";
import { AgentTablesService } from "./Services/AgentTablesService.ts";

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function runWithService<A, E = unknown>(
  qooqiHome: string,
  program: (service: AgentTablesService["Service"]) => Effect.Effect<A, E>,
  options: { readonly enabled?: boolean; readonly defaultTimeoutMs?: number } = {},
): Promise<A> {
  const layer = makeAgentTablesServiceLayer({
    qooqiHome,
    enabled: options.enabled ?? true,
    ...(options.defaultTimeoutMs !== undefined
      ? { defaultTimeoutMs: options.defaultTimeoutMs }
      : {}),
  });
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* AgentTablesService;
        return yield* program(service);
      }).pipe(Effect.provide(layer)),
    ),
  );
}

async function runExpectingError(
  qooqiHome: string,
  program: (service: AgentTablesService["Service"]) => Effect.Effect<unknown, AgentTablesError>,
  options: { readonly enabled?: boolean; readonly defaultTimeoutMs?: number } = {},
): Promise<AgentTablesError> {
  const layer = makeAgentTablesServiceLayer({
    qooqiHome,
    enabled: options.enabled ?? true,
    ...(options.defaultTimeoutMs !== undefined
      ? { defaultTimeoutMs: options.defaultTimeoutMs }
      : {}),
  });
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* AgentTablesService;
        return yield* Effect.flip(program(service));
      }).pipe(Effect.provide(layer)),
    ),
  );
}

describe("AgentTablesService", () => {
  let tempHome: string;

  beforeEach(async () => {
    clearRegisteredSecrets();
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-agent-tables-test-"));
  });

  afterEach(async () => {
    clearRegisteredSecrets();
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  it("supports full CRUD, CTEs, DDL, metadata introspection, and isolates DB files with 0600/0700 perms without touching state.sqlite", async () => {
    const userdataDir = path.join(tempHome, "userdata");
    await fs.mkdir(userdataDir, { recursive: true });
    const mainDbSentinelPath = path.join(userdataDir, "state.sqlite");
    const sentinelPayload = "MAIN-QOOQI-DB-MUST-NEVER-BE-TOUCHED";
    await fs.writeFile(mainDbSentinelPath, sentinelPayload, "utf8");

    const result = await runWithService(tempHome, (service) =>
      Effect.gen(function* () {
        yield* service.query({
          scopeId: "project_alpha",
          ownerId: "agent_a",
          sql: "CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, score INTEGER DEFAULT 0)",
        });

        const ins1 = yield* service.query({
          scopeId: "project_alpha",
          ownerId: "agent_a",
          sql: "INSERT INTO items (title, score) VALUES (?, ?)",
          params: ["first", 10],
        });
        expect(ins1.changes).toBe(1);
        expect(ins1.lastInsertRowid).toBe(1);

        const ins2 = yield* service.query({
          scopeId: "project_alpha",
          ownerId: "agent_a",
          sql: "INSERT INTO items (title, score) VALUES (:title, :score) RETURNING id, title",
          params: { title: "second", score: 25 },
        });
        expect(ins2.rows).toEqual([{ id: 2, title: "second" }]);

        yield* service.query({
          scopeId: "project_alpha",
          ownerId: "agent_a",
          sql: "CREATE INDEX idx_items_score ON items(score)",
        });
        yield* service.query({
          scopeId: "project_alpha",
          ownerId: "agent_a",
          sql: "ALTER TABLE items ADD COLUMN tag TEXT DEFAULT 'general'",
        });
        yield* service.query({
          scopeId: "project_alpha",
          ownerId: "agent_a",
          sql: "UPDATE items SET tag = ? WHERE id = ?",
          params: ["priority", 2],
        });

        const cte = yield* service.query({
          scopeId: "project_alpha",
          ownerId: "agent_a",
          sql: "WITH ranked AS (SELECT id, title, score, tag FROM items WHERE score >= ?) SELECT title, tag FROM ranked ORDER BY score DESC",
          params: [10],
        });

        const tables = yield* service.listTables({
          scopeId: "project_alpha",
          ownerId: "agent_a",
        });
        const described = yield* service.describeTable({
          scopeId: "project_alpha",
          ownerId: "agent_a",
          tableName: "items",
        });

        yield* service.query({
          scopeId: "project_alpha",
          ownerId: "agent_a",
          sql: "ALTER TABLE items RENAME TO items_v2",
        });
        yield* service.query({
          scopeId: "project_alpha",
          ownerId: "agent_a",
          sql: "DROP INDEX idx_items_score",
        });
        yield* service.query({
          scopeId: "project_alpha",
          ownerId: "agent_a",
          sql: "DELETE FROM items_v2 WHERE id = 1",
        });
        const remaining = yield* service.query({
          scopeId: "project_alpha",
          ownerId: "agent_a",
          sql: "SELECT id, title FROM items_v2",
        });
        yield* service.query({
          scopeId: "project_alpha",
          ownerId: "agent_a",
          sql: "DROP TABLE items_v2",
        });
        const tablesAfterDrop = yield* service.listTables({
          scopeId: "project_alpha",
          ownerId: "agent_a",
        });

        return { cte, tables, described, remaining, tablesAfterDrop };
      }),
    );

    expect(result.cte.rows).toEqual([
      { title: "second", tag: "priority" },
      { title: "first", tag: "general" },
    ]);
    expect(result.tables).toHaveLength(1);
    expect(result.tables[0]?.name).toBe("items");
    expect(result.tables[0]?.ownerId).toBe("agent_a");
    expect(result.tables[0]?.access).toBe("owner");
    expect(result.described.columns.map((c) => c.name)).toEqual(["id", "title", "score", "tag"]);
    expect(result.remaining.rows).toEqual([{ id: 2, title: "second" }]);
    expect(result.tablesAfterDrop).toEqual([]);

    // Verify file isolation & permissions.
    const agentTablesDir = path.join(userdataDir, AGENT_TABLES_DIR_NAME);
    const dbFile = path.join(agentTablesDir, "project_alpha.db");
    const dirStat = await fs.stat(agentTablesDir);
    const fileStat = await fs.stat(dbFile);
    if (process.platform !== "win32") {
      expect(dirStat.mode & 0o777).toBe(0o700);
      expect(fileStat.mode & 0o777).toBe(0o600);
    }

    // Verify main state.sqlite was completely untouched.
    expect(await fs.readFile(mainDbSentinelPath, "utf8")).toBe(sentinelPayload);
  });

  it("supports FTS5 full-text search and RTree virtual tables", async () => {
    const result = await runWithService(tempHome, (service) =>
      Effect.gen(function* () {
        yield* service.query({
          scopeId: "search_scope",
          ownerId: "mate_search",
          sql: "CREATE VIRTUAL TABLE docs USING fts5(title, body)",
        });
        yield* service.query({
          scopeId: "search_scope",
          ownerId: "mate_search",
          sql: "INSERT INTO docs(title, body) VALUES (?, ?), (?, ?)",
          params: [
            "SQLite Sandbox",
            "Isolated out-of-process worker with authorizer",
            "Release Notes",
            "Staged rollout health gate for remote channel",
          ],
        });
        const ftsHits = yield* service.query({
          scopeId: "search_scope",
          ownerId: "mate_search",
          sql: "SELECT title, snippet(docs, 1, '[', ']', '...', 8) AS excerpt FROM docs WHERE docs MATCH ?",
          params: ["authorizer"],
        });

        yield* service.query({
          scopeId: "search_scope",
          ownerId: "mate_search",
          sql: "CREATE VIRTUAL TABLE boxes USING rtree(id, minX, maxX, minY, maxY)",
        });
        yield* service.query({
          scopeId: "search_scope",
          ownerId: "mate_search",
          sql: "INSERT INTO boxes VALUES (1, 0, 10, 0, 10), (2, 50, 60, 50, 60)",
        });
        const rtreeHits = yield* service.query({
          scopeId: "search_scope",
          ownerId: "mate_search",
          sql: "SELECT id FROM boxes WHERE maxX >= ? AND minX <= ?",
          params: [5, 15],
        });

        const tables = yield* service.listTables({
          scopeId: "search_scope",
          ownerId: "mate_search",
        });

        yield* service.query({
          scopeId: "search_scope",
          ownerId: "mate_search",
          sql: "DROP TABLE docs",
        });
        yield* service.query({
          scopeId: "search_scope",
          ownerId: "mate_search",
          sql: "DROP TABLE boxes",
        });

        return { ftsHits, rtreeHits, tables };
      }),
    );

    expect(result.ftsHits.rows).toHaveLength(1);
    expect(result.ftsHits.rows[0]?.title).toBe("SQLite Sandbox");
    expect(String(result.ftsHits.rows[0]?.excerpt)).toContain("[authorizer]");
    expect(result.rtreeHits.rows).toEqual([{ id: 1 }]);
    expect(result.tables.map((t) => [t.name, t.type, t.vtableModule])).toEqual([
      ["boxes", "vtable", "rtree"],
      ["docs", "vtable", "fts5"],
    ]);
  });

  it("enforces bounded pagination (<= 500 rows and <= 32 KiB serialized JSON)", async () => {
    const result = await runWithService(tempHome, (service) =>
      Effect.gen(function* () {
        // 1. Row-count cap (650 rows, even when caller requests maxRows: 2000)
        yield* service.query({
          scopeId: "page_scope",
          ownerId: "agent_p",
          sql: "CREATE TABLE nums (n INTEGER PRIMARY KEY)",
        });
        yield* service.query({
          scopeId: "page_scope",
          ownerId: "agent_p",
          sql: "WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < 650) INSERT INTO nums(n) SELECT x FROM seq",
        });

        const page1 = yield* service.query({
          scopeId: "page_scope",
          ownerId: "agent_p",
          sql: "SELECT n FROM nums ORDER BY n",
          maxRows: 2_000,
        });
        const page2 = yield* service.query({
          scopeId: "page_scope",
          ownerId: "agent_p",
          sql: "SELECT n FROM nums ORDER BY n",
          offset: page1.nextOffset,
        });

        // 2. Byte-size cap (60 rows of ~1 KiB each -> must stop <= 32 KiB)
        yield* service.query({
          scopeId: "page_scope",
          ownerId: "agent_p",
          sql: "CREATE TABLE blobs (id INTEGER PRIMARY KEY, payload TEXT)",
        });
        const chunk1k = "x".repeat(1_000);
        yield* service.query({
          scopeId: "page_scope",
          ownerId: "agent_p",
          sql: "WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < 60) INSERT INTO blobs(id, payload) SELECT x, ? FROM seq",
          params: [chunk1k],
        });

        const byteCapped = yield* service.query({
          scopeId: "page_scope",
          ownerId: "agent_p",
          sql: "SELECT id, payload FROM blobs ORDER BY id",
          maxBytes: 1_000_000, // Clamped internally to 32 KiB!
        });

        // 3. Single oversized row (> 32 KiB) must never exceed the 32 KiB cap
        yield* service.query({
          scopeId: "page_scope",
          ownerId: "agent_p",
          sql: "CREATE TABLE giant (payload TEXT)",
        });
        yield* service.query({
          scopeId: "page_scope",
          ownerId: "agent_p",
          sql: "INSERT INTO giant(payload) VALUES (?)",
          params: ["z".repeat(40_000)],
        });
        const giantPage = yield* service.query({
          scopeId: "page_scope",
          ownerId: "agent_p",
          sql: "SELECT payload FROM giant",
        });

        return { page1, page2, byteCapped, giantPage };
      }),
    );

    expect(result.page1.rowCount).toBe(MAX_ROWS_PER_PAGE);
    expect(result.page1.truncated).toBe(true);
    expect(result.page1.truncationReason).toBe("max_rows");
    expect(result.page1.nextOffset).toBe(500);
    expect(result.page2.rowCount).toBe(150);
    expect(result.page2.truncated).toBe(false);
    expect(result.page2.rows[0]).toEqual({ n: 501 });

    expect(result.byteCapped.truncated).toBe(true);
    expect(result.byteCapped.truncationReason).toBe("max_bytes");
    expect(result.byteCapped.bytes).toBeLessThanOrEqual(MAX_BYTES_PER_PAGE);
    expect(Buffer.byteLength(JSON.stringify(result.byteCapped.rows), "utf8")).toBeLessThanOrEqual(
      MAX_BYTES_PER_PAGE,
    );
    expect(result.byteCapped.rowCount).toBeGreaterThan(0);
    expect(result.byteCapped.rowCount).toBeLessThan(60);

    expect(result.giantPage.rows).toEqual([]);
    expect(result.giantPage.truncated).toBe(true);
    expect(result.giantPage.truncationReason).toBe("max_bytes");
    expect(result.giantPage.bytes).toBeLessThanOrEqual(MAX_BYTES_PER_PAGE);
  });

  it("enforces per-owner DDL/DML/read isolation and explicit table sharing", async () => {
    await runWithService(tempHome, (service) =>
      Effect.gen(function* () {
        yield* service.query({
          scopeId: "shared_scope",
          ownerId: "mate_a",
          sql: "CREATE TABLE ledger (id INTEGER PRIMARY KEY, entry TEXT)",
        });
        yield* service.query({
          scopeId: "shared_scope",
          ownerId: "mate_a",
          sql: "INSERT INTO ledger VALUES (1, 'private-entry')",
        });
        yield* service.query({
          scopeId: "shared_scope",
          ownerId: "mate_a",
          sql: "CREATE INDEX idx_ledger_entry ON ledger(entry)",
        });

        // Mate B sees no tables and is denied every operation on Mate A's table.
        expect(yield* service.listTables({ scopeId: "shared_scope", ownerId: "mate_b" })).toEqual(
          [],
        );

        for (const sql of [
          "SELECT * FROM ledger",
          "SELECT count(*) FROM ledger",
          "INSERT INTO ledger VALUES (2, 'hijack')",
          "UPDATE ledger SET entry = 'hijack'",
          "DELETE FROM ledger",
          "ALTER TABLE ledger ADD COLUMN extra TEXT",
          "ALTER TABLE ledger RENAME TO stolen",
          "DROP TABLE ledger",
          "CREATE INDEX idx_evil ON ledger(id)",
          "DROP INDEX idx_ledger_entry",
          "CREATE TABLE IF NOT EXISTS ledger (id INT)",
          "CREATE TABLE stolen_copy AS SELECT * FROM ledger",
        ]) {
          const err = yield* Effect.flip(
            service.query({ scopeId: "shared_scope", ownerId: "mate_b", sql }),
          );
          expect(err.code).toBe("PERMISSION_DENIED");
        }

        // Mate B cannot use external-content FTS5 to exfiltrate Mate A's table.
        yield* service.query({
          scopeId: "shared_scope",
          ownerId: "mate_b",
          sql: "CREATE VIRTUAL TABLE exfil USING fts5(entry, content='ledger')",
        });
        const ftsExfilErr = yield* Effect.flip(
          service.query({
            scopeId: "shared_scope",
            ownerId: "mate_b",
            sql: "INSERT INTO exfil(exfil) VALUES('rebuild')",
          }),
        );
        expect(ftsExfilErr.code).toBe("PERMISSION_DENIED");

        // Mate B cannot share Mate A's table.
        const unauthorizedShare = yield* Effect.flip(
          service.shareTable({
            scopeId: "shared_scope",
            ownerId: "mate_b",
            tableName: "ledger",
            targetOwnerId: "mate_b",
            access: "admin",
          }),
        );
        expect(unauthorizedShare.code).toBe("PERMISSION_DENIED");

        // Mate A explicitly shares read access with Mate B.
        yield* service.shareTable({
          scopeId: "shared_scope",
          ownerId: "mate_a",
          tableName: "ledger",
          targetOwnerId: "mate_b",
          access: "read",
        });

        const readResult = yield* service.query({
          scopeId: "shared_scope",
          ownerId: "mate_b",
          sql: "SELECT entry FROM ledger",
        });
        expect(readResult.rows).toEqual([{ entry: "private-entry" }]);

        // Read share still denies writes and DDL.
        const writeDenied = yield* Effect.flip(
          service.query({
            scopeId: "shared_scope",
            ownerId: "mate_b",
            sql: "INSERT INTO ledger VALUES (2, 'nope')",
          }),
        );
        expect(writeDenied.code).toBe("PERMISSION_DENIED");

        // Upgrade to write: DML works, DDL still denied.
        yield* service.shareTable({
          scopeId: "shared_scope",
          ownerId: "mate_a",
          tableName: "ledger",
          targetOwnerId: "mate_b",
          access: "write",
        });
        yield* service.query({
          scopeId: "shared_scope",
          ownerId: "mate_b",
          sql: "INSERT INTO ledger VALUES (2, 'shared-write')",
        });
        const ddlStillDenied = yield* Effect.flip(
          service.query({
            scopeId: "shared_scope",
            ownerId: "mate_b",
            sql: "DROP TABLE ledger",
          }),
        );
        expect(ddlStillDenied.code).toBe("PERMISSION_DENIED");

        // Upgrade to admin: ALTER now allowed.
        yield* service.shareTable({
          scopeId: "shared_scope",
          ownerId: "mate_a",
          tableName: "ledger",
          targetOwnerId: "mate_b",
          access: "admin",
        });
        yield* service.query({
          scopeId: "shared_scope",
          ownerId: "mate_b",
          sql: "ALTER TABLE ledger ADD COLUMN note TEXT",
        });

        // Unshare revokes access immediately.
        yield* service.unshareTable({
          scopeId: "shared_scope",
          ownerId: "mate_a",
          tableName: "ledger",
          targetOwnerId: "mate_b",
        });
        const revoked = yield* Effect.flip(
          service.query({
            scopeId: "shared_scope",
            ownerId: "mate_b",
            sql: "SELECT * FROM ledger",
          }),
        );
        expect(revoked.code).toBe("PERMISSION_DENIED");
      }),
    );
  });

  it("redacts registered runtime secrets and static secret patterns in query results", async () => {
    const dynamicSecret = "qooqi_live_runtime_secret_778899";
    registerSecretValue(dynamicSecret);

    const rows = await runWithService(tempHome, (service) =>
      Effect.gen(function* () {
        yield* service.query({
          scopeId: "redact_scope",
          ownerId: "agent_r",
          sql: "CREATE TABLE logs (id INTEGER PRIMARY KEY, msg TEXT, raw BLOB)",
        });
        yield* service.query({
          scopeId: "redact_scope",
          ownerId: "agent_r",
          sql: "INSERT INTO logs(msg, raw) VALUES (?, CAST(? AS BLOB))",
          params: [
            `dyn=${dynamicSecret} api=sk-proj-abcdefghijklmnop123456 gh=ghp_1234567890abcdefghijklmnop aws=AKIAIOSFODNN7EXAMPLE`,
            `Bearer ${dynamicSecret}`,
          ],
        });
        return yield* service.query({
          scopeId: "redact_scope",
          ownerId: "agent_r",
          sql: "SELECT msg, raw FROM logs",
        });
      }),
    );

    const msg = String(rows.rows[0]?.msg ?? "");
    expect(msg).not.toContain(dynamicSecret);
    expect(msg).not.toContain("sk-proj-");
    expect(msg).not.toContain("ghp_");
    expect(msg).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(msg).toBe("dyn=[redacted] api=[redacted] gh=[redacted] aws=[redacted]");

    const rawBlob = rows.rows[0]?.raw as {
      readonly __encoding: string;
      readonly data: string;
      readonly redacted?: boolean;
    };
    expect(rawBlob.redacted).toBe(true);
    expect(Buffer.from(rawBlob.data, "base64").toString("utf8")).toBe("Bearer [redacted]");
  });

  it("blocks adversarial SQL attacks (ATTACH, load_extension, PRAGMA, VACUUM INTO, _qooqi_table_owners, sqlite_master, TEMP)", async () => {
    const vacuumTarget = path.join(tempHome, "pwn.db");

    await runWithService(tempHome, (service) =>
      Effect.gen(function* () {
        // Seed a valid table so the DB exists and is open.
        yield* service.query({
          scopeId: "sec_scope",
          ownerId: "attacker",
          sql: "CREATE TABLE benign (id INT)",
        });

        const attacks: readonly string[] = [
          `ATTACH DATABASE '${vacuumTarget}' AS pwn`,
          "ATTACH DATABASE ':memory:' AS mem",
          "DETACH DATABASE main",
          "SELECT load_extension('/tmp/nonexistent.so')",
          "PRAGMA writable_schema = ON",
          "PRAGMA table_list",
          "SELECT * FROM pragma_database_list",
          `VACUUM INTO '${vacuumTarget}'`,
          "INSERT INTO _qooqi_table_owners (table_name, owner_id, created_at, updated_at) VALUES ('x', 'attacker', '0', '0')",
          "UPDATE _qooqi_table_owners SET owner_id = 'attacker'",
          "DELETE FROM _qooqi_table_owners",
          "DROP TABLE _qooqi_table_owners",
          "ALTER TABLE _qooqi_table_owners ADD COLUMN hacked INT",
          "SELECT * FROM _qooqi_table_owners",
          "INSERT INTO sqlite_master(type, name, tbl_name, rootpage, sql) VALUES ('table', 'pwn', 'pwn', 2, 'CREATE TABLE pwn(x)')",
          "UPDATE sqlite_master SET sql = ''",
          "DELETE FROM sqlite_master",
          "SELECT * FROM sqlite_master",
          "CREATE TABLE leak_catalog AS SELECT * FROM sqlite_master",
          "CREATE TEMP TABLE temp_leak (x INT)",
          "SELECT * FROM sqlite_temp_master",
          "SELECT 1; DROP TABLE benign",
        ];

        for (const sql of attacks) {
          const err = yield* Effect.flip(
            service.query({ scopeId: "sec_scope", ownerId: "attacker", sql }),
          );
          expect(err.code).toBe("SQL_NOT_ALLOWED");
        }
      }),
    );

    // Confirm VACUUM INTO never created any external file.
    await expect(fs.stat(vacuumTarget)).rejects.toThrow();
  });

  it("rejects path traversal scopeIds and symlink escapes without touching state.sqlite", async () => {
    const userdataDir = path.join(tempHome, "userdata");
    const agentTablesDir = path.join(userdataDir, AGENT_TABLES_DIR_NAME);
    await fs.mkdir(agentTablesDir, { recursive: true });
    const mainDbPath = path.join(userdataDir, "state.sqlite");
    await fs.writeFile(mainDbPath, "SAFE-MAIN-DB", "utf8");

    for (const badScope of [
      "../state",
      "../state.sqlite",
      "../../etc/passwd",
      "a/b",
      "a\\b",
      "foo\0bar",
      "..",
      ".",
      "",
      "-starts-with-dash",
      "a".repeat(65),
    ]) {
      const err = await runExpectingError(tempHome, (service) =>
        service.query({
          scopeId: badScope,
          ownerId: "agent_a",
          sql: "SELECT 1",
        }),
      );
      expect(err.code).toBe("INVALID_SCOPE_ID");
    }

    // Symlink escape attempt pointing into state.sqlite must be rejected.
    const symlinkPath = path.join(agentTablesDir, "symlink_escape.db");
    await fs.symlink(mainDbPath, symlinkPath);
    const symlinkErr = await runExpectingError(tempHome, (service) =>
      service.query({
        scopeId: "symlink_escape",
        ownerId: "agent_a",
        sql: "SELECT 1",
      }),
    );
    expect(symlinkErr.code).toBe("PATH_CONTAINMENT_VIOLATION");
    expect(await fs.readFile(mainDbPath, "utf8")).toBe("SAFE-MAIN-DB");
  });

  it("forcibly kills worker on infinite recursive CTE DoS timeout and cleanly respawns for the next query", async () => {
    const outcome = await runWithService(
      tempHome,
      (service) =>
        Effect.gen(function* () {
          yield* service.query({
            scopeId: "dos_scope",
            ownerId: "agent_dos",
            sql: "CREATE TABLE survivors (id INTEGER PRIMARY KEY, label TEXT)",
          });
          yield* service.query({
            scopeId: "dos_scope",
            ownerId: "agent_dos",
            sql: "INSERT INTO survivors VALUES (1, 'alive')",
          });

          const initialPid = yield* service.getWorkerPid("dos_scope");
          expect(initialPid).not.toBeNull();
          expect(isPidAlive(initialPid!)).toBe(true);

          const startedAt = Date.now();
          const timeoutErr = yield* Effect.flip(
            service.query({
              scopeId: "dos_scope",
              ownerId: "agent_dos",
              sql: "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt) SELECT count(*) FROM cnt",
              timeoutMs: 250,
            }),
          );
          const elapsedMs = Date.now() - startedAt;

          // Old worker MUST already be dead & reaped when QUERY_TIMEOUT returns.
          const oldAliveAfterTimeout = isPidAlive(initialPid!);

          // Very next query on the same scope respawns a fresh worker and succeeds.
          const recovered = yield* service.query({
            scopeId: "dos_scope",
            ownerId: "agent_dos",
            sql: "SELECT id, label FROM survivors",
          });
          const respawnedPid = yield* service.getWorkerPid("dos_scope");

          return {
            initialPid: initialPid!,
            respawnedPid: respawnedPid!,
            timeoutErr,
            elapsedMs,
            oldAliveAfterTimeout,
            recovered,
          };
        }),
      { defaultTimeoutMs: 5_000 },
    );

    expect(outcome.timeoutErr.code).toBe("QUERY_TIMEOUT");
    expect(outcome.elapsedMs).toBeLessThan(3_000);
    expect(outcome.oldAliveAfterTimeout).toBe(false);
    expect(outcome.respawnedPid).toBeGreaterThan(0);
    expect(outcome.respawnedPid).not.toBe(outcome.initialPid);
    expect(outcome.recovered.rows).toEqual([{ id: 1, label: "alive" }]);
  });

  it("tears down all spawned worker processes cleanly when its Effect Scope closes", async () => {
    const scope = await Effect.runPromise(Scope.make());
    const layer = makeAgentTablesServiceLayer({ qooqiHome: tempHome, enabled: true });

    const { pidA, pidB } = await Effect.runPromise(
      Effect.gen(function* () {
        const services = yield* Layer.buildWithScope(layer, scope);
        const service = services.mapUnsafe.get(
          AgentTablesService.key,
        ) as AgentTablesService["Service"];

        yield* service.query({ scopeId: "scope_a", ownerId: "owner_1", sql: "SELECT 1" });
        yield* service.query({ scopeId: "scope_b", ownerId: "owner_1", sql: "SELECT 2" });

        const pidA = yield* service.getWorkerPid("scope_a");
        const pidB = yield* service.getWorkerPid("scope_b");
        expect(pidA).not.toBeNull();
        expect(pidB).not.toBeNull();
        expect(isPidAlive(pidA!)).toBe(true);
        expect(isPidAlive(pidB!)).toBe(true);
        return { pidA: pidA!, pidB: pidB! };
      }),
    );

    await Effect.runPromise(Scope.close(scope, Exit.void));

    expect(isPidAlive(pidA)).toBe(false);
    expect(isPidAlive(pidB)).toBe(false);
  });

  it("refuses all operations without spawning workers or creating files when beta feature is disabled", async () => {
    const err = await runExpectingError(
      tempHome,
      (service) =>
        service.query({
          scopeId: "gated_scope",
          ownerId: "agent_a",
          sql: "SELECT 1",
        }),
      { enabled: false },
    );
    expect(err.code).toBe("FEATURE_DISABLED");
    await expect(fs.stat(path.join(tempHome, "userdata", AGENT_TABLES_DIR_NAME))).rejects.toThrow();
  });

  it("enforces SQLite C-level authorizer & PRAGMA hardening directly inside SandboxedScopeDatabase", async () => {
    const rootDir = path.join(tempHome, "userdata", AGENT_TABLES_DIR_NAME);
    const db = await SandboxedScopeDatabase.open(rootDir, "direct_check");
    try {
      expect(db.inspectSecurityPragmas()).toEqual({
        trustedSchema: 0,
        maxPageCount: SQLITE_MAX_PAGE_COUNT,
        busyTimeout: SQLITE_BUSY_TIMEOUT_MS,
        foreignKeys: 1,
      });

      await db.executeQuery({
        ownerId: "alice",
        sql: "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)",
        maxRows: 500,
        maxBytes: 32_768,
        offset: 0,
      });
      await expect(
        db.executeQuery({
          ownerId: "bob",
          sql: "SELECT * FROM items",
          maxRows: 500,
          maxBytes: 32_768,
          offset: 0,
        }),
      ).rejects.toThrow(/does not have read access/i);
      await expect(
        db.executeQuery({
          ownerId: "alice",
          sql: "SELECT * FROM sqlite_master",
          maxRows: 500,
          maxBytes: 32_768,
          offset: 0,
        }),
      ).rejects.toThrow(/forbidden/i);
    } finally {
      db.close();
    }
  });

  it("evicts idle workers cleanly under maxWorkers cap and respawns without data loss", async () => {
    const layer = makeAgentTablesServiceLayer({
      qooqiHome: tempHome,
      enabled: true,
      maxWorkers: 2,
    });
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* AgentTablesService;
          yield* service.query({
            scopeId: "lru_1",
            ownerId: "owner_a",
            sql: "CREATE TABLE t (v TEXT)",
          });
          yield* service.query({
            scopeId: "lru_1",
            ownerId: "owner_a",
            sql: "INSERT INTO t VALUES ('persisted')",
          });
          const pid1 = yield* service.getWorkerPid("lru_1");
          yield* service.query({ scopeId: "lru_2", ownerId: "owner_a", sql: "SELECT 2" });
          yield* service.query({ scopeId: "lru_3", ownerId: "owner_a", sql: "SELECT 3" });

          const pid1AliveAfterEviction = isPidAlive(pid1!);
          const afterEvictPid = yield* service.getWorkerPid("lru_1");
          const reloaded = yield* service.query({
            scopeId: "lru_1",
            ownerId: "owner_a",
            sql: "SELECT v FROM t",
          });
          return { pid1AliveAfterEviction, afterEvictPid, reloaded };
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(result.pid1AliveAfterEviction).toBe(false);
    expect(result.afterEvictPid).toBeNull();
    expect(result.reloaded.rows).toEqual([{ v: "persisted" }]);
  });

  it("wires cleanly with ServerConfig.layerTest via AgentTablesServiceLive without touching state.sqlite", async () => {
    const serverConfigLayer = ServerConfig.layerTest(
      path.join(tempHome, "workspace"),
      tempHome,
    ).pipe(Layer.provide(NodeServices.layer));
    const liveLayer = AgentTablesServiceLive.pipe(Layer.provide(serverConfigLayer));

    const { rootDir, dbPath, rows } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const config = yield* ServerConfig;
          const service = yield* AgentTablesService;
          yield* service.query({
            scopeId: "wired_scope",
            ownerId: "agent_live",
            sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)",
          });
          yield* service.query({
            scopeId: "wired_scope",
            ownerId: "agent_live",
            sql: "INSERT INTO notes(body) VALUES (?)",
            params: ["hello from live layer"],
          });
          const queryRes = yield* service.query({
            scopeId: "wired_scope",
            ownerId: "agent_live",
            sql: "SELECT body FROM notes",
          });
          return { rootDir: service.rootDir, dbPath: config.dbPath, rows: queryRes.rows };
        }).pipe(Effect.provide(Layer.mergeAll(serverConfigLayer, liveLayer))),
      ),
    );

    expect(rootDir).toBe(path.join(tempHome, "userdata", AGENT_TABLES_DIR_NAME));
    expect(rows).toEqual([{ body: "hello from live layer" }]);
    // state.sqlite created empty by preparePrivateServerPaths must remain 0 bytes (never opened/migrated).
    const mainDbStat = await fs.stat(dbPath);
    expect(mainDbStat.size).toBe(0);
  });
});
