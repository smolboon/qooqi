// FILE: agentTablesWorker.ts
// Purpose: Isolated out-of-process node:sqlite worker for a single agent-tables scope DB.
// Layer: Server agent tables worker (zero external deps, zero sync fs, NDJSON stdio RPC)

import path from "node:path";
import { DatabaseSync, constants as sqliteConstants, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";

import {
  AgentTablesPathError,
  ensurePrivateScopeDbFile,
  resolveContainedScopeDbPath,
  tightenScopeDbSidecarPermissions,
} from "./agentTablesPaths.ts";
import {
  AGENT_TABLES_OWNERS_TABLE,
  AGENT_TABLES_RESERVED_PREFIX,
  ALLOWED_VTABLE_MODULES,
  MAX_RPC_MESSAGE_BYTES,
  SQLITE_BUSY_TIMEOUT_MS,
  SQLITE_INTERNAL_PREFIX,
  SQLITE_MAX_PAGE_COUNT,
  clampMaxBytes,
  clampMaxRows,
  isValidAccessLevel,
  isValidOwnerId,
  isValidScopeId,
  isValidShareTargetOwnerId,
  validateSqlParams,
  validateTableNameValue,
  type AgentTableAccessLevel,
  type AgentTableShareGrant,
  type AgentTablesColumnInfo,
  type AgentTablesDescribeTableResult,
  type AgentTablesErrorCode,
  type AgentTablesQueryResult,
  type AgentTablesSqlParam,
  type AgentTablesSqlParams,
  type AgentTablesTableSummary,
  type AgentTablesTruncationReason,
  type AllowedVTableModule,
  type WorkerRpcMessage,
  type WorkerRpcRequest,
} from "./agentTablesProtocol.ts";
import { validateAndClassifySql, type ClassifiedSqlStatement } from "./sqlGuard.ts";

const FTS5_SHADOW_SUFFIXES = ["_data", "_idx", "_content", "_docsize", "_config"] as const;
const RTREE_SHADOW_SUFFIXES = ["_node", "_rowid", "_parent"] as const;
const SAFE_BUILT_IN_TVFS = new Set(["json_each", "json_tree"]);

const ACCESS_RANK: Readonly<Record<"owner" | AgentTableAccessLevel, number>> = {
  read: 1,
  write: 2,
  admin: 3,
  owner: 4,
};

interface OwnerRecord {
  readonly tableName: string;
  readonly lowerName: string;
  readonly ownerId: string;
  readonly sharedWith: readonly AgentTableShareGrant[];
  readonly vtableModule: AllowedVTableModule | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface OwnersSnapshot {
  readonly byLowerName: ReadonlyMap<string, OwnerRecord>;
  readonly shadowByLowerName: ReadonlyMap<string, OwnerRecord>;
}

interface ResolvedOwnership {
  readonly record: OwnerRecord;
  readonly isShadow: boolean;
}

interface DenialCapture {
  code: "PERMISSION_DENIED" | "SQL_NOT_ALLOWED";
  reason: string;
}

type AuthorizerState =
  | { readonly mode: "deny" }
  | { readonly mode: "internal" }
  | {
      readonly mode: "caller";
      readonly ownerId: string;
      readonly statement: ClassifiedSqlStatement;
      readonly owners: OwnersSnapshot;
      denial: DenialCapture | null;
    };

class WorkerOpError extends Error {
  readonly code: AgentTablesErrorCode;

  constructor(code: AgentTablesErrorCode, message: string) {
    super(message);
    this.name = "WorkerOpError";
    this.code = code;
  }
}

function shadowSuffixesFor(module: AllowedVTableModule): readonly string[] {
  return module === "fts5" ? FTS5_SHADOW_SUFFIXES : RTREE_SHADOW_SUFFIXES;
}

function isShadowOfVtable(
  candidateLower: string,
  vtableLower: string,
  module: AllowedVTableModule,
): boolean {
  for (const suffix of shadowSuffixesFor(module)) {
    if (candidateLower === `${vtableLower}${suffix}`) return true;
  }
  return false;
}

function resolveOwnership(
  tableNameLower: string,
  owners: OwnersSnapshot,
): ResolvedOwnership | null {
  const direct = owners.byLowerName.get(tableNameLower);
  if (direct) return { record: direct, isShadow: false };
  const shadow = owners.shadowByLowerName.get(tableNameLower);
  if (shadow) return { record: shadow, isShadow: true };
  return null;
}

function effectiveAccessFor(
  record: OwnerRecord,
  callerOwnerId: string,
): "owner" | AgentTableAccessLevel | null {
  if (record.ownerId === callerOwnerId) return "owner";
  let best: AgentTableAccessLevel | null = null;
  for (const grant of record.sharedWith) {
    if (grant.ownerId !== callerOwnerId && grant.ownerId !== "*") continue;
    if (best === null || ACCESS_RANK[grant.access] > ACCESS_RANK[best]) {
      best = grant.access;
    }
  }
  return best;
}

function hasRequiredAccess(
  record: OwnerRecord,
  callerOwnerId: string,
  required: AgentTableAccessLevel,
): boolean {
  const effective = effectiveAccessFor(record, callerOwnerId);
  if (effective === null) return false;
  return ACCESS_RANK[effective] >= ACCESS_RANK[required];
}

function parseSharedWithJson(raw: unknown): readonly AgentTableShareGrant[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const grants: AgentTableShareGrant[] = [];
    for (const entry of parsed) {
      if (
        typeof entry === "object" &&
        entry !== null &&
        "ownerId" in entry &&
        "access" in entry &&
        typeof entry.ownerId === "string" &&
        typeof entry.access === "string" &&
        isValidShareTargetOwnerId(entry.ownerId) &&
        isValidAccessLevel(entry.access)
      ) {
        grants.push({ ownerId: entry.ownerId, access: entry.access });
      }
    }
    return grants;
  } catch {
    return [];
  }
}

function isCatalogTable(lower: string): boolean {
  return lower === "sqlite_master" || lower === "sqlite_schema" || lower === "sqlite_sequence";
}

function normalizeSqlOutputValue(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "bigint") {
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber) ? asNumber : value.toString();
  }
  if (value instanceof Uint8Array) {
    return { __encoding: "base64", data: Buffer.from(value).toString("base64") };
  }
  return String(value);
}

function normalizeSqlOutputRow(row: Record<string, unknown>): Record<string, unknown> {
  const plain: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    plain[key] = normalizeSqlOutputValue(value);
  }
  return plain;
}

function toSqliteInputValue(value: AgentTablesSqlParam): SQLInputValue {
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

function normalizeRowid(value: number | bigint | undefined): number | string | null {
  if (value === undefined) return null;
  if (typeof value === "bigint") {
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber) ? asNumber : value.toString();
  }
  return Number.isFinite(value) ? value : null;
}

function toTableSummary(
  record: OwnerRecord,
  callerOwnerId: string,
): AgentTablesTableSummary | null {
  const access = effectiveAccessFor(record, callerOwnerId);
  if (access === null) return null;
  return {
    name: record.tableName,
    type: record.vtableModule !== null ? "vtable" : "table",
    vtableModule: record.vtableModule,
    ownerId: record.ownerId,
    access,
    sharedWith: record.ownerId === callerOwnerId ? record.sharedWith : [],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export class SandboxedScopeDatabase {
  private readonly dbPath: string;
  private readonly db: DatabaseSync;
  private authState: AuthorizerState = { mode: "deny" };

  private constructor(dbPath: string, db: DatabaseSync) {
    this.dbPath = dbPath;
    this.db = db;
  }

  static async open(rootDir: string, scopeId: string): Promise<SandboxedScopeDatabase> {
    const { dbPath } = await resolveContainedScopeDbPath(rootDir, scopeId);
    await ensurePrivateScopeDbFile(dbPath);

    const db = new DatabaseSync(dbPath, {
      allowExtension: false,
      defensive: true,
      enableForeignKeyConstraints: true,
      enableDoubleQuotedStringLiterals: false,
      timeout: SQLITE_BUSY_TIMEOUT_MS,
    });
    if (typeof db.enableDefensive === "function") {
      db.enableDefensive(true);
    }

    const instance = new SandboxedScopeDatabase(dbPath, db);
    instance.bootstrap();
    await tightenScopeDbSidecarPermissions(dbPath);
    return instance;
  }

  private bootstrap(): void {
    this.db.exec(`
      PRAGMA trusted_schema = OFF;
      PRAGMA max_page_count = ${SQLITE_MAX_PAGE_COUNT};
      PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = DELETE;
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ${AGENT_TABLES_OWNERS_TABLE} (
        table_name TEXT PRIMARY KEY COLLATE NOCASE,
        owner_id TEXT NOT NULL,
        shared_with_json TEXT NOT NULL DEFAULT '[]',
        vtable_module TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    this.db.setAuthorizer((actionCode, arg1, arg2, dbName, triggerOrView) =>
      this.authorize(actionCode, arg1, arg2, dbName, triggerOrView),
    );
  }

  close(): void {
    if (this.db.isOpen) {
      this.db.close();
    }
  }

  inspectSecurityPragmas(): {
    readonly trustedSchema: number;
    readonly maxPageCount: number;
    readonly busyTimeout: number;
    readonly foreignKeys: number;
  } {
    return this.withInternalAuth(() => {
      const trustedSchema = Number(
        (this.db.prepare("PRAGMA trusted_schema").get() as { trusted_schema?: unknown })
          ?.trusted_schema ?? -1,
      );
      const maxPageCount = Number(
        (this.db.prepare("PRAGMA max_page_count").get() as { max_page_count?: unknown })
          ?.max_page_count ?? -1,
      );
      const busyTimeout = Number(
        (this.db.prepare("PRAGMA busy_timeout").get() as { timeout?: unknown })?.timeout ?? -1,
      );
      const foreignKeys = Number(
        (this.db.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: unknown })
          ?.foreign_keys ?? -1,
      );
      return { trustedSchema, maxPageCount, busyTimeout, foreignKeys };
    });
  }

  private withInternalAuth<T>(fn: () => T): T {
    const previous = this.authState;
    this.authState = { mode: "internal" };
    try {
      return fn();
    } finally {
      this.authState = previous;
    }
  }

  private withCallerAuth<T>(
    ownerId: string,
    statement: ClassifiedSqlStatement,
    owners: OwnersSnapshot,
    fn: () => T,
  ): { readonly value?: T; readonly denial: DenialCapture | null; readonly error?: unknown } {
    const state: Extract<AuthorizerState, { readonly mode: "caller" }> = {
      mode: "caller",
      ownerId,
      statement,
      owners,
      denial: null,
    };
    const previous = this.authState;
    this.authState = state;
    try {
      const value = fn();
      return { value, denial: state.denial };
    } catch (error) {
      return { denial: state.denial, error };
    } finally {
      this.authState = previous;
    }
  }

  private loadOwnersSnapshot(): OwnersSnapshot {
    return this.withInternalAuth(() => {
      const rows = this.db
        .prepare(
          `SELECT table_name, owner_id, shared_with_json, vtable_module, created_at, updated_at FROM ${AGENT_TABLES_OWNERS_TABLE}`,
        )
        .all();
      const byLowerName = new Map<string, OwnerRecord>();
      const shadowByLowerName = new Map<string, OwnerRecord>();
      for (const row of rows) {
        const tableName = String(row.table_name ?? "");
        const ownerId = String(row.owner_id ?? "");
        if (!tableName || !ownerId) continue;
        const rawMod =
          typeof row.vtable_module === "string" ? row.vtable_module.toLowerCase() : null;
        const vtableModule =
          rawMod !== null && ALLOWED_VTABLE_MODULES.has(rawMod as AllowedVTableModule)
            ? (rawMod as AllowedVTableModule)
            : null;
        const lowerName = tableName.toLowerCase();
        const record: OwnerRecord = {
          tableName,
          lowerName,
          ownerId,
          sharedWith: parseSharedWithJson(row.shared_with_json),
          vtableModule,
          createdAt: String(row.created_at ?? ""),
          updatedAt: String(row.updated_at ?? ""),
        };
        byLowerName.set(lowerName, record);
        if (vtableModule !== null) {
          for (const suffix of shadowSuffixesFor(vtableModule)) {
            const shadowName = `${lowerName}${suffix}`;
            if (!shadowByLowerName.has(shadowName)) {
              shadowByLowerName.set(shadowName, record);
            }
          }
        }
      }
      return { byLowerName, shadowByLowerName };
    });
  }

  private authorize(
    actionCode: number,
    arg1: string | null,
    arg2: string | null,
    dbName: string | null,
    _triggerOrView: string | null,
  ): number {
    const state = this.authState;

    // Hard global denials even in internal mode.
    if (
      actionCode === sqliteConstants.SQLITE_ATTACH ||
      actionCode === sqliteConstants.SQLITE_DETACH
    ) {
      if (state.mode === "caller" && !state.denial) {
        state.denial = { code: "SQL_NOT_ALLOWED", reason: "ATTACH/DETACH is forbidden." };
      }
      return sqliteConstants.SQLITE_DENY;
    }
    if (
      actionCode === sqliteConstants.SQLITE_FUNCTION &&
      (arg2 ?? "").toLowerCase() === "load_extension"
    ) {
      if (state.mode === "caller" && !state.denial) {
        state.denial = { code: "SQL_NOT_ALLOWED", reason: "load_extension is forbidden." };
      }
      return sqliteConstants.SQLITE_DENY;
    }

    if (state.mode === "deny") {
      return sqliteConstants.SQLITE_DENY;
    }

    if (state.mode === "internal") {
      return sqliteConstants.SQLITE_OK;
    }

    const denySql = (reason: string): number => {
      if (!state.denial) {
        state.denial = { code: "SQL_NOT_ALLOWED", reason };
      }
      return sqliteConstants.SQLITE_DENY;
    };

    const denyPerm = (reason: string): number => {
      if (!state.denial) {
        state.denial = { code: "PERMISSION_DENIED", reason };
      }
      return sqliteConstants.SQLITE_DENY;
    };

    const stmt = state.statement;
    const isDdl = stmt.kind.startsWith("ddl_");

    const isBeingCreated = (tableLower: string): boolean => {
      if (stmt.kind === "ddl_create_table") {
        return tableLower === stmt.tableName.toLowerCase();
      }
      if (stmt.kind === "ddl_create_vtable") {
        const targetLower = stmt.tableName.toLowerCase();
        return (
          tableLower === targetLower || isShadowOfVtable(tableLower, targetLower, stmt.vtableModule)
        );
      }
      return false;
    };

    // Always-denied SQLite actions in caller mode.
    switch (actionCode) {
      case sqliteConstants.SQLITE_CREATE_TEMP_TABLE:
      case sqliteConstants.SQLITE_CREATE_TEMP_INDEX:
      case sqliteConstants.SQLITE_CREATE_TEMP_TRIGGER:
      case sqliteConstants.SQLITE_CREATE_TEMP_VIEW:
      case sqliteConstants.SQLITE_DROP_TEMP_TABLE:
      case sqliteConstants.SQLITE_DROP_TEMP_INDEX:
      case sqliteConstants.SQLITE_DROP_TEMP_TRIGGER:
      case sqliteConstants.SQLITE_DROP_TEMP_VIEW:
        return denySql("Temporary database objects are forbidden.");
      case sqliteConstants.SQLITE_CREATE_TRIGGER:
      case sqliteConstants.SQLITE_DROP_TRIGGER:
      case sqliteConstants.SQLITE_CREATE_VIEW:
      case sqliteConstants.SQLITE_DROP_VIEW:
        return denySql("Triggers and views are not allowed.");
      case sqliteConstants.SQLITE_TRANSACTION:
      case sqliteConstants.SQLITE_SAVEPOINT:
      case sqliteConstants.SQLITE_ANALYZE:
        return denySql("Transaction and catalog maintenance statements are not allowed.");
      case sqliteConstants.SQLITE_SELECT:
      case sqliteConstants.SQLITE_RECURSIVE:
      case sqliteConstants.SQLITE_FUNCTION:
        return sqliteConstants.SQLITE_OK;
      case sqliteConstants.SQLITE_PRAGMA: {
        // Caller PRAGMA statements are already rejected by sqlGuard.
        // Only allow SQLite's own internal read-only virtual-table engine pragmas.
        const pragmaLower = (arg1 ?? "").toLowerCase();
        const dbLower = (dbName ?? "").toLowerCase();
        if (pragmaLower === "data_version" && arg2 === null && dbLower === "main") {
          return sqliteConstants.SQLITE_OK;
        }
        if (
          pragmaLower === "page_size" &&
          arg2 === null &&
          dbLower === "main" &&
          stmt.kind === "ddl_create_vtable" &&
          stmt.vtableModule === "rtree"
        ) {
          return sqliteConstants.SQLITE_OK;
        }
        return denySql(`PRAGMA "${arg1 ?? ""}" is forbidden.`);
      }
      case sqliteConstants.SQLITE_REINDEX:
        if (stmt.kind === "ddl_create_index" && (dbName ?? "main").toLowerCase() === "main") {
          return sqliteConstants.SQLITE_OK;
        }
        return denySql("REINDEX is forbidden.");
      case sqliteConstants.SQLITE_ALTER_TABLE: {
        // Note SQLite C API arg order for SQLITE_ALTER_TABLE:
        // arg1 = database name ("main"), arg2 = table name, dbName = column name (on DROP COLUMN) or null.
        if ((arg1 ?? "").toLowerCase() !== "main") {
          return denySql("Cross-database ALTER TABLE is forbidden.");
        }
        if (stmt.kind !== "ddl_alter_table") {
          return denySql("ALTER TABLE is not permitted here.");
        }
        const tableLower = (arg2 ?? "").toLowerCase();
        if (
          tableLower.startsWith(AGENT_TABLES_RESERVED_PREFIX) ||
          tableLower.startsWith(SQLITE_INTERNAL_PREFIX)
        ) {
          return denySql(`Altering internal table "${arg2 ?? ""}" is forbidden.`);
        }
        const resolved = resolveOwnership(tableLower, state.owners);
        if (!resolved || !hasRequiredAccess(resolved.record, state.ownerId, "admin")) {
          return denyPerm(`Owner "${state.ownerId}" cannot ALTER table "${arg2 ?? ""}".`);
        }
        return sqliteConstants.SQLITE_OK;
      }
      default:
        break;
    }

    // Check database containment for all remaining schema-bound actions.
    if (dbName !== null) {
      const dbLower = dbName.toLowerCase();
      if (dbLower === "temp") {
        // SQLite's ALTER TABLE engine checks sqlite_temp_master for temp views/triggers.
        const targetLower = (arg1 ?? "").toLowerCase();
        if (
          stmt.kind === "ddl_alter_table" &&
          targetLower === "sqlite_temp_master" &&
          (actionCode === sqliteConstants.SQLITE_READ ||
            actionCode === sqliteConstants.SQLITE_UPDATE)
        ) {
          return sqliteConstants.SQLITE_OK;
        }
        return denySql("TEMP schema access is forbidden.");
      }
      if (dbLower !== "main") {
        return denySql(`Cross-database access to "${dbName}" is forbidden.`);
      }
    }

    switch (actionCode) {
      case sqliteConstants.SQLITE_CREATE_TABLE: {
        const tableLower = (arg1 ?? "").toLowerCase();
        if (tableLower.startsWith(AGENT_TABLES_RESERVED_PREFIX)) {
          return denySql(`Creating reserved table "${arg1 ?? ""}" is forbidden.`);
        }
        if (tableLower === "sqlite_sequence" && stmt.kind === "ddl_create_table") {
          return sqliteConstants.SQLITE_OK;
        }
        if (tableLower.startsWith(SQLITE_INTERNAL_PREFIX)) {
          return denySql(`Creating internal SQLite table "${arg1 ?? ""}" is forbidden.`);
        }
        if (
          (stmt.kind !== "ddl_create_table" && stmt.kind !== "ddl_create_vtable") ||
          !isBeingCreated(tableLower)
        ) {
          return denySql(`Unexpected table creation "${arg1 ?? ""}".`);
        }
        const existing = resolveOwnership(tableLower, state.owners);
        if (existing && !hasRequiredAccess(existing.record, state.ownerId, "admin")) {
          return denyPerm(`Table "${arg1 ?? ""}" is owned by "${existing.record.ownerId}".`);
        }
        return sqliteConstants.SQLITE_OK;
      }

      case sqliteConstants.SQLITE_CREATE_VTABLE: {
        const tableLower = (arg1 ?? "").toLowerCase();
        const modLower = (arg2 ?? "").toLowerCase();
        if (
          stmt.kind !== "ddl_create_vtable" ||
          tableLower !== stmt.tableName.toLowerCase() ||
          !ALLOWED_VTABLE_MODULES.has(modLower as AllowedVTableModule)
        ) {
          return denySql(`Virtual table module "${arg2 ?? ""}" is not allowed.`);
        }
        if (
          tableLower.startsWith(AGENT_TABLES_RESERVED_PREFIX) ||
          tableLower.startsWith(SQLITE_INTERNAL_PREFIX)
        ) {
          return denySql(`Creating reserved virtual table "${arg1 ?? ""}" is forbidden.`);
        }
        const existing = resolveOwnership(tableLower, state.owners);
        if (existing && !hasRequiredAccess(existing.record, state.ownerId, "admin")) {
          return denyPerm(`Table "${arg1 ?? ""}" is owned by "${existing.record.ownerId}".`);
        }
        return sqliteConstants.SQLITE_OK;
      }

      case sqliteConstants.SQLITE_CREATE_INDEX: {
        const tableLower = (arg2 ?? "").toLowerCase();
        if (
          tableLower.startsWith(AGENT_TABLES_RESERVED_PREFIX) ||
          tableLower.startsWith(SQLITE_INTERNAL_PREFIX)
        ) {
          return denySql(`Indexing internal table "${arg2 ?? ""}" is forbidden.`);
        }
        if (isBeingCreated(tableLower)) {
          return sqliteConstants.SQLITE_OK;
        }
        if (stmt.kind !== "ddl_create_index") {
          return denySql("CREATE INDEX is not allowed in this statement.");
        }
        const resolved = resolveOwnership(tableLower, state.owners);
        if (!resolved || !hasRequiredAccess(resolved.record, state.ownerId, "admin")) {
          return denyPerm(`Owner "${state.ownerId}" cannot create index on "${arg2 ?? ""}".`);
        }
        return sqliteConstants.SQLITE_OK;
      }

      case sqliteConstants.SQLITE_DROP_TABLE: {
        const tableLower = (arg1 ?? "").toLowerCase();
        if (
          tableLower.startsWith(AGENT_TABLES_RESERVED_PREFIX) ||
          tableLower.startsWith(SQLITE_INTERNAL_PREFIX)
        ) {
          return denySql(`Dropping internal table "${arg1 ?? ""}" is forbidden.`);
        }
        if (stmt.kind !== "ddl_drop_table") {
          return denySql("DROP TABLE is not allowed in this statement.");
        }
        const resolved = resolveOwnership(tableLower, state.owners);
        if (!resolved || !hasRequiredAccess(resolved.record, state.ownerId, "admin")) {
          return denyPerm(`Owner "${state.ownerId}" cannot DROP table "${arg1 ?? ""}".`);
        }
        return sqliteConstants.SQLITE_OK;
      }

      case sqliteConstants.SQLITE_DROP_VTABLE: {
        const tableLower = (arg1 ?? "").toLowerCase();
        const modLower = (arg2 ?? "").toLowerCase();
        if (
          stmt.kind !== "ddl_drop_table" ||
          !ALLOWED_VTABLE_MODULES.has(modLower as AllowedVTableModule)
        ) {
          return denySql("Dropping disallowed virtual table is forbidden.");
        }
        const resolved = resolveOwnership(tableLower, state.owners);
        if (!resolved || !hasRequiredAccess(resolved.record, state.ownerId, "admin")) {
          return denyPerm(`Owner "${state.ownerId}" cannot DROP virtual table "${arg1 ?? ""}".`);
        }
        return sqliteConstants.SQLITE_OK;
      }

      case sqliteConstants.SQLITE_DROP_INDEX: {
        const tableLower = (arg2 ?? "").toLowerCase();
        if (
          tableLower.startsWith(AGENT_TABLES_RESERVED_PREFIX) ||
          tableLower.startsWith(SQLITE_INTERNAL_PREFIX)
        ) {
          return denySql(`Dropping index on internal table "${arg2 ?? ""}" is forbidden.`);
        }
        if (stmt.kind !== "ddl_drop_index") {
          return denySql("DROP INDEX is not allowed in this statement.");
        }
        const resolved = resolveOwnership(tableLower, state.owners);
        if (!resolved || !hasRequiredAccess(resolved.record, state.ownerId, "admin")) {
          return denyPerm(`Owner "${state.ownerId}" cannot DROP index on "${arg2 ?? ""}".`);
        }
        return sqliteConstants.SQLITE_OK;
      }

      case sqliteConstants.SQLITE_INSERT:
      case sqliteConstants.SQLITE_UPDATE:
      case sqliteConstants.SQLITE_DELETE: {
        const tableLower = (arg1 ?? "").toLowerCase();
        if (tableLower.startsWith(AGENT_TABLES_RESERVED_PREFIX)) {
          return denySql(`Direct mutation of internal table "${arg1 ?? ""}" is forbidden.`);
        }
        if (isCatalogTable(tableLower)) {
          return isDdl
            ? sqliteConstants.SQLITE_OK
            : denySql(`Direct mutation of internal SQLite catalog "${arg1 ?? ""}" is forbidden.`);
        }
        if (tableLower.startsWith(SQLITE_INTERNAL_PREFIX)) {
          return denySql(`Direct mutation of internal SQLite table "${arg1 ?? ""}" is forbidden.`);
        }
        if (isBeingCreated(tableLower)) {
          return sqliteConstants.SQLITE_OK;
        }
        const resolved = resolveOwnership(tableLower, state.owners);
        if (!resolved) {
          return denyPerm(`Owner "${state.ownerId}" cannot modify table "${arg1 ?? ""}".`);
        }
        if (stmt.kind === "ddl_drop_table" && actionCode === sqliteConstants.SQLITE_DELETE) {
          if (!hasRequiredAccess(resolved.record, state.ownerId, "admin")) {
            return denyPerm(`Owner "${state.ownerId}" cannot DROP table "${arg1 ?? ""}".`);
          }
          return sqliteConstants.SQLITE_OK;
        }
        if (!hasRequiredAccess(resolved.record, state.ownerId, "write")) {
          return denyPerm(
            `Owner "${state.ownerId}" does not have write access to table "${resolved.record.tableName}".`,
          );
        }
        return sqliteConstants.SQLITE_OK;
      }

      case sqliteConstants.SQLITE_READ: {
        const tableLower = (arg1 ?? "").toLowerCase();
        if (tableLower.startsWith(AGENT_TABLES_RESERVED_PREFIX)) {
          return denySql(`Direct access to internal table "${arg1 ?? ""}" is forbidden.`);
        }
        if (isCatalogTable(tableLower)) {
          if (stmt.kind === "ddl_create_table" || stmt.kind === "ddl_create_vtable") {
            // SQLite's CREATE TABLE engine only reads sqlite_master.ROWID internally;
            // denying all other columns blocks `CREATE TABLE x AS SELECT * FROM sqlite_master`.
            return tableLower === "sqlite_master" && arg2 === "ROWID"
              ? sqliteConstants.SQLITE_OK
              : denySql(`Direct access to internal SQLite catalog "${arg1 ?? ""}" is forbidden.`);
          }
          return isDdl
            ? sqliteConstants.SQLITE_OK
            : denySql(`Direct access to internal SQLite catalog "${arg1 ?? ""}" is forbidden.`);
        }
        if (tableLower.startsWith(SQLITE_INTERNAL_PREFIX)) {
          return denySql(`Direct access to internal SQLite table "${arg1 ?? ""}" is forbidden.`);
        }
        if (isBeingCreated(tableLower)) {
          return sqliteConstants.SQLITE_OK;
        }
        const resolved = resolveOwnership(tableLower, state.owners);
        if (resolved) {
          if (!hasRequiredAccess(resolved.record, state.ownerId, "read")) {
            return denyPerm(
              `Owner "${state.ownerId}" does not have read access to table "${resolved.record.tableName}".`,
            );
          }
          return sqliteConstants.SQLITE_OK;
        }
        if (SAFE_BUILT_IN_TVFS.has(tableLower)) {
          return sqliteConstants.SQLITE_OK;
        }
        // SQLite emits SQLITE_READ(cteName, "", null, null) for `SELECT count(*) FROM cte`.
        // Permit ONLY when the name is a declared CTE in this statement and does not collide
        // with any real table in the ownership catalog.
        if (
          dbName === null &&
          arg2 === "" &&
          (stmt.kind === "select" || stmt.kind === "dml") &&
          stmt.cteNames?.includes(tableLower)
        ) {
          return sqliteConstants.SQLITE_OK;
        }
        return denyPerm(`Owner "${state.ownerId}" cannot read "${arg1 ?? ""}".`);
      }

      default:
        return denySql("SQLite operation is not allowed.");
    }
  }

  private precheckDdlOwnership(
    ownerId: string,
    statement: ClassifiedSqlStatement,
    owners: OwnersSnapshot,
  ): void {
    switch (statement.kind) {
      case "ddl_create_table":
      case "ddl_create_vtable": {
        const existing = resolveOwnership(statement.tableName.toLowerCase(), owners);
        if (existing && !hasRequiredAccess(existing.record, ownerId, "admin")) {
          throw new WorkerOpError(
            "PERMISSION_DENIED",
            `Table "${statement.tableName}" is owned by "${existing.record.ownerId}".`,
          );
        }
        return;
      }
      case "ddl_alter_table": {
        const existing = resolveOwnership(statement.tableName.toLowerCase(), owners);
        if (!existing) {
          throw new WorkerOpError("NOT_FOUND", `Table "${statement.tableName}" does not exist.`);
        }
        if (existing.isShadow) {
          throw new WorkerOpError(
            "PERMISSION_DENIED",
            `Cannot directly ALTER shadow table "${statement.tableName}".`,
          );
        }
        if (!hasRequiredAccess(existing.record, ownerId, "admin")) {
          throw new WorkerOpError(
            "PERMISSION_DENIED",
            `Owner "${ownerId}" cannot ALTER table "${existing.record.tableName}" owned by "${existing.record.ownerId}".`,
          );
        }
        if (statement.renamedTo !== undefined) {
          const target = resolveOwnership(statement.renamedTo.toLowerCase(), owners);
          if (target && !hasRequiredAccess(target.record, ownerId, "admin")) {
            throw new WorkerOpError(
              "PERMISSION_DENIED",
              `Cannot rename table to "${statement.renamedTo}" owned by "${target.record.ownerId}".`,
            );
          }
        }
        return;
      }
      case "ddl_drop_table": {
        const existing = resolveOwnership(statement.tableName.toLowerCase(), owners);
        if (existing && existing.isShadow) {
          throw new WorkerOpError(
            "PERMISSION_DENIED",
            `Cannot directly DROP shadow table "${statement.tableName}".`,
          );
        }
        if (existing && !hasRequiredAccess(existing.record, ownerId, "admin")) {
          throw new WorkerOpError(
            "PERMISSION_DENIED",
            `Owner "${ownerId}" cannot DROP table "${existing.record.tableName}" owned by "${existing.record.ownerId}".`,
          );
        }
        return;
      }
      case "ddl_create_index": {
        const existing = resolveOwnership(statement.tableName.toLowerCase(), owners);
        if (!existing) {
          throw new WorkerOpError("NOT_FOUND", `Table "${statement.tableName}" does not exist.`);
        }
        if (!hasRequiredAccess(existing.record, ownerId, "admin")) {
          throw new WorkerOpError(
            "PERMISSION_DENIED",
            `Owner "${ownerId}" cannot create index on table "${existing.record.tableName}" owned by "${existing.record.ownerId}".`,
          );
        }
        return;
      }
      case "ddl_drop_index": {
        const indexRow = this.withInternalAuth(() =>
          this.db
            .prepare(
              "SELECT tbl_name FROM sqlite_master WHERE type = 'index' AND lower(name) = lower(?)",
            )
            .get(statement.indexName),
        );
        if (indexRow && typeof indexRow.tbl_name === "string") {
          const existing = resolveOwnership(indexRow.tbl_name.toLowerCase(), owners);
          if (existing && !hasRequiredAccess(existing.record, ownerId, "admin")) {
            throw new WorkerOpError(
              "PERMISSION_DENIED",
              `Owner "${ownerId}" cannot DROP index "${statement.indexName}" on table "${existing.record.tableName}" owned by "${existing.record.ownerId}".`,
            );
          }
        }
        return;
      }
      default:
        return;
    }
  }

  private reconcileOwnershipAfterDdl(
    ownerId: string,
    statement: ClassifiedSqlStatement,
    ownersByLowerName: ReadonlyMap<string, OwnerRecord>,
  ): void {
    const now = new Date().toISOString();
    this.withInternalAuth(() => {
      switch (statement.kind) {
        case "ddl_create_table":
        case "ddl_create_vtable": {
          if (ownersByLowerName.has(statement.tableName.toLowerCase())) return;
          const vtableModule =
            statement.kind === "ddl_create_vtable" ? statement.vtableModule : null;
          this.db
            .prepare(
              `INSERT OR IGNORE INTO ${AGENT_TABLES_OWNERS_TABLE}
                (table_name, owner_id, shared_with_json, vtable_module, created_at, updated_at)
               VALUES (?, ?, '[]', ?, ?, ?)`,
            )
            .run(statement.tableName, ownerId, vtableModule, now, now);
          return;
        }
        case "ddl_alter_table": {
          if (statement.renamedTo !== undefined) {
            this.db
              .prepare(
                `UPDATE ${AGENT_TABLES_OWNERS_TABLE}
                 SET table_name = ?, updated_at = ?
                 WHERE lower(table_name) = lower(?)`,
              )
              .run(statement.renamedTo, now, statement.tableName);
          } else {
            this.db
              .prepare(
                `UPDATE ${AGENT_TABLES_OWNERS_TABLE}
                 SET updated_at = ?
                 WHERE lower(table_name) = lower(?)`,
              )
              .run(now, statement.tableName);
          }
          return;
        }
        case "ddl_drop_table": {
          this.db
            .prepare(`DELETE FROM ${AGENT_TABLES_OWNERS_TABLE} WHERE lower(table_name) = lower(?)`)
            .run(statement.tableName);
          return;
        }
        default:
          return;
      }
    });
  }

  async executeQuery(input: {
    readonly ownerId: string;
    readonly sql: string;
    readonly params?: AgentTablesSqlParams | undefined;
    readonly maxRows: number;
    readonly maxBytes: number;
    readonly offset: number;
  }): Promise<AgentTablesQueryResult> {
    if (!isValidOwnerId(input.ownerId)) {
      throw new WorkerOpError("INVALID_OWNER_ID", `Invalid ownerId "${input.ownerId}".`);
    }
    const paramsValidation = validateSqlParams(input.params);
    if (!paramsValidation.ok) {
      throw new WorkerOpError("INVALID_INPUT", paramsValidation.message);
    }
    const offset = Number.isInteger(input.offset) && input.offset >= 0 ? input.offset : 0;
    const maxRows = clampMaxRows(input.maxRows);
    const maxBytes = clampMaxBytes(input.maxBytes);

    const validated = validateAndClassifySql(input.sql);
    if (!validated.ok) {
      throw new WorkerOpError("SQL_NOT_ALLOWED", validated.reason);
    }
    if (offset > 0 && validated.statement.kind !== "select") {
      throw new WorkerOpError(
        "INVALID_INPUT",
        "Non-zero pagination offset is only supported for SELECT queries.",
      );
    }

    const owners = this.loadOwnersSnapshot();
    this.precheckDdlOwnership(input.ownerId, validated.statement, owners);

    const execution = this.withCallerAuth(input.ownerId, validated.statement, owners, () => {
      const stmt = this.db.prepare(input.sql);
      const columnMeta = stmt.columns();
      const columns = columnMeta.map((col) => col.name);

      if (columns.length === 0) {
        const result = this.runStatement(stmt, input.params);
        return {
          columns: [] as readonly string[],
          rows: [] as readonly Record<string, unknown>[],
          rowCount: 0,
          changes: Number(result.changes ?? 0),
          lastInsertRowid: normalizeRowid(result.lastInsertRowid),
          truncated: false,
          bytes: 2,
        } satisfies AgentTablesQueryResult;
      }

      const rows: Record<string, unknown>[] = [];
      let bytes = 2; // "[]"
      let skipped = 0;
      let truncated = false;
      let truncationReason: AgentTablesTruncationReason | undefined;

      for (const rawRow of this.iterateStatement(stmt, input.params)) {
        if (skipped < offset) {
          skipped += 1;
          continue;
        }
        if (rows.length >= maxRows) {
          truncated = true;
          truncationReason = "max_rows";
          break;
        }
        const normalized = normalizeSqlOutputRow(rawRow);
        const rowJson = JSON.stringify(normalized);
        const rowBytes = Buffer.byteLength(rowJson, "utf8") + (rows.length > 0 ? 1 : 0);
        if (bytes + rowBytes > maxBytes) {
          truncated = true;
          truncationReason = "max_bytes";
          break;
        }
        rows.push(normalized);
        bytes += rowBytes;
      }

      return {
        columns,
        rows,
        rowCount: rows.length,
        changes: 0,
        lastInsertRowid: null,
        truncated,
        ...(truncated && truncationReason !== undefined ? { truncationReason } : {}),
        ...(truncated ? { nextOffset: offset + rows.length } : {}),
        bytes,
      } satisfies AgentTablesQueryResult;
    });

    if (execution.error !== undefined) {
      if (execution.denial) {
        throw new WorkerOpError(execution.denial.code, execution.denial.reason);
      }
      const message =
        execution.error instanceof Error ? execution.error.message : String(execution.error);
      throw new WorkerOpError("SQLITE_ERROR", message);
    }

    if (validated.statement.kind.startsWith("ddl_")) {
      this.reconcileOwnershipAfterDdl(input.ownerId, validated.statement, owners.byLowerName);
    }

    await tightenScopeDbSidecarPermissions(this.dbPath);
    return execution.value!;
  }

  private runStatement(
    stmt: ReturnType<DatabaseSync["prepare"]>,
    params: AgentTablesSqlParams | undefined,
  ) {
    if (params === undefined) return stmt.run();
    if (Array.isArray(params)) {
      return stmt.run(...params.map(toSqliteInputValue));
    }
    const named: Record<string, SQLInputValue> = {};
    for (const [key, value] of Object.entries(params)) {
      named[key] = toSqliteInputValue(value);
    }
    return stmt.run(named);
  }

  private iterateStatement(
    stmt: ReturnType<DatabaseSync["prepare"]>,
    params: AgentTablesSqlParams | undefined,
  ) {
    if (params === undefined) return stmt.iterate();
    if (Array.isArray(params)) {
      return stmt.iterate(...params.map(toSqliteInputValue));
    }
    const named: Record<string, SQLInputValue> = {};
    for (const [key, value] of Object.entries(params)) {
      named[key] = toSqliteInputValue(value);
    }
    return stmt.iterate(named);
  }

  listTables(ownerId: string): readonly AgentTablesTableSummary[] {
    if (!isValidOwnerId(ownerId)) {
      throw new WorkerOpError("INVALID_OWNER_ID", `Invalid ownerId "${ownerId}".`);
    }
    const { byLowerName: ownersByLowerName } = this.loadOwnersSnapshot();
    const liveTables = this.withInternalAuth(() =>
      this.db
        .prepare("SELECT name, type FROM pragma_table_list WHERE schema = 'main'")
        .all()
        .map((row) => ({
          name: String(row.name ?? ""),
          type: String(row.type ?? ""),
        })),
    );

    const summaries: AgentTablesTableSummary[] = [];
    for (const live of liveTables) {
      const lower = live.name.toLowerCase();
      if (
        lower.startsWith(SQLITE_INTERNAL_PREFIX) ||
        lower.startsWith(AGENT_TABLES_RESERVED_PREFIX)
      ) {
        continue;
      }
      const record = ownersByLowerName.get(lower);
      if (!record) continue;
      const summary = toTableSummary(record, ownerId);
      if (summary) summaries.push(summary);
    }

    summaries.sort((left, right) => left.name.localeCompare(right.name));
    return summaries;
  }

  describeTable(ownerId: string, tableName: string): AgentTablesDescribeTableResult {
    if (!isValidOwnerId(ownerId)) {
      throw new WorkerOpError("INVALID_OWNER_ID", `Invalid ownerId "${ownerId}".`);
    }
    const nameError = validateTableNameValue(tableName);
    if (nameError !== null) {
      throw new WorkerOpError("INVALID_TABLE_NAME", nameError);
    }
    const { byLowerName: ownersByLowerName } = this.loadOwnersSnapshot();
    const record = ownersByLowerName.get(tableName.trim().toLowerCase());
    if (!record) {
      throw new WorkerOpError("NOT_FOUND", `Table "${tableName}" does not exist.`);
    }
    const summary = toTableSummary(record, ownerId);
    if (!summary) {
      throw new WorkerOpError(
        "PERMISSION_DENIED",
        `Owner "${ownerId}" does not have read access to table "${record.tableName}".`,
      );
    }
    const columns = this.withInternalAuth(() =>
      this.db
        .prepare('SELECT cid, name, type, "notnull", dflt_value, pk FROM pragma_table_info(?)')
        .all(record.tableName)
        .map(
          (row): AgentTablesColumnInfo => ({
            cid: Number(row.cid ?? 0),
            name: String(row.name ?? ""),
            type: String(row.type ?? ""),
            notnull: Number(row.notnull ?? 0) !== 0,
            defaultValue:
              row.dflt_value === null || row.dflt_value === undefined
                ? null
                : String(row.dflt_value),
            pk: Number(row.pk ?? 0),
          }),
        ),
    );
    return { table: summary, columns };
  }

  shareTable(input: {
    readonly ownerId: string;
    readonly tableName: string;
    readonly targetOwnerId: string;
    readonly access: AgentTableAccessLevel;
  }): AgentTablesTableSummary {
    if (!isValidOwnerId(input.ownerId)) {
      throw new WorkerOpError("INVALID_OWNER_ID", `Invalid ownerId "${input.ownerId}".`);
    }
    if (!isValidShareTargetOwnerId(input.targetOwnerId)) {
      throw new WorkerOpError(
        "INVALID_OWNER_ID",
        `Invalid targetOwnerId "${input.targetOwnerId}".`,
      );
    }
    if (!isValidAccessLevel(input.access)) {
      throw new WorkerOpError("INVALID_INPUT", `Invalid access level "${String(input.access)}".`);
    }
    const nameError = validateTableNameValue(input.tableName);
    if (nameError !== null) {
      throw new WorkerOpError("INVALID_TABLE_NAME", nameError);
    }

    const { byLowerName: ownersByLowerName } = this.loadOwnersSnapshot();
    const record = ownersByLowerName.get(input.tableName.trim().toLowerCase());
    if (!record) {
      throw new WorkerOpError("NOT_FOUND", `Table "${input.tableName}" does not exist.`);
    }
    if (record.ownerId !== input.ownerId) {
      throw new WorkerOpError(
        "PERMISSION_DENIED",
        `Only table owner "${record.ownerId}" can share table "${record.tableName}".`,
      );
    }

    const nextGrants = record.sharedWith.filter((grant) => grant.ownerId !== input.targetOwnerId);
    if (input.targetOwnerId !== input.ownerId) {
      nextGrants.push({ ownerId: input.targetOwnerId, access: input.access });
    }
    const now = new Date().toISOString();
    this.withInternalAuth(() => {
      this.db
        .prepare(
          `UPDATE ${AGENT_TABLES_OWNERS_TABLE}
           SET shared_with_json = ?, updated_at = ?
           WHERE lower(table_name) = lower(?)`,
        )
        .run(JSON.stringify(nextGrants), now, record.tableName);
    });

    return {
      name: record.tableName,
      type: record.vtableModule !== null ? "vtable" : "table",
      vtableModule: record.vtableModule,
      ownerId: record.ownerId,
      access: "owner",
      sharedWith: nextGrants,
      createdAt: record.createdAt,
      updatedAt: now,
    };
  }

  unshareTable(input: {
    readonly ownerId: string;
    readonly tableName: string;
    readonly targetOwnerId: string;
  }): AgentTablesTableSummary {
    if (!isValidOwnerId(input.ownerId)) {
      throw new WorkerOpError("INVALID_OWNER_ID", `Invalid ownerId "${input.ownerId}".`);
    }
    if (!isValidShareTargetOwnerId(input.targetOwnerId)) {
      throw new WorkerOpError(
        "INVALID_OWNER_ID",
        `Invalid targetOwnerId "${input.targetOwnerId}".`,
      );
    }
    const nameError = validateTableNameValue(input.tableName);
    if (nameError !== null) {
      throw new WorkerOpError("INVALID_TABLE_NAME", nameError);
    }

    const { byLowerName: ownersByLowerName } = this.loadOwnersSnapshot();
    const record = ownersByLowerName.get(input.tableName.trim().toLowerCase());
    if (!record) {
      throw new WorkerOpError("NOT_FOUND", `Table "${input.tableName}" does not exist.`);
    }
    if (record.ownerId !== input.ownerId) {
      throw new WorkerOpError(
        "PERMISSION_DENIED",
        `Only table owner "${record.ownerId}" can unshare table "${record.tableName}".`,
      );
    }

    const nextGrants = record.sharedWith.filter((grant) => grant.ownerId !== input.targetOwnerId);
    const now = new Date().toISOString();
    this.withInternalAuth(() => {
      this.db
        .prepare(
          `UPDATE ${AGENT_TABLES_OWNERS_TABLE}
           SET shared_with_json = ?, updated_at = ?
           WHERE lower(table_name) = lower(?)`,
        )
        .run(JSON.stringify(nextGrants), now, record.tableName);
    });

    return {
      name: record.tableName,
      type: record.vtableModule !== null ? "vtable" : "table",
      vtableModule: record.vtableModule,
      ownerId: record.ownerId,
      access: "owner",
      sharedWith: nextGrants,
      createdAt: record.createdAt,
      updatedAt: now,
    };
  }
}

function parseWorkerArgs(argv: readonly string[]): {
  readonly scopeId: string;
  readonly rootDir: string;
} {
  let scopeId = "";
  let rootDir = "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--scope-id" && i + 1 < argv.length) {
      scopeId = argv[i + 1]!;
      i += 1;
    } else if (arg === "--root-dir" && i + 1 < argv.length) {
      rootDir = argv[i + 1]!;
      i += 1;
    }
  }
  if (!isValidScopeId(scopeId)) {
    throw new WorkerOpError("INVALID_SCOPE_ID", `Invalid worker --scope-id "${scopeId}".`);
  }
  if (rootDir.trim().length === 0) {
    throw new WorkerOpError("PATH_CONTAINMENT_VIOLATION", "Missing required --root-dir argument.");
  }
  return { scopeId, rootDir };
}

function writeMessage(message: WorkerRpcMessage): void {
  const payload = `${JSON.stringify(message)}\n`;
  if (Buffer.byteLength(payload, "utf8") > MAX_RPC_MESSAGE_BYTES) {
    if (message.type === "response") {
      const fallback: WorkerRpcMessage = {
        type: "response",
        id: message.id,
        ok: false,
        code: "PROTOCOL_ERROR",
        message: "Worker response exceeded RPC frame size limit.",
      };
      process.stdout.write(`${JSON.stringify(fallback)}\n`);
    }
    return;
  }
  process.stdout.write(payload);
}

async function runWorkerMain(): Promise<void> {
  const { scopeId, rootDir } = parseWorkerArgs(process.argv.slice(2));
  const db = await SandboxedScopeDatabase.open(rootDir, scopeId);

  let closed = false;
  const shutdown = (exitCode = 0): void => {
    if (closed) return;
    closed = true;
    try {
      db.close();
    } catch {
      // Best-effort close on shutdown.
    }
    process.exit(exitCode);
  };

  process.on("SIGTERM", () => shutdown(0));
  process.on("SIGINT", () => shutdown(0));

  const handleRequest = async (rawLine: string): Promise<void> => {
    let request: WorkerRpcRequest;
    try {
      const parsed = JSON.parse(rawLine) as unknown;
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        !("id" in parsed) ||
        typeof parsed.id !== "string" ||
        !("op" in parsed) ||
        typeof parsed.op !== "string"
      ) {
        return;
      }
      request = parsed as WorkerRpcRequest;
    } catch {
      return;
    }

    try {
      switch (request.op) {
        case "query": {
          const result = await db.executeQuery({
            ownerId: request.ownerId,
            sql: request.sql,
            params: request.params,
            maxRows: request.maxRows,
            maxBytes: request.maxBytes,
            offset: request.offset,
          });
          writeMessage({ type: "response", id: request.id, ok: true, result });
          return;
        }
        case "listTables": {
          const result = db.listTables(request.ownerId);
          writeMessage({ type: "response", id: request.id, ok: true, result });
          return;
        }
        case "describeTable": {
          const result = db.describeTable(request.ownerId, request.tableName);
          writeMessage({ type: "response", id: request.id, ok: true, result });
          return;
        }
        case "shareTable": {
          const result = db.shareTable({
            ownerId: request.ownerId,
            tableName: request.tableName,
            targetOwnerId: request.targetOwnerId,
            access: request.access,
          });
          writeMessage({ type: "response", id: request.id, ok: true, result });
          return;
        }
        case "unshareTable": {
          const result = db.unshareTable({
            ownerId: request.ownerId,
            tableName: request.tableName,
            targetOwnerId: request.targetOwnerId,
          });
          writeMessage({ type: "response", id: request.id, ok: true, result });
          return;
        }
        case "shutdown": {
          writeMessage({ type: "response", id: request.id, ok: true, result: { ok: true } });
          shutdown(0);
          return;
        }
        default: {
          writeMessage({
            type: "response",
            id: (request as { readonly id: string }).id,
            ok: false,
            code: "PROTOCOL_ERROR",
            message: "Unsupported worker RPC operation.",
          });
        }
      }
    } catch (error) {
      const code: AgentTablesErrorCode =
        error instanceof WorkerOpError
          ? error.code
          : error instanceof AgentTablesPathError
            ? error.code
            : "SQLITE_ERROR";
      const message = error instanceof Error ? error.message : String(error);
      writeMessage({ type: "response", id: request.id, ok: false, code, message });
    }
  };

  let processingChain = Promise.resolve();
  const lineChunks: Buffer[] = [];
  let lineBytes = 0;

  process.stdin.on("data", (chunk: Buffer) => {
    if (closed || chunk.byteLength === 0) return;

    let offset = 0;
    while (offset < chunk.byteLength) {
      const newlineIndex = chunk.indexOf(0x0a, offset);
      if (newlineIndex === -1) {
        const tailLen = chunk.byteLength - offset;
        if (lineBytes + tailLen > MAX_RPC_MESSAGE_BYTES) {
          lineChunks.length = 0;
          lineBytes = 0;
          shutdown(1);
          return;
        }
        lineChunks.push(offset === 0 ? chunk : chunk.subarray(offset));
        lineBytes += tailLen;
        return;
      }

      const partLen = newlineIndex - offset;
      if (lineBytes + partLen > MAX_RPC_MESSAGE_BYTES) {
        lineChunks.length = 0;
        lineBytes = 0;
        shutdown(1);
        return;
      }

      let line: string;
      if (lineChunks.length === 0) {
        line = chunk.toString("utf8", offset, newlineIndex).trim();
      } else {
        if (partLen > 0) {
          lineChunks.push(chunk.subarray(offset, newlineIndex));
        }
        line = Buffer.concat(lineChunks, lineBytes + partLen)
          .toString("utf8")
          .trim();
        lineChunks.length = 0;
        lineBytes = 0;
      }

      offset = newlineIndex + 1;
      if (line.length === 0) continue;
      processingChain = processingChain.then(() => handleRequest(line));
    }
  });

  process.stdin.on("end", () => {
    processingChain = processingChain.finally(() => shutdown(0));
  });

  process.stdin.on("error", () => shutdown(0));

  writeMessage({ type: "ready", pid: process.pid, scopeId });
}

if (
  process.argv[1] !== undefined &&
  path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])
) {
  runWorkerMain().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
