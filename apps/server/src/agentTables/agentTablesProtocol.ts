// FILE: agentTablesProtocol.ts
// Purpose: Zero-dependency constants, identifier validators, and NDJSON RPC types shared by host and worker.
// Layer: Server agent tables (pure Node/TS, safe for bare Node worker execution)

/** Beta feature key aligned with `BETA_ONLY_FEATURES` in `@qooqi/shared/betaFeatures`. */
export const AGENT_TABLES_BETA_FEATURE_KEY = "agentTables";

/** Directory under `<qooqiHome>/userdata/` storing per-scope agent SQLite files. */
export const AGENT_TABLES_DIR_NAME = "agent-tables";

/** Internal per-scope ownership & sharing metadata table (never directly mutable by callers). */
export const AGENT_TABLES_OWNERS_TABLE = "_qooqi_table_owners";

/** Reserved internal table name prefix (blocked for caller DDL/DML/reads). */
export const AGENT_TABLES_RESERVED_PREFIX = "_qooqi_";

/** SQLite internal table prefix (blocked for caller writes/DDL). */
export const SQLITE_INTERNAL_PREFIX = "sqlite_";

/** Default hard wall-clock timeout per query (ms). */
export const DEFAULT_QUERY_TIMEOUT_MS = 5_000;

/** Minimum allowed per-query timeout (ms). */
export const MIN_QUERY_TIMEOUT_MS = 50;

/** Maximum allowed per-query timeout (ms). */
export const MAX_QUERY_TIMEOUT_MS = 30_000;

/** Hard maximum rows returned per query page. */
export const MAX_ROWS_PER_PAGE = 500;

/** Hard maximum serialized JSON bytes for `rows` per query page (32 KiB). */
export const MAX_BYTES_PER_PAGE = 32 * 1024;

/** Minimum configurable byte cap for callers/tests. */
export const MIN_BYTES_PER_PAGE = 64;

/** Maximum SQL text length accepted per statement (64 KiB). */
export const MAX_SQL_LENGTH = 64 * 1024;

/** Maximum number of bound SQL parameters per statement. */
export const MAX_SQL_PARAMS = 1_000;

/** Maximum size of a single NDJSON RPC frame (1 MiB). */
export const MAX_RPC_MESSAGE_BYTES = 1024 * 1024;

/** SQLite `PRAGMA max_page_count` (~256 MiB at default 4 KiB page size). */
export const SQLITE_MAX_PAGE_COUNT = 65_536;

/** SQLite `PRAGMA busy_timeout` in milliseconds. */
export const SQLITE_BUSY_TIMEOUT_MS = 2_000;

/** Allowed virtual table modules in `CREATE VIRTUAL TABLE`. */
export const ALLOWED_VTABLE_MODULES = new Set(["fts5", "rtree"] as const);

export type AllowedVTableModule = "fts5" | "rtree";

export type AgentTableAccessLevel = "read" | "write" | "admin";

export interface AgentTableShareGrant {
  readonly ownerId: string;
  readonly access: AgentTableAccessLevel;
}

export type AgentTablesSqlParam = null | number | string | boolean;

export type AgentTablesSqlParams =
  | readonly AgentTablesSqlParam[]
  | Readonly<Record<string, AgentTablesSqlParam>>;

export type AgentTablesTruncationReason = "max_rows" | "max_bytes";

export interface AgentTablesQueryInput {
  readonly scopeId: string;
  readonly ownerId: string;
  readonly sql: string;
  readonly params?: AgentTablesSqlParams | undefined;
  readonly maxRows?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly offset?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface AgentTablesQueryResult {
  readonly columns: readonly string[];
  readonly rows: readonly Record<string, unknown>[];
  readonly rowCount: number;
  readonly changes: number;
  readonly lastInsertRowid: number | string | null;
  readonly truncated: boolean;
  readonly truncationReason?: AgentTablesTruncationReason | undefined;
  readonly nextOffset?: number | undefined;
  readonly bytes: number;
}

export interface AgentTablesTableSummary {
  readonly name: string;
  readonly type: "table" | "vtable";
  readonly vtableModule: AllowedVTableModule | null;
  readonly ownerId: string;
  readonly access: "owner" | AgentTableAccessLevel;
  readonly sharedWith: readonly AgentTableShareGrant[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AgentTablesColumnInfo {
  readonly cid: number;
  readonly name: string;
  readonly type: string;
  readonly notnull: boolean;
  readonly defaultValue: string | null;
  readonly pk: number;
}

export interface AgentTablesListTablesInput {
  readonly scopeId: string;
  readonly ownerId: string;
  readonly timeoutMs?: number | undefined;
}

export interface AgentTablesDescribeTableInput {
  readonly scopeId: string;
  readonly ownerId: string;
  readonly tableName: string;
  readonly timeoutMs?: number | undefined;
}

export interface AgentTablesDescribeTableResult {
  readonly table: AgentTablesTableSummary;
  readonly columns: readonly AgentTablesColumnInfo[];
}

export interface AgentTablesShareTableInput {
  readonly scopeId: string;
  readonly ownerId: string;
  readonly tableName: string;
  readonly targetOwnerId: string;
  readonly access: AgentTableAccessLevel;
  readonly timeoutMs?: number | undefined;
}

export interface AgentTablesUnshareTableInput {
  readonly scopeId: string;
  readonly ownerId: string;
  readonly tableName: string;
  readonly targetOwnerId: string;
  readonly timeoutMs?: number | undefined;
}

export type AgentTablesErrorCode =
  | "FEATURE_DISABLED"
  | "INVALID_SCOPE_ID"
  | "INVALID_OWNER_ID"
  | "INVALID_TABLE_NAME"
  | "INVALID_INPUT"
  | "PATH_CONTAINMENT_VIOLATION"
  | "SQL_NOT_ALLOWED"
  | "PERMISSION_DENIED"
  | "NOT_FOUND"
  | "QUERY_TIMEOUT"
  | "SQLITE_ERROR"
  | "WORKER_UNAVAILABLE"
  | "PROTOCOL_ERROR"
  | "SERVICE_CLOSED";

// Structured NDJSON RPC wire types between host manager and out-of-process worker.
export type WorkerRpcRequest =
  | {
      readonly id: string;
      readonly op: "query";
      readonly ownerId: string;
      readonly sql: string;
      readonly params?: AgentTablesSqlParams | undefined;
      readonly maxRows: number;
      readonly maxBytes: number;
      readonly offset: number;
    }
  | {
      readonly id: string;
      readonly op: "listTables";
      readonly ownerId: string;
    }
  | {
      readonly id: string;
      readonly op: "describeTable";
      readonly ownerId: string;
      readonly tableName: string;
    }
  | {
      readonly id: string;
      readonly op: "shareTable";
      readonly ownerId: string;
      readonly tableName: string;
      readonly targetOwnerId: string;
      readonly access: AgentTableAccessLevel;
    }
  | {
      readonly id: string;
      readonly op: "unshareTable";
      readonly ownerId: string;
      readonly tableName: string;
      readonly targetOwnerId: string;
    }
  | {
      readonly id: string;
      readonly op: "shutdown";
    };

export type WorkerRpcMessage =
  | {
      readonly type: "ready";
      readonly pid: number;
      readonly scopeId: string;
    }
  | {
      readonly type: "response";
      readonly id: string;
      readonly ok: true;
      readonly result: unknown;
    }
  | {
      readonly type: "response";
      readonly id: string;
      readonly ok: false;
      readonly code: AgentTablesErrorCode;
      readonly message: string;
    };

const IDENTIFIER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ACCESS_LEVELS = new Set<string>(["read", "write", "admin"]);

export function isValidScopeId(value: string): boolean {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 64 &&
    !value.includes("\0") &&
    !value.includes("..") &&
    !value.includes("/") &&
    !value.includes("\\") &&
    IDENTIFIER_ID_PATTERN.test(value)
  );
}

export function isValidOwnerId(value: string): boolean {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 64 &&
    !value.includes("\0") &&
    IDENTIFIER_ID_PATTERN.test(value)
  );
}

export function isValidShareTargetOwnerId(value: string): boolean {
  return value === "*" || isValidOwnerId(value);
}

export function isValidAccessLevel(value: string): value is AgentTableAccessLevel {
  return ACCESS_LEVELS.has(value);
}

export function isReservedTableName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith(SQLITE_INTERNAL_PREFIX) || lower.startsWith(AGENT_TABLES_RESERVED_PREFIX);
}

export function validateTableNameValue(name: string): string | null {
  if (typeof name !== "string") return "Table name must be a string.";
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > 128) {
    return "Table name must be between 1 and 128 characters.";
  }
  if (trimmed.includes("\0") || trimmed.includes("\n") || trimmed.includes("\r")) {
    return "Table name contains forbidden control characters.";
  }
  if (isReservedTableName(trimmed)) {
    return `Table name "${trimmed}" uses a reserved internal prefix.`;
  }
  return null;
}

export function clampMaxRows(value: number | undefined): number {
  if (value === undefined) return MAX_ROWS_PER_PAGE;
  if (!Number.isFinite(value)) return MAX_ROWS_PER_PAGE;
  return Math.max(1, Math.min(MAX_ROWS_PER_PAGE, Math.floor(value)));
}

export function clampMaxBytes(value: number | undefined): number {
  if (value === undefined) return MAX_BYTES_PER_PAGE;
  if (!Number.isFinite(value)) return MAX_BYTES_PER_PAGE;
  return Math.max(MIN_BYTES_PER_PAGE, Math.min(MAX_BYTES_PER_PAGE, Math.floor(value)));
}

export function clampTimeoutMs(value: number | undefined, fallback: number): number {
  const raw = value ?? fallback;
  if (!Number.isFinite(raw)) return fallback;
  return Math.max(MIN_QUERY_TIMEOUT_MS, Math.min(MAX_QUERY_TIMEOUT_MS, Math.floor(raw)));
}

export function validateSqlParams(
  params: AgentTablesSqlParams | undefined,
): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  if (params === undefined) return { ok: true };
  if (Array.isArray(params)) {
    if (params.length > MAX_SQL_PARAMS) {
      return { ok: false, message: `Too many SQL parameters (max ${MAX_SQL_PARAMS}).` };
    }
    for (let i = 0; i < params.length; i += 1) {
      const value = params[i];
      if (!isValidSqlParamValue(value)) {
        return { ok: false, message: `Unsupported SQL parameter value at index ${i}.` };
      }
    }
    return { ok: true };
  }
  if (typeof params === "object" && params !== null) {
    const entries = Object.entries(params);
    if (entries.length > MAX_SQL_PARAMS) {
      return { ok: false, message: `Too many SQL parameters (max ${MAX_SQL_PARAMS}).` };
    }
    for (const [key, value] of entries) {
      if (key.length === 0 || key.length > 128 || key.includes("\0")) {
        return { ok: false, message: "Invalid named SQL parameter key." };
      }
      if (!isValidSqlParamValue(value)) {
        return { ok: false, message: `Unsupported SQL parameter value for key "${key}".` };
      }
    }
    return { ok: true };
  }
  return { ok: false, message: "SQL parameters must be an array or plain object." };
}

function isValidSqlParamValue(value: unknown): value is AgentTablesSqlParam {
  if (value === null) return true;
  if (typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  return false;
}
