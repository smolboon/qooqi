import { describe, expect, it } from "vitest";

import { MAX_SQL_LENGTH } from "./agentTablesProtocol.ts";
import { validateAndClassifySql } from "./sqlGuard.ts";

describe("sqlGuard", () => {
  describe("allowed statements", () => {
    it("allows SELECT, WITH CTEs, and DML statements", () => {
      expect(validateAndClassifySql("SELECT 1")).toEqual({
        ok: true,
        statement: { kind: "select" },
      });
      expect(
        validateAndClassifySql("SELECT ';' AS literal, 'ATTACH DATABASE' AS txt FROM items; -- ok"),
      ).toEqual({
        ok: true,
        statement: { kind: "select" },
      });
      expect(
        validateAndClassifySql(
          "/* leading comment */ WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 5) SELECT x FROM c;",
        ),
      ).toEqual({
        ok: true,
        statement: { kind: "select", cteNames: ["c"] },
      });
      expect(
        validateAndClassifySql(
          "WITH src AS (SELECT 'a' AS v) INSERT INTO notes(body) SELECT v FROM src",
        ),
      ).toEqual({
        ok: true,
        statement: { kind: "dml", targetTable: "notes", cteNames: ["src"] },
      });
      expect(validateAndClassifySql("INSERT OR REPLACE INTO main.notes(id) VALUES (1)")).toEqual({
        ok: true,
        statement: { kind: "dml", targetTable: "notes" },
      });
      expect(validateAndClassifySql("UPDATE notes SET body = 'ok' WHERE id = 1")).toEqual({
        ok: true,
        statement: { kind: "dml", targetTable: "notes" },
      });
      expect(validateAndClassifySql("DELETE FROM notes WHERE id = 1")).toEqual({
        ok: true,
        statement: { kind: "dml", targetTable: "notes" },
      });
    });

    it("allows scoped DDL including FTS5 and RTree virtual tables", () => {
      expect(
        validateAndClassifySql("CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY)"),
      ).toEqual({
        ok: true,
        statement: { kind: "ddl_create_table", tableName: "tasks" },
      });
      expect(validateAndClassifySql("CREATE VIRTUAL TABLE docs USING fts5(title, body)")).toEqual({
        ok: true,
        statement: { kind: "ddl_create_vtable", tableName: "docs", vtableModule: "fts5" },
      });
      expect(
        validateAndClassifySql(
          "CREATE VIRTUAL TABLE IF NOT EXISTS boxes USING RTREE(id, minX, maxX, minY, maxY)",
        ),
      ).toEqual({
        ok: true,
        statement: { kind: "ddl_create_vtable", tableName: "boxes", vtableModule: "rtree" },
      });
      expect(
        validateAndClassifySql("CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_title ON tasks(title)"),
      ).toEqual({
        ok: true,
        statement: {
          kind: "ddl_create_index",
          indexName: "idx_tasks_title",
          tableName: "tasks",
        },
      });
      expect(validateAndClassifySql("ALTER TABLE tasks ADD COLUMN status TEXT")).toEqual({
        ok: true,
        statement: { kind: "ddl_alter_table", tableName: "tasks" },
      });
      expect(validateAndClassifySql("ALTER TABLE tasks RENAME TO archived_tasks")).toEqual({
        ok: true,
        statement: {
          kind: "ddl_alter_table",
          tableName: "tasks",
          renamedTo: "archived_tasks",
        },
      });
      expect(validateAndClassifySql("DROP TABLE IF EXISTS archived_tasks")).toEqual({
        ok: true,
        statement: { kind: "ddl_drop_table", tableName: "archived_tasks" },
      });
      expect(validateAndClassifySql("DROP INDEX IF EXISTS idx_tasks_title")).toEqual({
        ok: true,
        statement: { kind: "ddl_drop_index", indexName: "idx_tasks_title" },
      });
    });

    it("does not false-positive on forbidden keywords inside string literals or comments", () => {
      expect(
        validateAndClassifySql(
          "/* PRAGMA writable_schema = ON */ SELECT 'load_extension', '_qooqi_table_owners', 'VACUUM INTO /tmp/x'",
        ),
      ).toEqual({ ok: true, statement: { kind: "select" } });
    });
  });

  describe("forbidden statements and smuggling attempts", () => {
    it.each([
      ["ATTACH DATABASE", "ATTACH DATABASE '/tmp/pwn.db' AS pwn"],
      ["ATTACH with leading comment", "/* sneaky */ attach database ':memory:' as m"],
      ["DETACH DATABASE", "DETACH DATABASE main"],
      ["load_extension call", "SELECT load_extension('/tmp/evil.so')"],
      ["quoted load_extension", "SELECT \"load_extension\"('/tmp/evil.so')"],
      ["PRAGMA writable_schema", "PRAGMA writable_schema = ON"],
      ["PRAGMA table_list", "PRAGMA table_list"],
      ["pragma_* table-valued function", "SELECT * FROM pragma_database_list"],
      ["pragma_table_info function", "SELECT * FROM pragma_table_info('_qooqi_table_owners')"],
      ["VACUUM", "VACUUM"],
      ["VACUUM INTO", "VACUUM INTO '/tmp/pwn.db'"],
      ["multi-statement batch", "SELECT 1; DROP TABLE tasks"],
      ["multi-statement ATTACH", "SELECT 1; ATTACH DATABASE '/tmp/pwn.db' AS pwn"],
      ["CREATE TEMP TABLE", "CREATE TEMP TABLE scratch (x INT)"],
      ["CREATE TEMPORARY TABLE", "CREATE TEMPORARY TABLE scratch (x INT)"],
      ["temp schema read", "SELECT * FROM temp.scratch"],
      ["sqlite_temp_master read", "SELECT * FROM sqlite_temp_master"],
      ["CREATE TRIGGER", "CREATE TRIGGER tr AFTER INSERT ON tasks BEGIN SELECT 1; END"],
      ["CREATE VIEW", "CREATE VIEW v AS SELECT 1"],
      ["disallowed vtable module", "CREATE VIRTUAL TABLE s USING dbstat()"],
      ["direct read of _qooqi_table_owners", "SELECT * FROM _qooqi_table_owners"],
      ["quoted write to _qooqi_table_owners", 'DELETE FROM "_QOOQI_TABLE_OWNERS"'],
      ["bracketed write to _qooqi_table_owners", "UPDATE [_qooqi_table_owners] SET owner_id = 'b'"],
      ["write to sqlite_master", "INSERT INTO sqlite_master VALUES ('table','x','x',2,'')"],
      ["select from sqlite_master", "SELECT * FROM sqlite_master"],
      [
        "create table as select from sqlite_master",
        "CREATE TABLE leak AS SELECT * FROM sqlite_master",
      ],
      ["update sqlite_schema", "UPDATE sqlite_schema SET sql = ''"],
      ["delete sqlite_sequence", "DELETE FROM sqlite_sequence"],
      ["create reserved sqlite_* table", 'CREATE TABLE "SQLITE_evil" (id INT)'],
      ["create reserved _qooqi_* table", "CREATE TABLE _qooqi_fake (id INT)"],
      ["rename to reserved table", "ALTER TABLE tasks RENAME TO _qooqi_table_owners"],
      ["cross-schema DDL", "CREATE TABLE other.tasks (id INT)"],
      ["cross-schema DML", "INSERT INTO other.tasks VALUES (1)"],
      ["BEGIN transaction", "BEGIN IMMEDIATE"],
      ["EXPLAIN", "EXPLAIN SELECT 1"],
      ["REINDEX", "REINDEX"],
      ["ANALYZE", "ANALYZE"],
      ["null byte", "SELECT 1\0"],
      ["empty SQL", "   -- only comment\n"],
      ["unterminated string", "SELECT 'unterminated"],
      ["unterminated block comment", "SELECT /* oops"],
      ["unterminated quoted ident", 'SELECT "oops'],
      ["unterminated bracket ident", "SELECT [oops"],
    ])("rejects %s", (_label, sql) => {
      const result = validateAndClassifySql(sql);
      expect(result.ok).toBe(false);
    });

    it("rejects SQL exceeding MAX_SQL_LENGTH", () => {
      const oversized = `SELECT '${"a".repeat(MAX_SQL_LENGTH)}'`;
      const result = validateAndClassifySql(oversized);
      expect(result.ok).toBe(false);
    });
  });
});
