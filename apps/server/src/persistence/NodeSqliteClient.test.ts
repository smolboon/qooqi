import { DatabaseSync } from "node:sqlite";

import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Layer, Result, Scope, Tracer } from "effect";
import * as Reactivity from "effect/unstable/reactivity/Reactivity";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Statement from "effect/unstable/sql/Statement";
import { afterEach, vi } from "vitest";

import * as SqliteClient from "./NodeSqliteClient.ts";
import { makeSqliteClient } from "./sqliteEngine.ts";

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

  it.effect("refuses retries when db.isTransaction is unavailable (Node < 24 compatibility)", () =>
    Effect.gen(function* () {
      const originalPrepare = DatabaseSync.prototype.prepare;
      let calls = 0;

      vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
        this: DatabaseSync,
        query: string,
      ) {
        const statement = originalPrepare.call(this, query);
        if (query.includes("INSERT INTO unknown_tx_probe")) {
          statement.run = (() => {
            calls += 1;
            throw Object.assign(new Error("unable to open database file"), {
              code: "ERR_SQLITE_ERROR",
              errcode: 14,
            });
          }) as typeof statement.run;
        }
        return statement;
      });

      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE unknown_tx_probe(value TEXT NOT NULL)`;
      const result = yield* sql`INSERT INTO unknown_tx_probe(value) VALUES ('nope')`.pipe(
        Effect.result,
      );
      assert.isTrue(Result.isFailure(result));
      assert.equal(calls, 1);
    }).pipe(
      Effect.provide(
        SqliteClient.layerMemory({
          transientRetryDelaysMs: [0, 0, 0],
          readTransactionState: () => null,
        }),
      ),
    ),
  );

  it.effect(
    "serializes sleeping autocommit retries against concurrent sql.withTransaction so writes never leak across transactions",
    () =>
      Effect.gen(function* () {
        const originalPrepare = DatabaseSync.prototype.prepare;
        const firstFailureEntered = yield* Deferred.make<void>();
        let autocommitFailuresRemaining = 1;

        vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
          this: DatabaseSync,
          query: string,
        ) {
          const statement = originalPrepare.call(this, query);
          if (query.includes("INSERT INTO tx_isolation_probe(label) VALUES ('autocommit')")) {
            const originalRun = statement.run.bind(statement);
            statement.run = ((...args: Parameters<typeof statement.run>) => {
              if (autocommitFailuresRemaining > 0) {
                autocommitFailuresRemaining -= 1;
                Deferred.doneUnsafe(firstFailureEntered, Effect.void);
                throw Object.assign(new Error("unable to open database file"), {
                  code: "ERR_SQLITE_ERROR",
                  errcode: 14,
                });
              }
              return originalRun(...args);
            }) as typeof statement.run;
          }
          return statement;
        });

        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE tx_isolation_probe(label TEXT NOT NULL)`;

        // Fiber A starts an autocommit insert that fails attempt 1 and sleeps 40ms before retry.
        const fiberA = yield* Effect.forkChild(
          sql`INSERT INTO tx_isolation_probe(label) VALUES ('autocommit')`,
        );
        yield* Deferred.await(firstFailureEntered);

        // Fiber B opens a managed transaction while Fiber A is sleeping, holds it across A's
        // wake-up window, inserts a row, and rolls back. If A leaked into B's transaction,
        // A's autocommit row would be wiped by B's rollback.
        const txResult = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO tx_isolation_probe(label) VALUES ('rolled-back-tx')`;
              yield* Effect.callback<void>((resume) => {
                const timer = setTimeout(() => resume(Effect.void), 80);
                return Effect.sync(() => clearTimeout(timer));
              });
              return yield* Effect.fail("force-rollback" as const);
            }),
          )
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(txResult));

        yield* Fiber.join(fiberA);

        const rows = yield* sql<{ readonly label: string }>`
          SELECT label FROM tx_isolation_probe ORDER BY rowid
        `;
        assert.deepEqual(rows, [{ label: "autocommit" }]);
      }).pipe(Effect.provide(SqliteClient.layerMemory({ transientRetryDelaysMs: [40, 40] }))),
  );

  it.effect(
    "restores StatementSync returnArrays before async retry sleep so concurrent object readers never receive arrays",
    () =>
      Effect.gen(function* () {
        const originalPrepare = DatabaseSync.prototype.prepare;
        const valuesFailedOnce = yield* Deferred.make<void>();
        let failFirstValuesCall = true;

        vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
          this: DatabaseSync,
          query: string,
        ) {
          const statement = originalPrepare.call(this, query);
          if (query.includes("SELECT label FROM shared_stmt_probe")) {
            const originalAll = statement.all.bind(statement);
            statement.all = ((...args: Parameters<typeof statement.all>) => {
              if (failFirstValuesCall) {
                failFirstValuesCall = false;
                Deferred.doneUnsafe(valuesFailedOnce, Effect.void);
                throw Object.assign(new Error("unable to open database file"), {
                  code: "ERR_SQLITE_ERROR",
                  errcode: 14,
                });
              }
              return originalAll(...args);
            }) as typeof statement.all;
          }
          return statement;
        });

        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE shared_stmt_probe(label TEXT NOT NULL)`;
        yield* sql`INSERT INTO shared_stmt_probe(label) VALUES ('row-object')`;

        const query = sql<{ readonly label: string }>`SELECT label FROM shared_stmt_probe`;
        const valuesFiber = yield* Effect.forkChild(query.values);
        yield* Deferred.await(valuesFailedOnce);

        // Execute the exact same cached SQL as an object-row query while `query.values` is sleeping on retry.
        const objectRows = yield* query;
        const valueRows = yield* Fiber.join(valuesFiber);

        assert.deepEqual(objectRows, [{ label: "row-object" }]);
        assert.deepEqual(valueRows, [["row-object"]]);
      }).pipe(Effect.provide(SqliteClient.layerMemory({ transientRetryDelaysMs: [40, 40] }))),
  );

  it.effect("blocks writes after an explicit ROLLBACK inside withTransaction", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE explicit_rb(id INTEGER PRIMARY KEY)`;
      const err = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO explicit_rb(id) VALUES (1)`;
            yield* sql`ROLLBACK`;
            yield* sql`INSERT INTO explicit_rb(id) VALUES (2)`;
          }),
        )
        .pipe(Effect.flip);
      assert.match(String(err.cause), /ended unexpectedly/i);
      const rows = yield* sql`SELECT id FROM explicit_rb`;
      assert.deepEqual(rows, []);
    }).pipe(Effect.provide(SqliteClient.layerMemory())),
  );

  it.effect("preserves the COMMIT error even if SQLite already rolled back", () =>
    Effect.gen(function* () {
      const cause = new Error("simulated COMMIT failure");
      for (const remainsActive of [false, true]) {
        let active = false;
        let rollbacks = 0;
        const sql = yield* makeSqliteClient<string>(() => ({
          prepare: (query) => query,
          hasRows: () => false,
          setSafeIntegers: () => {},
          all: () => [],
          values: () => [],
          run(query) {
            if (query === "BEGIN") active = true;
            if (query === "COMMIT") {
              active = remainsActive;
              throw cause;
            }
            if (query === "ROLLBACK") {
              rollbacks++;
              active = false;
            }
          },
          isTransactionActive: () => active,
          close: () => {},
          rawReturnsRunResult: true,
        }));
        const error = yield* sql.withTransaction(Effect.void).pipe(Effect.flip);
        assert.equal(error.cause, cause);
        assert.equal(active, false);
        assert.equal(rollbacks, remainsActive ? 1 : 0);
      }
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.effect("cleans up connection state when COMMIT fails on a deferred foreign key", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* sql`CREATE TABLE parent(id INTEGER PRIMARY KEY)`;
      yield* sql`CREATE TABLE child(id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)`;

      const error = yield* sql
        .withTransaction(sql`INSERT INTO child(id, parent_id) VALUES (1, 999)`)
        .pipe(Effect.flip);
      assert.match(String(error.cause), /FOREIGN KEY constraint failed/i);

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO parent(id) VALUES (1)`;
          yield* sql`INSERT INTO child(id, parent_id) VALUES (1, 1)`;
        }),
      );
      const rows = yield* sql<{ id: number }>`SELECT id FROM child`;
      assert.deepEqual(rows, [{ id: 1 }]);
    }).pipe(Effect.provide(SqliteClient.layerMemory())),
  );

  it.effect("handles waiter and in-flight transaction interruption without deadlocking", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE interrupt_probe(id INTEGER PRIMARY KEY)`;

      const f1Started = yield* Deferred.make<void>();
      const releaseF1 = yield* Deferred.make<void>();

      const f1 = yield* Effect.forkChild(
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO interrupt_probe(id) VALUES (1)`;
            yield* Deferred.succeed(f1Started, undefined);
            yield* Deferred.await(releaseF1);
          }),
        ),
      );
      yield* Deferred.await(f1Started);

      const f2 = yield* Effect.forkChild(
        sql.withTransaction(sql`INSERT INTO interrupt_probe(id) VALUES (2)`),
      );
      const f3 = yield* Effect.forkChild(
        sql.withTransaction(sql`INSERT INTO interrupt_probe(id) VALUES (3)`),
      );
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(f2);
      yield* Deferred.succeed(releaseF1, undefined);
      yield* Fiber.join(f1);
      yield* Fiber.join(f3);

      const f4Started = yield* Deferred.make<void>();
      const f4 = yield* Effect.forkChild(
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO interrupt_probe(id) VALUES (4)`;
            yield* Deferred.succeed(f4Started, undefined);
            yield* Effect.never;
          }),
        ),
      );
      yield* Deferred.await(f4Started);
      yield* Fiber.interrupt(f4);

      yield* sql.withTransaction(sql`INSERT INTO interrupt_probe(id) VALUES (5)`);
      const rows = yield* sql<{ id: number }>`SELECT id FROM interrupt_probe ORDER BY id`;
      assert.deepEqual(rows, [{ id: 1 }, { id: 3 }, { id: 5 }]);
    }).pipe(Effect.provide(SqliteClient.layerMemory())),
  );

  it.effect("serializes standalone queries behind active transactions", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE serial_probe(id INTEGER PRIMARY KEY)`;

      const txInserted = yield* Deferred.make<void>();
      const releaseTx = yield* Deferred.make<void>();

      const txFiber = yield* Effect.forkChild(
        sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO serial_probe(id) VALUES (1)`;
              yield* Deferred.succeed(txInserted, undefined);
              yield* Deferred.await(releaseTx);
              return yield* Effect.fail("abort");
            }),
          )
          .pipe(Effect.ignore),
      );
      yield* Deferred.await(txInserted);

      const readFiber = yield* Effect.forkChild(sql<{ id: number }>`SELECT id FROM serial_probe`);
      yield* Effect.yieldNow;
      yield* Deferred.succeed(releaseTx, undefined);

      const rows = yield* Fiber.join(readFiber);
      yield* Fiber.join(txFiber);
      assert.deepEqual(rows, []);
    }).pipe(Effect.provide(SqliteClient.layerMemory())),
  );

  it.effect("supports SafeIntegers toggling, fragments, >3 params, and reserve", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE rich(a INTEGER, b INTEGER, c INTEGER, d INTEGER, e TEXT)`;
      yield* sql`INSERT INTO rich VALUES (${1}, ${2}, ${3}, ${4}, ${"five"})`;

      const read = sql<{ a: number | bigint }>`SELECT a FROM rich WHERE b = ${2}`;
      const numRows = yield* read;
      assert.equal(typeof numRows[0]?.a, "number");

      const bigRows = yield* read.pipe(Effect.provideService(SqlClient.SafeIntegers, true));
      assert.equal(typeof bigRows[0]?.a, "bigint");
      assert.equal(bigRows[0]?.a, 1n);

      const numRowsAgain = yield* read;
      assert.equal(typeof numRowsAgain[0]?.a, "number");

      const cond = sql`c = ${3}`;
      const fragRows = yield* sql<{ e: string }>`SELECT e FROM rich WHERE ${cond}`;
      assert.deepEqual(fragRows, [{ e: "five" }]);

      const scope = yield* Scope.make();
      const reserved = yield* Scope.provide(sql.reserve, scope);
      const resRows = yield* reserved.execute("SELECT a FROM rich", [], undefined);
      assert.deepEqual(resRows, [{ a: 1 }]);
      yield* Scope.close(scope, Exit.void);
      const staleErr = yield* reserved
        .execute("SELECT a FROM rich", [], undefined)
        .pipe(Effect.flip);
      assert.match(String(staleErr.cause), /ended unexpectedly/i);
    }).pipe(Effect.provide(SqliteClient.layerMemory())),
  );

  it.effect("honors Statement.CurrentTransformer and custom Tracer spans", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE trace_probe(id INTEGER PRIMARY KEY)`;

      const seenStatements: Array<string> = [];
      const capture: Statement.Transformer = (statement) => {
        seenStatements.push(statement.compile()[0]);
        return Effect.succeed(statement);
      };
      yield* Effect.gen(function* () {
        yield* sql`INSERT INTO trace_probe(id) VALUES (${1})`;
        yield* sql.unsafe("SELECT id FROM trace_probe WHERE id = ?", [1]);
      }).pipe(Effect.provideService(Statement.CurrentTransformer, capture));
      assert.equal(seenStatements.length, 2);
      assert.include(seenStatements[0]!, "INSERT INTO trace_probe");
      assert.include(seenStatements[1]!, "SELECT id FROM trace_probe");

      const spanNames: Array<string> = [];
      const events: Array<string> = [];
      const customTracer = Tracer.make({
        span(options) {
          spanNames.push(options.name);
          const native = new Tracer.NativeSpan(options);
          const origEvent = native.event.bind(native);
          native.event = (name, startTime, attrs) => {
            events.push(name);
            origEvent(name, startTime, attrs);
          };
          return native;
        },
      });
      yield* sql
        .withTransaction(sql`INSERT INTO trace_probe(id) VALUES (${2})`)
        .pipe(Effect.provide(Layer.succeed(Tracer.Tracer, customTracer)));
      assert.include(spanNames, "sql.transaction");
      assert.include(spanNames, "sql.execute");
      assert.include(events, "db.transaction.commit");
    }).pipe(Effect.provide(SqliteClient.layerMemory())),
  );
});
