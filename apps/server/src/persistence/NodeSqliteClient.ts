import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

import * as Config from "effect/Config";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as ServiceMap from "effect/ServiceMap";
import * as Reactivity from "effect/unstable/reactivity/Reactivity";
import * as Client from "effect/unstable/sql/SqlClient";
import { SqlError } from "effect/unstable/sql/SqlError";
import type * as Statement from "effect/unstable/sql/Statement";

import { makeSqliteClient, type SqliteDriverBackend } from "./sqliteEngine.ts";

import {
  DEFAULT_SQLITE_TRANSIENT_RETRY_DELAYS_MS,
  isRetryableSqliteTransientError,
  markSqliteTransientRetriesExhausted,
  withSqliteTransientWriteRetry,
} from "./SqliteTransientRetry.ts";

const ATTR_DB_SYSTEM_NAME = "db.system.name";

export const TypeId: TypeId = "~local/sqlite-node/SqliteClient";

export type TypeId = "~local/sqlite-node/SqliteClient";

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

/** StatementSync.columns() needs Node 22.16.0 / 23.11.0 (https://github.com/nodejs/node/pull/57490). */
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

function callAll(
  stmt: StatementSync,
  argc: number,
  p0: unknown,
  p1: unknown,
  p2: unknown,
  params: ReadonlyArray<unknown> | undefined,
): ReadonlyArray<any> {
  switch (argc) {
    case 0:
      return stmt.all();
    case 1:
      return stmt.all(p0 as SQLInputValue);
    case 2:
      return stmt.all(p0 as SQLInputValue, p1 as SQLInputValue);
    case 3:
      return stmt.all(p0 as SQLInputValue, p1 as SQLInputValue, p2 as SQLInputValue);
    default:
      return stmt.all(...(params as ReadonlyArray<SQLInputValue>));
  }
}

function callRun(
  stmt: StatementSync,
  argc: number,
  p0: unknown,
  p1: unknown,
  p2: unknown,
  params: ReadonlyArray<unknown> | undefined,
): unknown {
  switch (argc) {
    case 0:
      return stmt.run();
    case 1:
      return stmt.run(p0 as SQLInputValue);
    case 2:
      return stmt.run(p0 as SQLInputValue, p1 as SQLInputValue);
    case 3:
      return stmt.run(p0 as SQLInputValue, p1 as SQLInputValue, p2 as SQLInputValue);
    default:
      return stmt.run(...(params as ReadonlyArray<SQLInputValue>));
  }
}

const FRAGMENT_TYPE_ID = "~effect/sql/Fragment" as const;
const TRANSACTION_CONNECTION_KEY = Client.TransactionConnection.key;

interface ErrorTxState {
  readonly preTx: boolean | null;
  readonly postTx: boolean | null;
}

function createNodeBackend(
  db: DatabaseSync,
  readIsTransaction: () => boolean | null,
  errorTxState: WeakMap<object, ErrorTxState>,
): SqliteDriverBackend<StatementSync> {
  const hasNativeIsTransaction = typeof db.isTransaction === "boolean";
  const isTransactionActive = hasNativeIsTransaction
    ? () => db.isTransaction
    : (probeIfNeeded: boolean) => {
        // Node 23.11 lacks db.isTransaction; probe only on failure or cleanup, since BEGIN cannot nest and a successful probe must be rolled back.
        if (!probeIfNeeded) return true;
        try {
          db.exec("BEGIN DEFERRED");
        } catch (error) {
          if (
            error instanceof Error &&
            error.message === "cannot start a transaction within a transaction"
          ) {
            return true;
          }
          throw error;
        }
        db.exec("ROLLBACK");
        return false;
      };

  const captureTxError = <A>(run: () => A): A => {
    const preTx = readIsTransaction();
    try {
      return run();
    } catch (cause) {
      if (cause !== null && typeof cause === "object") {
        errorTxState.set(cause, { preTx, postTx: readIsTransaction() });
      }
      throw cause;
    }
  };

  return {
    prepare: (sql) => captureTxError(() => db.prepare(sql)),
    hasRows: (stmt) => stmt.columns().length > 0,
    setSafeIntegers: (stmt, enabled) => stmt.setReadBigInts(enabled),
    all: (stmt, argc, p0, p1, p2, params) =>
      captureTxError(() => callAll(stmt, argc, p0, p1, p2, params)),
    run: (stmt, argc, p0, p1, p2, params) =>
      captureTxError(() => callRun(stmt, argc, p0, p1, p2, params)),
    values(stmt, hasRows, argc, p0, p1, p2, params) {
      return captureTxError(() => {
        if (!hasRows) {
          callRun(stmt, argc, p0, p1, p2, params);
          return [];
        }
        stmt.setReturnArrays(true);
        try {
          return callAll(stmt, argc, p0, p1, p2, params) as unknown as ReadonlyArray<
            ReadonlyArray<unknown>
          >;
        } finally {
          stmt.setReturnArrays(false);
        }
      });
    },
    isTransactionActive,
    close: () => db.close(),
    rawReturnsRunResult: true,
  };
}

function wrapClientWithTransientRetry(
  client: Client.SqlClient,
  readIsTransaction: () => boolean | null,
  errorTxState: WeakMap<object, ErrorTxState>,
  transientRetryDelaysMs: ReadonlyArray<number>,
): Client.SqlClient {
  const wrapEffect = <A>(effect: Effect.Effect<A, SqlError>): Effect.Effect<A, SqlError> =>
    Effect.suspend(() => {
      let initialTxState: boolean | null | undefined;
      let lastAttemptError: SqlError | undefined;
      let attemptIndex = 0;

      const executeAttempt = (): Effect.Effect<A, SqlError> => {
        const currentAttempt = attemptIndex;
        attemptIndex += 1;

        const runAttempt =
          currentAttempt === 0
            ? effect
            : Effect.withFiber<A, SqlError>((fiber) => {
                const inManagedTransaction =
                  fiber.services.mapUnsafe.get(TRANSACTION_CONNECTION_KEY) !== undefined;
                const checkBoundary = (): SqlError | null => {
                  const currentTx = readIsTransaction();
                  if (
                    initialTxState === null ||
                    currentTx === null ||
                    currentTx !== initialTxState
                  ) {
                    return markSqliteTransientRetriesExhausted(
                      lastAttemptError ??
                        new SqlError({
                          cause: new Error("SQLite transaction state changed before retry"),
                          message: "Failed to execute statement",
                        }),
                    );
                  }
                  return null;
                };

                if (inManagedTransaction) {
                  const boundaryError = checkBoundary();
                  return boundaryError !== null ? Effect.fail(boundaryError) : effect;
                }

                // Acquire the SQLite mutex via reserve before checking transaction state so
                // sleeping autocommit retries serialize behind concurrent sql.withTransaction.
                return Effect.scoped(
                  Effect.flatMap(client.reserve, (conn) => {
                    const boundaryError = checkBoundary();
                    if (boundaryError !== null) {
                      return Effect.fail(boundaryError);
                    }
                    return Effect.provideService(effect, Client.TransactionConnection, [conn, 0]);
                  }),
                );
              });

        return runAttempt.pipe(
          Effect.catch((sqlError) => {
            const txState =
              sqlError.cause !== null && typeof sqlError.cause === "object"
                ? errorTxState.get(sqlError.cause)
                : undefined;
            const preTx = txState ? txState.preTx : readIsTransaction();
            const postTx = txState ? txState.postTx : readIsTransaction();

            if (initialTxState === undefined) {
              initialTxState = preTx;
            } else if (initialTxState === null || preTx === null || preTx !== initialTxState) {
              return Effect.fail(markSqliteTransientRetriesExhausted(lastAttemptError ?? sqlError));
            }

            lastAttemptError = sqlError;
            if (initialTxState === null || postTx === null || postTx !== initialTxState) {
              return Effect.fail(markSqliteTransientRetriesExhausted(sqlError));
            }
            return Effect.fail(sqlError);
          }),
        );
      };

      return withSqliteTransientWriteRetry(Effect.suspend(executeAttempt), {
        operation: "NodeSqliteClient.execute",
        delaysMs: transientRetryDelaysMs,
        shouldRetry: (error) => {
          if (!isRetryableSqliteTransientError(error)) {
            return false;
          }
          return initialTxState !== null && initialTxState !== undefined;
        },
      });
    });

  const wrapStatement = <A>(stmt: Statement.Statement<A>): Statement.Statement<A> => {
    const retried = wrapEffect(stmt as unknown as Effect.Effect<ReadonlyArray<A>, SqlError>);
    return Object.defineProperties(retried, {
      [FRAGMENT_TYPE_ID]: { value: FRAGMENT_TYPE_ID, enumerable: true },
      segments: { get: () => stmt.segments },
      compile: { value: (withoutTransform?: boolean) => stmt.compile(withoutTransform) },
      toJSON: { value: () => stmt.toJSON() },
      stream: { get: () => stmt.stream },
      withoutTransform: { get: () => wrapEffect(stmt.withoutTransform) },
      raw: { get: () => wrapEffect(stmt.raw) },
      values: { get: () => wrapEffect(stmt.values) },
      unprepared: { get: () => wrapEffect(stmt.unprepared) },
    }) as unknown as Statement.Statement<A>;
  };

  const wrapClientInstance = (target: Client.SqlClient): Client.SqlClient => {
    let wrappedNoTransforms: Client.SqlClient | undefined;
    const wrappedFn = function (this: unknown, ...args: Array<unknown>) {
      const result = (target as (...innerArgs: Array<unknown>) => unknown)(...args);
      return Effect.isEffect(result) ? wrapStatement(result as Statement.Statement<any>) : result;
    };
    const wrapped = Object.assign(wrappedFn, target, {
      unsafe(query: string, params?: ReadonlyArray<unknown>) {
        return wrapStatement(target.unsafe(query, params as ReadonlyArray<any>));
      },
      withoutTransforms(): Client.SqlClient {
        const inner = target.withoutTransforms();
        if (inner === target) return wrapped;
        if (wrappedNoTransforms === undefined) {
          wrappedNoTransforms = wrapClientInstance(inner);
        }
        return wrappedNoTransforms;
      },
    }) as unknown as Client.SqlClient;
    (wrapped as { safe: Client.SqlClient }).safe = wrapped;
    return wrapped;
  };

  return wrapClientInstance(client);
}

const makeWithDatabase = (
  options: SqliteClientConfig,
  openDatabase: () => DatabaseSync,
): Effect.Effect<Client.SqlClient, never, Scope.Scope | Reactivity.Reactivity> =>
  Effect.gen(function* () {
    yield* checkNodeSqliteCompat();

    const spanAttributes: ReadonlyArray<readonly [string, unknown]> = [
      ...(options.spanAttributes ? Object.entries(options.spanAttributes) : []),
      [ATTR_DB_SYSTEM_NAME, "sqlite"],
    ];

    const transientRetryDelaysMs =
      options.transientRetryDelaysMs ?? DEFAULT_SQLITE_TRANSIENT_RETRY_DELAYS_MS;
    const errorTxState = new WeakMap<object, ErrorTxState>();
    let openedDb: DatabaseSync | undefined;
    const readIsTransaction = (): boolean | null => {
      if (options.readTransactionState) {
        return options.readTransactionState();
      }
      const value = (openedDb as { readonly isTransaction?: unknown } | undefined)?.isTransaction;
      return typeof value === "boolean" ? value : null;
    };

    const client = yield* makeSqliteClient(
      () => {
        openedDb = openDatabase();
        return createNodeBackend(openedDb, readIsTransaction, errorTxState);
      },
      {
        prepareCacheSize: options.prepareCacheSize,
        spanAttributes,
        transformResultNames: options.transformResultNames,
        transformQueryNames: options.transformQueryNames,
      },
    );

    if (transientRetryDelaysMs.length === 0) {
      return client;
    }

    return wrapClientWithTransientRetry(
      client,
      readIsTransaction,
      errorTxState,
      transientRetryDelaysMs,
    );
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
    () =>
      new DatabaseSync(":memory:", {
        allowExtension: config.allowExtension ?? false,
      }),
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
