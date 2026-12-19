/**
 * Bounded transient retry helpers for SQLite write/flush paths.
 *
 * Treats transient SQLite availability/contention/temp-file codes:
 * - 5  (SQLITE_BUSY)
 * - 6  (SQLITE_LOCKED)
 * - 10 (SQLITE_IOERR)
 * - 13 (SQLITE_FULL)
 * - 14 (SQLITE_CANTOPEN, including extended codes like SQLITE_CANTOPEN_NOTEMPDIR
 *       and SQLITE_CANTOPEN_DIRTYWAL during transient WAL/temp-file open failures)
 *
 * Permanent schema, constraint, permission, read-only, or corruption errors fail
 * immediately without retry.
 */
import * as Effect from "effect/Effect";

export const SQLITE_TRANSIENT_PRIMARY_CODES = {
  BUSY: 5,
  LOCKED: 6,
  IOERR: 10,
  FULL: 13,
  CANTOPEN: 14,
} as const;

export const RETRYABLE_SQLITE_PRIMARY_CODES: ReadonlySet<number> = new Set<number>(
  Object.values(SQLITE_TRANSIENT_PRIMARY_CODES),
);

/** Default bounded backoff schedule (~430ms total ceiling across 4 retries). */
export const DEFAULT_SQLITE_TRANSIENT_RETRY_DELAYS_MS: ReadonlyArray<number> = [15, 45, 120, 250];

const RETRYABLE_SQLITE_CODE_NAME_PATTERNS: ReadonlyArray<readonly [RegExp, number]> = [
  [/\bSQLITE_BUSY(?:_[A-Z0-9_]+)?\b/i, SQLITE_TRANSIENT_PRIMARY_CODES.BUSY],
  [/\bSQLITE_LOCKED(?:_[A-Z0-9_]+)?\b/i, SQLITE_TRANSIENT_PRIMARY_CODES.LOCKED],
  [/\bSQLITE_IOERR(?:_[A-Z0-9_]+)?\b/i, SQLITE_TRANSIENT_PRIMARY_CODES.IOERR],
  [/\bSQLITE_FULL(?:_[A-Z0-9_]+)?\b/i, SQLITE_TRANSIENT_PRIMARY_CODES.FULL],
  [/\bSQLITE_CANTOPEN(?:_[A-Z0-9_]+)?\b/i, SQLITE_TRANSIENT_PRIMARY_CODES.CANTOPEN],
];

const RETRYABLE_SQLITE_MESSAGE_PATTERNS: ReadonlyArray<readonly [RegExp, number]> = [
  [/database(?: table)? is locked/i, SQLITE_TRANSIENT_PRIMARY_CODES.BUSY],
  [/disk i\/o error/i, SQLITE_TRANSIENT_PRIMARY_CODES.IOERR],
  [/database or disk is full/i, SQLITE_TRANSIENT_PRIMARY_CODES.FULL],
  [/unable to open (?:a temporary )?database file/i, SQLITE_TRANSIENT_PRIMARY_CODES.CANTOPEN],
];

const exhaustedTransientRetryErrors = new WeakSet<object>();

export interface SqliteErrorInfo {
  readonly primaryCode: number | null;
  readonly extendedCode: number | null;
  readonly codeName: string | null;
}

function toPrimarySqliteCode(code: number): number | null {
  if (!Number.isSafeInteger(code) || code <= 0) {
    return null;
  }
  const primary = code & 0xff;
  return primary > 0 ? primary : null;
}

function isLikelySqliteRecord(
  record: Record<string, unknown>,
  insideSqliteErrorWrapper: boolean,
): boolean {
  if (insideSqliteErrorWrapper) return true;
  if (typeof record.errcode === "number" || typeof record.extendedCode === "number") return true;
  if (typeof record.sqliteCode === "number") return true;
  if (typeof record.code === "string") {
    if (record.code === "ERR_SQLITE_ERROR" || record.code.toUpperCase().startsWith("SQLITE_")) {
      return true;
    }
  }
  if (typeof record.name === "string" && /sqlite/i.test(record.name)) return true;
  if (
    typeof record._tag === "string" &&
    (record._tag === "SqlError" || record._tag === "PersistenceSqlError")
  ) {
    return true;
  }
  return false;
}

function matchCodeString(value: string): { primaryCode: number; codeName: string } | null {
  for (const [pattern, primaryCode] of RETRYABLE_SQLITE_CODE_NAME_PATTERNS) {
    const match = pattern.exec(value);
    if (match) {
      return { primaryCode, codeName: match[0].toUpperCase() };
    }
  }
  return null;
}

function matchMessageString(value: string): number | null {
  const byCodeName = matchCodeString(value);
  if (byCodeName !== null) return byCodeName.primaryCode;
  for (const [pattern, primaryCode] of RETRYABLE_SQLITE_MESSAGE_PATTERNS) {
    if (pattern.test(value)) {
      return primaryCode;
    }
  }
  return null;
}

/**
 * Inspects an error and its `.cause` chain (including Effect `SqlError` and
 * `PersistenceSqlError` wrappers) to extract any underlying SQLite primary/extended
 * result code.
 */
export function extractSqliteErrorInfo(error: unknown): SqliteErrorInfo {
  const seen = new Set<unknown>();
  const queue: Array<{ readonly value: unknown; readonly insideSqliteWrapper: boolean }> = [
    { value: error, insideSqliteWrapper: false },
  ];

  let fallbackCodeName: string | null = null;
  let fallbackPrimaryFromMessage: number | null = null;

  for (let head = 0; head < queue.length; head += 1) {
    const entry = queue[head]!;
    const current = entry.value;
    if (current === null || current === undefined || seen.has(current)) {
      continue;
    }

    if (typeof current === "string") {
      const codeMatch = matchCodeString(current);
      if (codeMatch !== null && fallbackPrimaryFromMessage === null) {
        fallbackPrimaryFromMessage = codeMatch.primaryCode;
        fallbackCodeName = codeMatch.codeName;
      } else if (fallbackPrimaryFromMessage === null) {
        fallbackPrimaryFromMessage = matchMessageString(current);
      }
      continue;
    }

    if (typeof current !== "object") {
      continue;
    }
    seen.add(current);

    const record = current as Record<string, unknown>;
    const insideWrapper = isLikelySqliteRecord(record, entry.insideSqliteWrapper);

    const explicitNumericCodes: ReadonlyArray<unknown> = [
      record.errcode,
      record.extendedCode,
      record.sqliteCode,
      ...(insideWrapper ? [record.errno] : []),
      ...(typeof record.code === "number" && insideWrapper ? [record.code] : []),
    ];
    for (const candidate of explicitNumericCodes) {
      if (typeof candidate === "number") {
        const primaryCode = toPrimarySqliteCode(candidate);
        if (primaryCode !== null) {
          const codeName =
            typeof record.code === "string" && record.code.toUpperCase().startsWith("SQLITE_")
              ? record.code.toUpperCase()
              : typeof record.errstr === "string"
                ? record.errstr
                : null;
          return {
            primaryCode,
            extendedCode: candidate,
            codeName,
          };
        }
      }
    }

    if (typeof record.code === "string") {
      const codeMatch = matchCodeString(record.code);
      if (codeMatch !== null) {
        return {
          primaryCode: codeMatch.primaryCode,
          extendedCode: null,
          codeName: codeMatch.codeName,
        };
      }
      if (record.code.toUpperCase().startsWith("SQLITE_") && fallbackCodeName === null) {
        fallbackCodeName = record.code.toUpperCase();
      }
    }

    for (const textField of [record.errstr, record.message, record.detail]) {
      if (typeof textField === "string") {
        const codeMatch = matchCodeString(textField);
        if (codeMatch !== null) {
          fallbackPrimaryFromMessage ??= codeMatch.primaryCode;
          fallbackCodeName ??= codeMatch.codeName;
        } else {
          const msgCode = matchMessageString(textField);
          if (msgCode !== null) {
            fallbackPrimaryFromMessage ??= msgCode;
          }
        }
      }
    }

    if ("cause" in record && record.cause !== undefined) {
      queue.push({ value: record.cause, insideSqliteWrapper: insideWrapper });
    }
    if ("reason" in record && record.reason !== undefined) {
      queue.push({ value: record.reason, insideSqliteWrapper: insideWrapper });
    }
    if ("error" in record && record.error !== undefined) {
      queue.push({ value: record.error, insideSqliteWrapper: insideWrapper });
    }
  }

  return {
    primaryCode: fallbackPrimaryFromMessage,
    extendedCode: null,
    codeName: fallbackCodeName,
  };
}

/**
 * Returns true if the error represents SQLite code 14 (`SQLITE_CANTOPEN` or any
 * `SQLITE_CANTOPEN_*` extended code/message).
 */
export function isSqliteCantOpenError(error: unknown): boolean {
  const info = extractSqliteErrorInfo(error);
  if (info.primaryCode === SQLITE_TRANSIENT_PRIMARY_CODES.CANTOPEN) {
    return true;
  }
  return info.codeName !== null && info.codeName.startsWith("SQLITE_CANTOPEN");
}

/**
 * Returns true when an error is a retryable transient SQLite error
 * (`SQLITE_BUSY`=5, `SQLITE_LOCKED`=6, `SQLITE_IOERR`=10, `SQLITE_FULL`=13,
 * `SQLITE_CANTOPEN`=14, including their extended result codes).
 */
export function isRetryableSqliteTransientError(error: unknown): boolean {
  const info = extractSqliteErrorInfo(error);
  return info.primaryCode !== null && RETRYABLE_SQLITE_PRIMARY_CODES.has(info.primaryCode);
}

/** Marks an error object as having already exhausted an inner transient retry budget. */
export function markSqliteTransientRetriesExhausted<E>(error: E): E {
  if (error !== null && typeof error === "object") {
    exhaustedTransientRetryErrors.add(error as object);
  }
  return error;
}

/** Checks whether this error or any wrapped cause already exhausted transient retries. */
export function hasExhaustedSqliteTransientRetries(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== null && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    if (exhaustedTransientRetryErrors.has(current)) {
      return true;
    }
    const record = current as Record<string, unknown>;
    current = record.cause ?? record.reason ?? record.error;
  }
  return false;
}

export interface SqliteTransientRetryAttemptInfo<E = unknown> {
  readonly attempt: number;
  readonly maxRetries: number;
  readonly delayMs: number;
  readonly error: E;
  readonly sqliteInfo: SqliteErrorInfo;
}

export interface SqliteTransientWriteRetryOptions<E = unknown> {
  readonly operation?: string | undefined;
  readonly delaysMs?: ReadonlyArray<number> | undefined;
  readonly shouldRetry?: ((error: E) => boolean) | undefined;
  readonly onRetry?: ((info: SqliteTransientRetryAttemptInfo<E>) => void) | undefined;
}

/**
 * Interruptible wall-clock delay for low-level SQLite retry backoff.
 * Uses a cancellable timer rather than Effect's Clock service so internal
 * persistence retries never deadlock under `@effect/vitest`'s `TestClock`.
 */
function sleepWallClockMs(delayMs: number): Effect.Effect<void> {
  if (delayMs <= 0) {
    return Effect.void;
  }
  return Effect.callback<void>((resume) => {
    const timer = setTimeout(() => {
      resume(Effect.void);
    }, delayMs);
    return Effect.sync(() => {
      clearTimeout(timer);
    });
  });
}

/**
 * Retries a SQLite write/flush Effect on transient SQLite errors (codes 5, 6, 10,
 * 13, 14) using bounded delays. Prevents nested retry amplification when an inner
 * SQLite client layer has already exhausted its retry budget.
 */
export function withSqliteTransientWriteRetry<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: SqliteTransientWriteRetryOptions<E> = {},
): Effect.Effect<A, E, R> {
  const delaysMs = options.delaysMs ?? DEFAULT_SQLITE_TRANSIENT_RETRY_DELAYS_MS;
  const maxRetries = delaysMs.length;
  const shouldRetry = options.shouldRetry ?? ((error: E) => isRetryableSqliteTransientError(error));

  const runAttempt = (attempt: number): Effect.Effect<A, E, R> =>
    effect.pipe(
      Effect.catch((error) => {
        if (hasExhaustedSqliteTransientRetries(error)) {
          return Effect.fail(error);
        }
        if (!shouldRetry(error)) {
          // If an inner layer explicitly vetoed an otherwise transient SQLite error
          // (for example because an active transaction rolled back or transaction
          // state is unobservable), mark it non-retryable so outer wrappers cannot
          // override the safety veto.
          return Effect.fail(
            isRetryableSqliteTransientError(error)
              ? markSqliteTransientRetriesExhausted(error)
              : error,
          );
        }
        if (attempt >= maxRetries) {
          return Effect.fail(markSqliteTransientRetriesExhausted(error));
        }
        const rawDelay = delaysMs[attempt] ?? 0;
        const delayMs = Number.isFinite(rawDelay) && rawDelay > 0 ? Math.floor(rawDelay) : 0;
        const sqliteInfo = extractSqliteErrorInfo(error);
        options.onRetry?.({
          attempt: attempt + 1,
          maxRetries,
          delayMs,
          error,
          sqliteInfo,
        });
        const logRetry = options.operation
          ? Effect.logWarning("Retrying transient SQLite error", {
              operation: options.operation,
              attempt: attempt + 1,
              maxRetries,
              delayMs,
              sqlitePrimaryCode: sqliteInfo.primaryCode,
              sqliteExtendedCode: sqliteInfo.extendedCode,
              sqliteCodeName: sqliteInfo.codeName,
            })
          : Effect.void;
        return logRetry.pipe(
          Effect.andThen(sleepWallClockMs(delayMs)),
          Effect.andThen(runAttempt(attempt + 1)),
        );
      }),
    );

  return runAttempt(0);
}
