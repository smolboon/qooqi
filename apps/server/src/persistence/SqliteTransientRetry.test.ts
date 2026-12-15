import { describe, expect, it } from "vitest";
import { Effect, Result } from "effect";
import { SqlError } from "effect/unstable/sql/SqlError";

import { toPersistenceSqlError } from "./Errors.ts";
import {
  RETRYABLE_SQLITE_PRIMARY_CODES,
  SQLITE_TRANSIENT_PRIMARY_CODES,
  extractSqliteErrorInfo,
  hasExhaustedSqliteTransientRetries,
  isRetryableSqliteTransientError,
  isSqliteCantOpenError,
  markSqliteTransientRetriesExhausted,
  withSqliteTransientWriteRetry,
} from "./SqliteTransientRetry.ts";

function makeNodeSqliteError(
  errcode: number,
  message: string,
  extra: Record<string, unknown> = {},
): Error {
  return Object.assign(new Error(message), {
    code: "ERR_SQLITE_ERROR",
    errcode,
    ...extra,
  });
}

describe("SqliteTransientRetry", () => {
  it("classifies primary transient SQLite codes 5, 6, 10, 13, 14 and their extended codes as retryable", () => {
    expect([...RETRYABLE_SQLITE_PRIMARY_CODES].toSorted((a, b) => a - b)).toEqual([
      5, 6, 10, 13, 14,
    ]);

    const retryableCases: ReadonlyArray<readonly [string, unknown, number]> = [
      ["SQLITE_BUSY (5)", makeNodeSqliteError(5, "database is locked"), 5],
      ["SQLITE_BUSY_SNAPSHOT (517)", makeNodeSqliteError(517, "database is locked"), 5],
      ["SQLITE_LOCKED (6)", makeNodeSqliteError(6, "database table is locked"), 6],
      ["SQLITE_LOCKED_SHAREDCACHE (262)", makeNodeSqliteError(262, "database table is locked"), 6],
      ["SQLITE_IOERR (10)", makeNodeSqliteError(10, "disk I/O error"), 10],
      ["SQLITE_IOERR_WRITE (778)", makeNodeSqliteError(778, "disk I/O error"), 10],
      ["SQLITE_FULL (13)", makeNodeSqliteError(13, "database or disk is full"), 13],
      ["SQLITE_CANTOPEN (14)", makeNodeSqliteError(14, "unable to open database file"), 14],
      [
        "SQLITE_CANTOPEN_NOTEMPDIR (270)",
        makeNodeSqliteError(270, "unable to open a temporary database file"),
        14,
      ],
      [
        "SQLITE_CANTOPEN_DIRTYWAL (1294)",
        makeNodeSqliteError(1294, "unable to open database file"),
        14,
      ],
      [
        "Bun SQLITE_CANTOPEN string code + errno",
        Object.assign(new Error("unable to open database file"), {
          name: "SQLiteError",
          code: "SQLITE_CANTOPEN",
          errno: 14,
        }),
        14,
      ],
      [
        "Wrapped in Effect SqlError + PersistenceSqlError",
        toPersistenceSqlError("OrchestrationEventStore.append")(
          new SqlError({
            cause: makeNodeSqliteError(14, "unable to open database file"),
            message: "Failed to execute statement",
          }),
        ),
        14,
      ],
      [
        "Message-only SQLITE_CANTOPEN_FULLPATH",
        new Error("SQLITE_CANTOPEN_FULLPATH: unable to open database file"),
        14,
      ],
      [
        "Message-only unable to open a temporary database file",
        new Error("unable to open a temporary database file for storing temporary tables"),
        14,
      ],
    ];

    for (const [label, error, expectedPrimaryCode] of retryableCases) {
      const info = extractSqliteErrorInfo(error);
      expect(info.primaryCode, label).toBe(expectedPrimaryCode);
      expect(isRetryableSqliteTransientError(error), label).toBe(true);
      expect(isSqliteCantOpenError(error), label).toBe(
        expectedPrimaryCode === SQLITE_TRANSIENT_PRIMARY_CODES.CANTOPEN,
      );
    }
  });

  it("does not classify permanent SQLite or generic errors as retryable", () => {
    const nonRetryableCases: ReadonlyArray<readonly [string, unknown]> = [
      ["SQLITE_ERROR (1)", makeNodeSqliteError(1, "SQL logic error")],
      ["SQLITE_PERM (3)", makeNodeSqliteError(3, "access permission denied")],
      ["SQLITE_READONLY (8)", makeNodeSqliteError(8, "attempt to write a readonly database")],
      ["SQLITE_CORRUPT (11)", makeNodeSqliteError(11, "database disk image is malformed")],
      ["SQLITE_CONSTRAINT (19)", makeNodeSqliteError(19, "UNIQUE constraint failed")],
      [
        "SQLITE_CONSTRAINT_UNIQUE (2067)",
        makeNodeSqliteError(2067, "UNIQUE constraint failed: orchestration_events.event_id"),
      ],
      ["SQLITE_MISMATCH (20)", makeNodeSqliteError(20, "datatype mismatch")],
      ["Generic Error", new Error("unexpected bug")],
      [
        "POSIX EACCES without SQLite marker",
        Object.assign(new Error("EACCES"), { code: "EACCES", errno: -13 }),
      ],
    ];

    for (const [label, error] of nonRetryableCases) {
      expect(isRetryableSqliteTransientError(error), label).toBe(false);
      expect(isSqliteCantOpenError(error), label).toBe(false);
    }
  });

  it("retries transient SQLITE_CANTOPEN errors up to the bound and succeeds once recovered", async () => {
    let attempts = 0;
    const retryAttempts: Array<{
      readonly attempt: number;
      readonly delayMs: number;
      readonly primaryCode: number | null;
    }> = [];

    const value = await Effect.runPromise(
      withSqliteTransientWriteRetry(
        Effect.suspend(() => {
          attempts += 1;
          if (attempts <= 2) {
            return Effect.fail(
              new SqlError({
                cause: makeNodeSqliteError(14, "unable to open database file"),
                message: "Failed to execute statement",
              }),
            );
          }
          return Effect.succeed("flushed");
        }),
        {
          operation: "test.flush",
          delaysMs: [0, 0, 0],
          onRetry: ({ attempt, delayMs, sqliteInfo }) => {
            retryAttempts.push({ attempt, delayMs, primaryCode: sqliteInfo.primaryCode });
          },
        },
      ),
    );

    expect(value).toBe("flushed");
    expect(attempts).toBe(3);
    expect(retryAttempts).toEqual([
      { attempt: 1, delayMs: 0, primaryCode: 14 },
      { attempt: 2, delayMs: 0, primaryCode: 14 },
    ]);
  });

  it("fails immediately on non-retryable errors without consuming retries", async () => {
    let attempts = 0;
    const result = await Effect.runPromise(
      withSqliteTransientWriteRetry(
        Effect.suspend(() => {
          attempts += 1;
          return Effect.fail(makeNodeSqliteError(19, "UNIQUE constraint failed"));
        }),
        { delaysMs: [0, 0, 0] },
      ).pipe(Effect.result),
    );

    expect(Result.isFailure(result)).toBe(true);
    expect(attempts).toBe(1);
  });

  it("stops after exhausting bounded retries and prevents nested retry amplification", async () => {
    let innerAttempts = 0;
    let outerRetries = 0;

    const inner = withSqliteTransientWriteRetry(
      Effect.suspend(() => {
        innerAttempts += 1;
        return Effect.fail(
          new SqlError({
            cause: makeNodeSqliteError(14, "unable to open database file"),
            message: "Failed to execute statement",
          }),
        );
      }),
      { delaysMs: [0, 0] },
    );

    const outer = withSqliteTransientWriteRetry(
      inner.pipe(Effect.mapError(toPersistenceSqlError("outer.write"))),
      {
        delaysMs: [0, 0, 0],
        onRetry: () => {
          outerRetries += 1;
        },
      },
    );

    const result = await Effect.runPromise(outer.pipe(Effect.result));
    expect(Result.isFailure(result)).toBe(true);
    // 1 initial + 2 inner retries = 3 total attempts; outer sees exhausted marker and does not multiply retries.
    expect(innerAttempts).toBe(3);
    expect(outerRetries).toBe(0);
    if (Result.isFailure(result)) {
      expect(hasExhaustedSqliteTransientRetries(result.failure)).toBe(true);
    }
  });

  it("respects already-marked exhausted errors even when wrapped inside a new cause chain", () => {
    const root = markSqliteTransientRetriesExhausted(makeNodeSqliteError(14, "cantopen"));
    const wrapped = toPersistenceSqlError("wrapped")(new SqlError({ cause: root, message: "sql" }));
    expect(hasExhaustedSqliteTransientRetries(wrapped)).toBe(true);
  });

  it("marks inner shouldRetry veto as exhausted so outer retry wrappers cannot override it", async () => {
    let innerAttempts = 0;
    let outerRetries = 0;

    const inner = withSqliteTransientWriteRetry(
      Effect.suspend(() => {
        innerAttempts += 1;
        return Effect.fail(
          new SqlError({
            cause: makeNodeSqliteError(13, "database or disk is full"),
            message: "Failed to execute statement",
          }),
        );
      }),
      {
        delaysMs: [0, 0, 0],
        shouldRetry: () => false,
      },
    );

    const outer = withSqliteTransientWriteRetry(
      inner.pipe(Effect.mapError(toPersistenceSqlError("outer.append"))),
      {
        delaysMs: [0, 0, 0],
        onRetry: () => {
          outerRetries += 1;
        },
      },
    );

    const result = await Effect.runPromise(outer.pipe(Effect.result));
    expect(Result.isFailure(result)).toBe(true);
    expect(innerAttempts).toBe(1);
    expect(outerRetries).toBe(0);
    if (Result.isFailure(result)) {
      expect(hasExhaustedSqliteTransientRetries(result.failure)).toBe(true);
    }
  });
});
