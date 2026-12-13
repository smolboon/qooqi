import { DatabaseSync } from "node:sqlite";

import { assert, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { afterEach, vi } from "vitest";

import * as SqliteClient from "./NodeSqliteClient.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const layer = it.layer(SqliteClient.layerMemory());

layer("NodeSqliteClient", (it) => {
  it.effect("reads the current columns after a schema change and its rollback", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE changing(label TEXT)`;
      yield* sql`INSERT INTO changing VALUES ('kept')`;
      const read = sql`SELECT * FROM changing`;
      assert.deepEqual(yield* read, [{ label: "kept" }]);
      yield* sql`SAVEPOINT revision`;
      yield* sql`/* upgrade */ ALTER TABLE changing ADD COLUMN detail TEXT`.unprepared;
      assert.deepEqual(yield* read, [{ label: "kept", detail: null }]);
      yield* sql`ROLLBACK TO revision`;
      yield* sql`RELEASE revision`;
      assert.deepEqual(yield* read, [{ label: "kept" }]);
    }).pipe(Effect.provide(SqliteClient.layerMemory())),
  );

  it.effect("reuses a read across row updates and switches back from array results", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE items(label TEXT)`;
      yield* sql`INSERT INTO items VALUES ('first')`;
      const read = sql`SELECT * FROM items`;
      assert.deepEqual(yield* read, [{ label: "first" }]);
      yield* sql`UPDATE items SET label = 'second'`;
      assert.deepEqual(yield* read.values, [["second"]]);
      assert.deepEqual(yield* read, [{ label: "second" }]);
    }),
  );

  it.effect("runs prepared queries and returns positional values", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`CREATE TABLE entries(id INTEGER PRIMARY KEY, name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries(name) VALUES (${"alpha"}), (${"beta"})`;

      const rows = yield* sql<{ readonly id: number; readonly name: string }>`
      SELECT id, name FROM entries ORDER BY id
    `;
      assert.equal(rows.length, 2);
      assert.equal(rows[0]?.name, "alpha");
      assert.equal(rows[1]?.name, "beta");

      const values = yield* sql`SELECT id, name FROM entries ORDER BY id`.values;
      assert.equal(values.length, 2);
      assert.equal(values[0]?.[1], "alpha");
      assert.equal(values[1]?.[1], "beta");
    }),
  );

  it.effect(
    "retries transient SQLITE_CANTOPEN (code 14) failures on prepare and write execution",
    () =>
      Effect.gen(function* () {
        const originalPrepare = DatabaseSync.prototype.prepare;
        let prepareFailuresRemaining = 1;
        let runFailuresRemaining = 2;

        vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
          this: DatabaseSync,
          query: string,
        ) {
          if (query.includes("INSERT INTO cantopen_probe") && prepareFailuresRemaining > 0) {
            prepareFailuresRemaining -= 1;
            throw Object.assign(new Error("unable to open database file"), {
              code: "ERR_SQLITE_ERROR",
              errcode: 14,
              errstr: "unable to open database file",
            });
          }
          const statement = originalPrepare.call(this, query);
          if (query.includes("INSERT INTO cantopen_probe")) {
            const originalRun = statement.run.bind(statement);
            statement.run = ((...args: Parameters<typeof statement.run>) => {
              if (runFailuresRemaining > 0) {
                runFailuresRemaining -= 1;
                throw Object.assign(new Error("unable to open a temporary database file"), {
                  code: "ERR_SQLITE_ERROR",
                  errcode: 270, // SQLITE_CANTOPEN_NOTEMPDIR (14 | 256)
                });
              }
              return originalRun(...args);
            }) as typeof statement.run;
          }
          return statement;
        });

        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE cantopen_probe(value TEXT NOT NULL)`;
        yield* sql`INSERT INTO cantopen_probe(value) VALUES (${"recovered"})`;

        const rows = yield* sql<{ readonly value: string }>`SELECT value FROM cantopen_probe`;
        assert.deepEqual(rows, [{ value: "recovered" }]);
        assert.equal(prepareFailuresRemaining, 0);
        assert.equal(runFailuresRemaining, 0);
      }).pipe(Effect.provide(SqliteClient.layerMemory({ transientRetryDelaysMs: [0, 0, 0] }))),
  );

  it.effect(
    "does not retry an isolated statement when an error rolls back an active transaction",
    () =>
      Effect.gen(function* () {
        const originalPrepare = DatabaseSync.prototype.prepare;
        let injectedCalls = 0;

        vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
          this: DatabaseSync,
          query: string,
        ) {
          const statement = originalPrepare.call(this, query);
          if (query.includes("INSERT INTO tx_abort_probe")) {
            statement.run = (() => {
              injectedCalls += 1;
              // Simulate SQLite implicitly aborting the open transaction on SQLITE_FULL/SQLITE_IOERR.
              this.exec("ROLLBACK");
              throw Object.assign(new Error("database or disk is full"), {
                code: "ERR_SQLITE_ERROR",
                errcode: 13,
              });
            }) as typeof statement.run;
          }
          return statement;
        });

        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE tx_abort_probe(value TEXT NOT NULL)`;
        yield* sql`BEGIN IMMEDIATE`;
        const result = yield* sql`INSERT INTO tx_abort_probe(value) VALUES ('lost')`.pipe(
          Effect.result,
        );
        assert.isTrue(Result.isFailure(result));
        assert.equal(injectedCalls, 1);
      }).pipe(Effect.provide(SqliteClient.layerMemory({ transientRetryDelaysMs: [0, 0, 0] }))),
  );
});
