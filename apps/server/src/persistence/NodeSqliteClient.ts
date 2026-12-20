/**
 * Port of `@effect/sql-sqlite-node` that uses the native `node:sqlite`
 * bindings instead of `better-sqlite3`.
 *
 * @module SqliteClient
 */
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as ServiceMap from "effect/ServiceMap";
import * as Stream from "effect/Stream";
import * as Reactivity from "effect/unstable/reactivity/Reactivity";
import * as Client from "effect/unstable/sql/SqlClient";
import type { Connection } from "effect/unstable/sql/SqlConnection";
import { SqlError } from "effect/unstable/sql/SqlError";
import * as Statement from "effect/unstable/sql/Statement";

import {
  DEFAULT_SQLITE_TRANSIENT_RETRY_DELAYS_MS,
  isRetryableSqliteTransientError,
  markSqliteTransientRetriesExhausted,
  withSqliteTransientWriteRetry,
} from "./SqliteTransientRetry.ts";

const ATTR_DB_SYSTEM_NAME = "db.system.name";

export const TypeId: TypeId = "~local/sqlite-node/SqliteClient";

export type TypeId = "~local/sqlite-node/SqliteClient";

/**
 * SqliteClient - Effect service tag for the sqlite SQL client.
 */
export const SqliteClient = ServiceMap.Service<Client.SqlClient>(
  "qooqi/persistence/NodeSqliteClient",
);

export interface SqliteClientConfig {
  readonly filename: string;
  readonly readonly?: boolean | undefined;
  readonly allowExtension?: boolean | undefined;
  readonly prepareCacheSize?: number | undefined;
  readonly prepareCacheTTL?: Duration.Input | undefined;
  readonly spanAttributes?: Record<string, unknown> | undefined;
  readonly transformResultNames?: ((str: string) => string) | undefined;
  readonly transformQueryNames?: ((str: string) => string) | undefined;
  readonly transientRetryDelaysMs?: ReadonlyArray<number> | undefined;
  /** Optional override for observing transaction state (used in unit tests). */
  readonly readTransactionState?: (() => boolean | null) | undefined;
}

export interface SqliteMemoryClientConfig extends Omit<
  SqliteClientConfig,
  "filename" | "readonly"
> {}

/**
 * Verify that the current Node.js version includes the `node:sqlite` APIs
 * used by `NodeSqliteClient` — specifically `StatementSync.columns()` (added
 * in Node 22.16.0 / 23.11.0).
 *
 * @see https://github.com/nodejs/node/pull/57490
 */
const checkNodeSqliteCompat = () => {
  const parts = process.versions.node.split(".").map(Number);
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const supported = (major === 22 && minor >= 16) || (major === 23 && minor >= 11) || major >= 24;

  if (!supported) {
    return Effect.die(
      `Node.js ${process.versions.node} is missing required node:sqlite APIs ` +
        `(StatementSync.columns). Upgrade to Node.js >=22.16, >=23.11, or >=24.`,
    );
  }
  return Effect.void;
};

const makeWithDatabase = (
  options: SqliteClientConfig,
  openDatabase: () => DatabaseSync,
): Effect.Effect<Client.SqlClient, never, Scope.Scope | Reactivity.Reactivity> =>
  Effect.gen(function* () {
    yield* checkNodeSqliteCompat();

    const compiler = Statement.makeCompilerSqlite(options.transformQueryNames);
    const transformRows = options.transformResultNames
      ? Statement.defaultTransforms(options.transformResultNames).array
      : undefined;

    const semaphore = yield* Semaphore.make(1);

    const makeConnection = Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const db = openDatabase();
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => db.close()),
      );

      const statementMetaCache = new WeakMap<
        StatementSync,
        { readonly hasRows: boolean; readBigInts: boolean }
      >();
      const getStatementMeta = (statement: StatementSync) => {
        const cached = statementMetaCache.get(statement);
        if (cached !== undefined) {
          return cached;
        }
        const meta = {
          hasRows: statement.columns().length > 0,
          readBigInts: false,
        };
        statementMetaCache.set(statement, meta);
        return meta;
      };

      const prepareCacheCapacity = options.prepareCacheSize ?? 512;
      const transientRetryDelaysMs =
        options.transientRetryDelaysMs ?? DEFAULT_SQLITE_TRANSIENT_RETRY_DELAYS_MS;
      const readIsTransaction = (): boolean | null => {
        if (options.readTransactionState) {
          return options.readTransactionState();
        }
        const value = (db as { readonly isTransaction?: unknown }).isTransaction;
        return typeof value === "boolean" ? value : null;
      };

      const prepareCache = new Map<string, StatementSync>();
      const getPreparedStatementSync = (sql: string, cache = true): StatementSync => {
        const cached = prepareCache.get(sql);
        if (cached !== undefined) {
          // Maintain LRU order when cache is near capacity.
          if (prepareCache.size >= prepareCacheCapacity) {
            prepareCache.delete(sql);
            prepareCache.set(sql, cached);
          }
          return cached;
        }
        const statement = db.prepare(sql);
        // Node 24.13 can reuse the old SELECT * column list in StatementSync.all()
        // after SQLite recompiles the statement. Keep only known schema-stable
        // commands across reads. DDL, rollback and unknown prefixes (including
        // comments) retire the cache and must themselves never be cached.
        if (
          !/^\s*(?:SELECT|WITH|INSERT|UPDATE|DELETE|REPLACE|PRAGMA|BEGIN|COMMIT|END|SAVEPOINT|RELEASE)\b/i.test(
            sql,
          )
        ) {
          prepareCache.clear();
          return statement;
        }
        if (!cache || prepareCacheCapacity <= 0) return statement;
        if (prepareCache.size >= prepareCacheCapacity) {
          const oldestKey = prepareCache.keys().next().value;
          if (oldestKey !== undefined) {
            prepareCache.delete(oldestKey);
          }
        }
        prepareCache.set(sql, statement);
        return statement;
      };

      /**
       * Executes a synchronous SQLite prepare+run unit with bounded transient
       * retry (codes 5, 6, 10, 13, 14) while preserving strict connection
       * serialization and transaction isolation:
       * - On `autocommitConnection` (`holdSemaphorePerAttempt = true`), each
       *   synchronous attempt acquires the connection semaphore so async retry
       *   sleeps never overlap with another fiber's transaction or mutate a
       *   cached `StatementSync` concurrently.
       * - On `transactionConnection` (`holdSemaphorePerAttempt = false`),
       *   `transactionAcquirer` already holds the semaphore across `BEGIN`,
       *   all transaction body statements, `COMMIT`, and `ROLLBACK`.
       * - Retries are permitted ONLY when `db.isTransaction` is observable
       *   (Node >= 24) and unchanged before/after the failed attempt AND before
       *   re-executing the retry (preventing both aborted-transaction retries and
       *   autocommit retries leaking into another fiber's raw `BEGIN`).
       */
      const makeConnectionView = (holdSemaphorePerAttempt: boolean): Connection => {
        const executeWithSafeTransientRetry = <A>(
          operation: string,
          runSync: (safeIntegers: boolean) => A,
        ): Effect.Effect<A, SqlError> =>
          Effect.suspend(() => {
            let initialTxState: boolean | null | undefined;
            let lastAttemptError: SqlError | undefined;

            const runOnce = Effect.withFiber<A, SqlError>((fiber) => {
              const safeIntegers = Boolean(ServiceMap.get(fiber.services, Client.SafeIntegers));
              const currentTx = readIsTransaction();
              if (initialTxState === undefined) {
                initialTxState = currentTx;
              } else if (
                initialTxState === null ||
                currentTx === null ||
                currentTx !== initialTxState
              ) {
                // Transaction boundary shifted while waiting to retry (for example
                // another fiber opened a raw BEGIN, or the active transaction ended).
                // Abort with the original error marked non-retryable.
                return Effect.fail(
                  markSqliteTransientRetriesExhausted(
                    lastAttemptError ??
                      new SqlError({
                        cause: new Error("SQLite transaction state changed before retry"),
                        message: "Failed to execute statement",
                      }),
                  ),
                );
              }

              try {
                return Effect.succeed(runSync(safeIntegers));
              } catch (cause) {
                const sqlError =
                  cause instanceof SqlError
                    ? cause
                    : new SqlError({ cause, message: "Failed to execute statement" });
                lastAttemptError = sqlError;
                const postTx = readIsTransaction();
                if (initialTxState === null || postTx === null || postTx !== initialTxState) {
                  // Transaction state is unobservable (Node < 24) or SQLite rolled
                  // back an active transaction; veto any inner or outer retry.
                  return Effect.fail(markSqliteTransientRetriesExhausted(sqlError));
                }
                return Effect.fail(sqlError);
              }
            });

            const guardedAttempt = holdSemaphorePerAttempt
              ? semaphore.withPermits(1)(runOnce)
              : runOnce;

            return withSqliteTransientWriteRetry(guardedAttempt, {
              operation,
              delaysMs: transientRetryDelaysMs,
              shouldRetry: (error) => {
                if (!isRetryableSqliteTransientError(error)) {
                  return false;
                }
                return initialTxState !== null && initialTxState !== undefined;
              },
            });
          });

        const run = (sql: string, params: ReadonlyArray<unknown>, raw = false, cache = true) =>
          executeWithSafeTransientRetry("NodeSqliteClient.execute", (safeIntegers) => {
            let statement: StatementSync;
            try {
              statement = getPreparedStatementSync(sql, cache);
            } catch (cause) {
              throw new SqlError({ cause, message: "Failed to prepare statement" });
            }
            const meta = getStatementMeta(statement);
            if (meta.readBigInts !== safeIntegers) {
              statement.setReadBigInts(safeIntegers);
              meta.readBigInts = safeIntegers;
            }
            const sqlParams = params as ReadonlyArray<SQLInputValue>;
            if (meta.hasRows) {
              return statement.all(...sqlParams);
            }
            const result = statement.run(...sqlParams);
            return raw ? (result as unknown as ReadonlyArray<object>) : [];
          });

        const runValues = (sql: string, params: ReadonlyArray<unknown>) =>
          executeWithSafeTransientRetry("NodeSqliteClient.executeValues", (safeIntegers) => {
            let statement: StatementSync;
            try {
              statement = getPreparedStatementSync(sql, true);
            } catch (cause) {
              throw new SqlError({ cause, message: "Failed to prepare statement" });
            }
            const meta = getStatementMeta(statement);
            if (meta.readBigInts !== safeIntegers) {
              statement.setReadBigInts(safeIntegers);
              meta.readBigInts = safeIntegers;
            }
            const sqlParams = params as ReadonlyArray<SQLInputValue>;
            if (meta.hasRows) {
              statement.setReturnArrays(true);
              try {
                // Safe to cast to array after we've setReturnArrays(true)
                return statement.all(...sqlParams) as unknown as ReadonlyArray<
                  ReadonlyArray<unknown>
                >;
              } finally {
                // Always restore inside the synchronous try/finally before the
                // semaphore is released or any async retry sleep begins.
                statement.setReturnArrays(false);
              }
            }
            statement.run(...sqlParams);
            return [];
          });

        return identity<Connection>({
          execute(sql, params, rowTransform) {
            return rowTransform ? Effect.map(run(sql, params), rowTransform) : run(sql, params);
          },
          executeRaw(sql, params) {
            return run(sql, params, true);
          },
          executeValues(sql, params) {
            return runValues(sql, params);
          },
          executeUnprepared(sql, params, rowTransform) {
            if (
              !holdSemaphorePerAttempt &&
              sql === "ROLLBACK" &&
              (params === undefined || params.length === 0)
            ) {
              return Effect.suspend(() => {
                if (readIsTransaction() === false) {
                  // SQLite already implicitly rolled back (e.g. SQLITE_FULL/SQLITE_IOERR) or
                  // BEGIN never started a transaction; let SqlClient.withTransaction propagate
                  // the original typed failure instead of dying on "no transaction is active".
                  return Effect.succeed([]);
                }
                const effect = run(sql, params ?? [], false, false);
                return rowTransform ? Effect.map(effect, rowTransform) : effect;
              });
            }
            const effect = run(sql, params ?? [], false, false);
            return rowTransform ? Effect.map(effect, rowTransform) : effect;
          },
          executeStream(_sql, _params) {
            return Stream.die("executeStream not implemented");
          },
        });
      };

      return {
        autocommitConnection: makeConnectionView(true),
        transactionConnection: makeConnectionView(false),
      } as const;
    });

    const { autocommitConnection, transactionConnection } = yield* makeConnection;

    // Non-transactional operations acquire the semaphore per synchronous attempt
    // inside `autocommitConnection` so async retry sleeps never hold or bypass the lock.
    const acquirer = Effect.succeed(autocommitConnection);
    const transactionAcquirer = Effect.uninterruptibleMask((restore) => {
      const fiber = Fiber.getCurrent()!;
      const scope = ServiceMap.getUnsafe(fiber.services, Scope.Scope);
      return Effect.as(
        Effect.tap(restore(semaphore.take(1)), () =>
          Scope.addFinalizer(scope, semaphore.release(1)),
        ),
        transactionConnection,
      );
    });

    return yield* Client.make({
      acquirer,
      compiler,
      transactionAcquirer,
      spanAttributes: [
        ...(options.spanAttributes ? Object.entries(options.spanAttributes) : []),
        [ATTR_DB_SYSTEM_NAME, "sqlite"],
      ],
      transformRows,
    });
  });

const make = (
  options: SqliteClientConfig,
): Effect.Effect<Client.SqlClient, never, Scope.Scope | Reactivity.Reactivity> =>
  makeWithDatabase(
    options,
    () =>
      new DatabaseSync(options.filename, {
        readOnly: options.readonly ?? false,
        allowExtension: options.allowExtension ?? false,
      }),
  );

const makeMemory = (
  config: SqliteMemoryClientConfig = {},
): Effect.Effect<Client.SqlClient, never, Scope.Scope | Reactivity.Reactivity> =>
  makeWithDatabase(
    {
      ...config,
      filename: ":memory:",
      readonly: false,
    },
    () => {
      const database = new DatabaseSync(":memory:", {
        allowExtension: config.allowExtension ?? false,
      });
      return database;
    },
  );

export const layerConfig = (
  config: Config.Wrap<SqliteClientConfig>,
): Layer.Layer<Client.SqlClient, Config.ConfigError> =>
  Layer.effectServices(
    Config.unwrap(config)
      .asEffect()
      .pipe(
        Effect.flatMap(make),
        Effect.map((client) =>
          ServiceMap.make(SqliteClient, client).pipe(ServiceMap.add(Client.SqlClient, client)),
        ),
      ),
  ).pipe(Layer.provide(Reactivity.layer));

export const layer = (config: SqliteClientConfig): Layer.Layer<Client.SqlClient> =>
  Layer.effectServices(
    Effect.map(make(config), (client) =>
      ServiceMap.make(SqliteClient, client).pipe(ServiceMap.add(Client.SqlClient, client)),
    ),
  ).pipe(Layer.provide(Reactivity.layer));

export const layerMemory = (config: SqliteMemoryClientConfig = {}): Layer.Layer<Client.SqlClient> =>
  Layer.effectServices(
    Effect.map(makeMemory(config), (client) =>
      ServiceMap.make(SqliteClient, client).pipe(ServiceMap.add(Client.SqlClient, client)),
    ),
  ).pipe(Layer.provide(Reactivity.layer));
