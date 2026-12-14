// FILE: agentTablesTools.ts
// Purpose: Agent Gateway MCP tools (`qooqi_table_*`) backed by `AgentTablesService`.
//          Enforces strict session-derived `scopeId`/`ownerId` anti-forgery, read/write
//          capability separation, bounded secret-redacted outputs, and authoritative
//          `BETA_ONLY_FEATURES` ("agentTables") Stable gating.
// Layer: Agent gateway tools

import { createHash } from "node:crypto";

import type { OrchestrationThreadShell } from "@qooqi/contracts";
import {
  AGENT_TABLES_BETA_FEATURE,
  desktopFlavorFromBundleId,
  isBetaFeatureEnabled,
} from "@qooqi/shared/betaFeatures";
import { QOOQI_DESKTOP_BUNDLE_ID_ENV } from "@qooqi/shared/desktopIdentity";
import { Effect } from "effect";

import type { AgentTablesServiceShape } from "../agentTables/Services/AgentTablesService.ts";
import {
  AgentTablesError,
  MAX_BYTES_PER_PAGE,
  MAX_QUERY_TIMEOUT_MS,
  MAX_ROWS_PER_PAGE,
  MAX_SQL_LENGTH,
  MAX_SQL_PARAMS,
  MIN_BYTES_PER_PAGE,
  MIN_QUERY_TIMEOUT_MS,
  clampMaxBytes,
  clampMaxRows,
  isValidShareTargetOwnerId,
  validateSqlParams,
  validateTableNameValue,
  type AgentTableAccessLevel,
  type AgentTablesColumnInfo,
  type AgentTablesSqlParams,
  type AgentTablesTableSummary,
} from "../agentTables/agentTablesSchema.ts";
import { redactAgentTableText, redactAndBoundQueryResult } from "../agentTables/secretRedaction.ts";
import { validateAndClassifySql } from "../agentTables/sqlGuard.ts";
import { isServerBetaFeatureEnabled } from "../betaFeatureGate.ts";
import { mcpToolResultJson } from "./protocol.ts";
import { errorText, readNumberArg, readStringArg } from "./toolInput.ts";
import {
  GatewayToolError,
  READ_ONLY_TOOL_ANNOTATIONS,
  WRITE_TOOL_ANNOTATIONS,
  gatewayToolErrorResult,
  type ToolContext,
  type ToolEntry,
} from "./toolRuntime.ts";

export const QOOQI_TABLE_QUERY_TOOL_NAME = "qooqi_table_query" as const;
export const QOOQI_TABLE_EXECUTE_TOOL_NAME = "qooqi_table_execute" as const;
export const QOOQI_TABLE_LIST_TOOL_NAME = "qooqi_table_list" as const;
export const QOOQI_TABLE_DESCRIBE_TOOL_NAME = "qooqi_table_describe" as const;
export const QOOQI_TABLE_SHARE_TOOL_NAME = "qooqi_table_share" as const;

export const AGENT_TABLES_TOOL_NAMES = [
  QOOQI_TABLE_QUERY_TOOL_NAME,
  QOOQI_TABLE_EXECUTE_TOOL_NAME,
  QOOQI_TABLE_LIST_TOOL_NAME,
  QOOQI_TABLE_DESCRIBE_TOOL_NAME,
  QOOQI_TABLE_SHARE_TOOL_NAME,
] as const;

const DEFAULT_LIST_TABLES_LIMIT = 200;
const MAX_LIST_TABLES_LIMIT = 500;
const MAX_DESCRIBED_COLUMNS = 500;
const FORBIDDEN_CALLER_IDENTITY_KEYS = new Set(["scopeId", "ownerId"]);
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const SQL_PARAM_VALUE_SCHEMA = {
  type: ["string", "number", "boolean", "null"],
} as const;

const SQL_PARAMS_INPUT_SCHEMA = {
  oneOf: [
    {
      type: "array",
      maxItems: MAX_SQL_PARAMS,
      items: SQL_PARAM_VALUE_SCHEMA,
    },
    {
      type: "object",
      additionalProperties: SQL_PARAM_VALUE_SCHEMA,
    },
  ],
  description:
    "Optional bound SQL parameters: positional array for ? placeholders or named object for :name / $name / @name placeholders.",
} as const;

export interface AgentTablesToolsDependencies {
  readonly agentTables: AgentTablesServiceShape;
  readonly requireThreadShell: (
    threadId: string,
  ) => Effect.Effect<OrchestrationThreadShell, unknown>;
  /**
   * Optional resolver returning the authenticated mate ID when a thread is a mate chat.
   * When omitted or null, table ownership derives strictly from `callerThreadId`.
   */
  readonly resolveMateIdForThread?: (input: {
    readonly threadId: string;
    readonly turnId: string | null;
  }) => Effect.Effect<string | null, never>;
  /**
   * Optional override for beta feature evaluation (primarily for tests).
   * Defaults to checking `BETA_ONLY_FEATURES` for `"agentTables"`.
   */
  readonly isFeatureEnabled?: () => boolean;
}

/**
 * Derives a canonical, collision-resistant `scopeId` strictly from a project ID.
 * Always conforms to `AgentTables` identifier rules (`/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/`).
 */
export function deriveAgentTableScopeId(projectId: string): string {
  const digest = createHash("sha256")
    .update(`qooqi:agent-table:scope:project:${projectId}`)
    .digest("hex")
    .slice(0, 32);
  return `proj_${digest}`;
}

/**
 * Derives a canonical, collision-resistant `ownerId` strictly from an authenticated
 * mate or thread identity. Always conforms to `AgentTables` identifier rules.
 */
export function deriveAgentTableOwnerId(identity: {
  readonly kind: "mate" | "thread";
  readonly id: string;
}): string {
  const prefix = identity.kind === "mate" ? "mate" : "thr";
  const digest = createHash("sha256")
    .update(`qooqi:agent-table:owner:${identity.kind}:${identity.id}`)
    .digest("hex")
    .slice(0, 32);
  return `${prefix}_${digest}`;
}

/**
 * Authoritatively determines whether the `qooqi_table_*` tool family is enabled on this host.
 * Delegates strictly to `BETA_ONLY_FEATURES` (`"agentTables"`) and the service's own enabled flag.
 */
export function isAgentTablesGatewayEnabled(
  service: Pick<AgentTablesServiceShape, "enabled">,
  override?: () => boolean,
): boolean {
  if (!service.enabled) return false;
  if (override !== undefined) return override();
  const dynamicFlavor = desktopFlavorFromBundleId(process.env[QOOQI_DESKTOP_BUNDLE_ID_ENV]);
  return (
    isServerBetaFeatureEnabled(AGENT_TABLES_BETA_FEATURE) &&
    isBetaFeatureEnabled(AGENT_TABLES_BETA_FEATURE, dynamicFlavor)
  );
}

function createAgentTablesDisabledError(): GatewayToolError {
  return new GatewayToolError("FEATURE_DISABLED", "Agent tables are disabled on Stable builds.", {
    feature: AGENT_TABLES_BETA_FEATURE,
  });
}

function assertAllowedArgs(args: Record<string, unknown>, allowedKeys: ReadonlySet<string>): void {
  for (const key of Object.keys(args)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      throw new GatewayToolError("INVALID_INPUT", `Forbidden argument "${key}".`);
    }
    if (FORBIDDEN_CALLER_IDENTITY_KEYS.has(key) && args[key] !== undefined) {
      throw new GatewayToolError(
        "INVALID_INPUT",
        `Argument "${key}" is derived strictly from the authenticated caller session and cannot be supplied.`,
      );
    }
    if (!allowedKeys.has(key) && args[key] !== undefined) {
      throw new GatewayToolError("INVALID_INPUT", `Unknown argument "${key}".`);
    }
  }
}

function readRequiredString(args: Record<string, unknown>, name: string): string {
  try {
    return readStringArg(args, name, { required: true })!;
  } catch (error) {
    throw new GatewayToolError("INVALID_INPUT", errorText(error));
  }
}

function readOptionalString(args: Record<string, unknown>, name: string): string | undefined {
  try {
    return readStringArg(args, name);
  } catch (error) {
    throw new GatewayToolError("INVALID_INPUT", errorText(error));
  }
}

function readOptionalBoundedInt(
  args: Record<string, unknown>,
  name: string,
  min: number,
  max: number,
): number | undefined {
  let value: number | undefined;
  try {
    value = readNumberArg(args, name);
  } catch (error) {
    throw new GatewayToolError("INVALID_INPUT", errorText(error));
  }
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new GatewayToolError(
      "INVALID_INPUT",
      `Argument "${name}" must be an integer between ${min} and ${max}.`,
    );
  }
  return value;
}

function readOptionalSqlParams(args: Record<string, unknown>): AgentTablesSqlParams | undefined {
  const raw = args.params;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object") {
    throw new GatewayToolError("INVALID_INPUT", 'Argument "params" must be an array or object.');
  }
  if (!Array.isArray(raw)) {
    for (const key of Object.keys(raw as Record<string, unknown>)) {
      if (FORBIDDEN_PROTO_KEYS.has(key)) {
        throw new GatewayToolError("INVALID_INPUT", `Forbidden SQL parameter name "${key}".`);
      }
    }
  }
  const validated = validateSqlParams(raw as AgentTablesSqlParams);
  if (!validated.ok) {
    throw new GatewayToolError("INVALID_INPUT", validated.message);
  }
  return raw as AgentTablesSqlParams;
}

function redactTableSummary(summary: AgentTablesTableSummary): AgentTablesTableSummary {
  return {
    name: redactAgentTableText(summary.name),
    type: summary.type,
    vtableModule: summary.vtableModule,
    ownerId: summary.ownerId,
    access: summary.access,
    sharedWith: summary.sharedWith.map((grant) => ({
      ownerId: grant.ownerId,
      access: grant.access,
    })),
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
  };
}

function redactColumnInfo(column: AgentTablesColumnInfo): AgentTablesColumnInfo {
  return {
    cid: column.cid,
    name: redactAgentTableText(column.name),
    type: redactAgentTableText(column.type),
    notnull: column.notnull,
    defaultValue: column.defaultValue === null ? null : redactAgentTableText(column.defaultValue),
    pk: column.pk,
  };
}

function toGatewayToolError(error: unknown): GatewayToolError {
  if (error instanceof GatewayToolError) {
    return new GatewayToolError(error.code, redactAgentTableText(error.message), error.details);
  }
  if (error instanceof AgentTablesError) {
    return new GatewayToolError(error.code, redactAgentTableText(error.message));
  }
  return new GatewayToolError("OPERATION_FAILED", redactAgentTableText(errorText(error)));
}

const QUERY_ALLOWED_KEYS = new Set(["sql", "params", "maxRows", "maxBytes", "offset", "timeoutMs"]);
const EXECUTE_ALLOWED_KEYS = new Set(["sql", "params", "maxRows", "maxBytes", "timeoutMs"]);
const LIST_ALLOWED_KEYS = new Set(["limit", "offset", "timeoutMs"]);
const DESCRIBE_ALLOWED_KEYS = new Set(["tableName", "timeoutMs"]);
const SHARE_ALLOWED_KEYS = new Set([
  "tableName",
  "targetThreadId",
  "targetOwnerId",
  "access",
  "timeoutMs",
]);

export function makeAgentGatewayTablesTools(
  dependencies: AgentTablesToolsDependencies,
): ReadonlyArray<ToolEntry> {
  const { agentTables, requireThreadShell, resolveMateIdForThread, isFeatureEnabled } =
    dependencies;

  const unavailable = (): GatewayToolError | null =>
    isAgentTablesGatewayEnabled(agentTables, isFeatureEnabled)
      ? null
      : createAgentTablesDisabledError();

  const requireEnabled = () => {
    const disabled = unavailable();
    return disabled ? Effect.fail(disabled) : Effect.void;
  };

  const resolveOwnerId = (threadId: string, turnId: string | null) =>
    Effect.gen(function* () {
      const mateId = resolveMateIdForThread
        ? yield* resolveMateIdForThread({ threadId, turnId })
        : null;
      return mateId !== null && mateId.trim().length > 0
        ? deriveAgentTableOwnerId({ kind: "mate", id: mateId.trim() })
        : deriveAgentTableOwnerId({ kind: "thread", id: threadId });
    });

  const resolveCallerIdentity = (context: ToolContext) =>
    Effect.gen(function* () {
      const caller = yield* requireThreadShell(context.callerThreadId).pipe(
        Effect.mapError((error) => new GatewayToolError("CALLER_UNAVAILABLE", errorText(error))),
      );
      const scopeId = deriveAgentTableScopeId(caller.projectId);
      const ownerId = yield* resolveOwnerId(caller.id, context.callerTurnId);
      return { caller, scopeId, ownerId };
    });

  const wrapHandler = (
    run: (args: Record<string, unknown>, context: ToolContext) => Effect.Effect<unknown, unknown>,
  ): ToolEntry["handler"] => {
    return (args, context) =>
      Effect.gen(function* () {
        yield* requireEnabled();
        const payload = yield* run(args, context);
        return mcpToolResultJson(payload);
      }).pipe(
        Effect.catch((error) => Effect.succeed(gatewayToolErrorResult(toGatewayToolError(error)))),
      );
  };

  const tableQuery: ToolEntry = {
    requiredCapability: "thread:read",
    unavailable,
    definition: {
      name: QOOQI_TABLE_QUERY_TOOL_NAME,
      description:
        "Run a single read-only SQLite SELECT query (or WITH ... SELECT CTE) against this project's isolated agent tables. Scope and owner identity are derived automatically from your session; you can read tables you own or tables shared with you. Results are bounded by maxRows/maxBytes, secret-redacted, and report truncated/nextOffset when more rows remain. Use qooqi_table_execute for DDL or DML writes.",
      inputSchema: {
        type: "object",
        properties: {
          sql: {
            type: "string",
            maxLength: MAX_SQL_LENGTH,
            description: "Single read-only SELECT (or WITH ... SELECT) SQLite statement.",
          },
          params: SQL_PARAMS_INPUT_SCHEMA,
          maxRows: {
            type: "integer",
            minimum: 1,
            maximum: MAX_ROWS_PER_PAGE,
            description: `Maximum rows to return (1-${MAX_ROWS_PER_PAGE}, default ${MAX_ROWS_PER_PAGE}).`,
          },
          maxBytes: {
            type: "integer",
            minimum: MIN_BYTES_PER_PAGE,
            maximum: MAX_BYTES_PER_PAGE,
            description: `Maximum serialized row payload bytes (${MIN_BYTES_PER_PAGE}-${MAX_BYTES_PER_PAGE}, default ${MAX_BYTES_PER_PAGE}).`,
          },
          offset: {
            type: "integer",
            minimum: 0,
            description: "Zero-based row offset for paginating large query results.",
          },
          timeoutMs: {
            type: "integer",
            minimum: MIN_QUERY_TIMEOUT_MS,
            maximum: MAX_QUERY_TIMEOUT_MS,
            description: `Per-query timeout in milliseconds (${MIN_QUERY_TIMEOUT_MS}-${MAX_QUERY_TIMEOUT_MS}).`,
          },
        },
        required: ["sql"],
        additionalProperties: false,
      },
      annotations: { title: "Query agent tables", ...READ_ONLY_TOOL_ANNOTATIONS },
    },
    handler: wrapHandler((args, context) =>
      Effect.gen(function* () {
        const parsed = yield* Effect.try({
          try: () => {
            assertAllowedArgs(args, QUERY_ALLOWED_KEYS);
            const sql = readRequiredString(args, "sql");
            const classification = validateAndClassifySql(sql);
            if (!classification.ok) {
              throw new GatewayToolError("SQL_NOT_ALLOWED", classification.reason);
            }
            if (classification.statement.kind !== "select") {
              throw new GatewayToolError(
                "SQL_NOT_ALLOWED",
                `Tool "${QOOQI_TABLE_QUERY_TOOL_NAME}" only permits read-only SELECT queries. Use "${QOOQI_TABLE_EXECUTE_TOOL_NAME}" for DDL or DML statements.`,
              );
            }
            const params = readOptionalSqlParams(args);
            const maxRows = readOptionalBoundedInt(args, "maxRows", 1, MAX_ROWS_PER_PAGE);
            const maxBytes = readOptionalBoundedInt(
              args,
              "maxBytes",
              MIN_BYTES_PER_PAGE,
              MAX_BYTES_PER_PAGE,
            );
            const offset = readOptionalBoundedInt(args, "offset", 0, Number.MAX_SAFE_INTEGER) ?? 0;
            const timeoutMs = readOptionalBoundedInt(
              args,
              "timeoutMs",
              MIN_QUERY_TIMEOUT_MS,
              MAX_QUERY_TIMEOUT_MS,
            );
            return { sql, params, maxRows, maxBytes, offset, timeoutMs };
          },
          catch: toGatewayToolError,
        });

        const { scopeId, ownerId } = yield* resolveCallerIdentity(context);
        const effectiveMaxRows = clampMaxRows(parsed.maxRows);
        const effectiveMaxBytes = clampMaxBytes(parsed.maxBytes);
        const raw = yield* agentTables.query({
          scopeId,
          ownerId,
          sql: parsed.sql,
          ...(parsed.params !== undefined ? { params: parsed.params } : {}),
          maxRows: effectiveMaxRows,
          maxBytes: effectiveMaxBytes,
          offset: parsed.offset,
          ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
        });
        const safe = redactAndBoundQueryResult(raw, effectiveMaxBytes, parsed.offset);
        return {
          scopeId,
          ownerId,
          ...safe,
        };
      }),
    ),
  };

  const tableExecute: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    unavailable,
    definition: {
      name: QOOQI_TABLE_EXECUTE_TOOL_NAME,
      description:
        "Execute a single mutating SQLite DDL or DML statement (CREATE TABLE, CREATE VIRTUAL TABLE using fts5/rtree, CREATE INDEX, ALTER TABLE, DROP TABLE, DROP INDEX, INSERT, REPLACE, UPDATE, DELETE, including RETURNING) in this project's isolated agent tables. Scope and owner identity are derived automatically from your session; you can only modify tables you own or have write/admin access to. Use qooqi_table_query for read-only SELECT queries.",
      inputSchema: {
        type: "object",
        properties: {
          sql: {
            type: "string",
            maxLength: MAX_SQL_LENGTH,
            description: "Single DDL or DML SQLite statement.",
          },
          params: SQL_PARAMS_INPUT_SCHEMA,
          maxRows: {
            type: "integer",
            minimum: 1,
            maximum: MAX_ROWS_PER_PAGE,
            description: `Maximum RETURNING rows to return (1-${MAX_ROWS_PER_PAGE}).`,
          },
          maxBytes: {
            type: "integer",
            minimum: MIN_BYTES_PER_PAGE,
            maximum: MAX_BYTES_PER_PAGE,
            description: `Maximum serialized RETURNING row bytes (${MIN_BYTES_PER_PAGE}-${MAX_BYTES_PER_PAGE}).`,
          },
          timeoutMs: {
            type: "integer",
            minimum: MIN_QUERY_TIMEOUT_MS,
            maximum: MAX_QUERY_TIMEOUT_MS,
            description: `Statement timeout in milliseconds (${MIN_QUERY_TIMEOUT_MS}-${MAX_QUERY_TIMEOUT_MS}).`,
          },
        },
        required: ["sql"],
        additionalProperties: false,
      },
      annotations: { title: "Execute agent table SQL", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: wrapHandler((args, context) =>
      Effect.gen(function* () {
        const parsed = yield* Effect.try({
          try: () => {
            assertAllowedArgs(args, EXECUTE_ALLOWED_KEYS);
            const sql = readRequiredString(args, "sql");
            const classification = validateAndClassifySql(sql);
            if (!classification.ok) {
              throw new GatewayToolError("SQL_NOT_ALLOWED", classification.reason);
            }
            if (classification.statement.kind === "select") {
              throw new GatewayToolError(
                "SQL_NOT_ALLOWED",
                `Tool "${QOOQI_TABLE_EXECUTE_TOOL_NAME}" only executes DDL or DML statements. Use "${QOOQI_TABLE_QUERY_TOOL_NAME}" for read-only SELECT queries.`,
              );
            }
            const params = readOptionalSqlParams(args);
            const maxRows = readOptionalBoundedInt(args, "maxRows", 1, MAX_ROWS_PER_PAGE);
            const maxBytes = readOptionalBoundedInt(
              args,
              "maxBytes",
              MIN_BYTES_PER_PAGE,
              MAX_BYTES_PER_PAGE,
            );
            const timeoutMs = readOptionalBoundedInt(
              args,
              "timeoutMs",
              MIN_QUERY_TIMEOUT_MS,
              MAX_QUERY_TIMEOUT_MS,
            );
            return { sql, params, maxRows, maxBytes, timeoutMs };
          },
          catch: toGatewayToolError,
        });

        yield* context.assertCallerTurnActive();
        const { scopeId, ownerId } = yield* resolveCallerIdentity(context);
        const effectiveMaxRows = clampMaxRows(parsed.maxRows);
        const effectiveMaxBytes = clampMaxBytes(parsed.maxBytes);
        const raw = yield* agentTables.query({
          scopeId,
          ownerId,
          sql: parsed.sql,
          ...(parsed.params !== undefined ? { params: parsed.params } : {}),
          maxRows: effectiveMaxRows,
          maxBytes: effectiveMaxBytes,
          offset: 0,
          ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
        });
        const safe = redactAndBoundQueryResult(raw, effectiveMaxBytes, 0);
        return {
          scopeId,
          ownerId,
          ...safe,
        };
      }),
    ),
  };

  const tableList: ToolEntry = {
    requiredCapability: "thread:read",
    unavailable,
    definition: {
      name: QOOQI_TABLE_LIST_TOOL_NAME,
      description:
        "List agent tables in your current project scope that you own or have been granted access to. Returns bounded, secret-redacted metadata with explicit truncated/nextOffset pagination.",
      inputSchema: {
        type: "object",
        properties: {
          limit: {
            type: "integer",
            minimum: 1,
            maximum: MAX_LIST_TABLES_LIMIT,
            description: `Maximum tables to return (1-${MAX_LIST_TABLES_LIMIT}, default ${DEFAULT_LIST_TABLES_LIMIT}).`,
          },
          offset: {
            type: "integer",
            minimum: 0,
            description: "Zero-based offset into the table list.",
          },
          timeoutMs: {
            type: "integer",
            minimum: MIN_QUERY_TIMEOUT_MS,
            maximum: MAX_QUERY_TIMEOUT_MS,
          },
        },
        additionalProperties: false,
      },
      annotations: { title: "List agent tables", ...READ_ONLY_TOOL_ANNOTATIONS },
    },
    handler: wrapHandler((args, context) =>
      Effect.gen(function* () {
        const parsed = yield* Effect.try({
          try: () => {
            assertAllowedArgs(args, LIST_ALLOWED_KEYS);
            const limit =
              readOptionalBoundedInt(args, "limit", 1, MAX_LIST_TABLES_LIMIT) ??
              DEFAULT_LIST_TABLES_LIMIT;
            const offset = readOptionalBoundedInt(args, "offset", 0, Number.MAX_SAFE_INTEGER) ?? 0;
            const timeoutMs = readOptionalBoundedInt(
              args,
              "timeoutMs",
              MIN_QUERY_TIMEOUT_MS,
              MAX_QUERY_TIMEOUT_MS,
            );
            return { limit, offset, timeoutMs };
          },
          catch: toGatewayToolError,
        });

        const { scopeId, ownerId } = yield* resolveCallerIdentity(context);
        const all = yield* agentTables.listTables({
          scopeId,
          ownerId,
          ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
        });
        const totalCount = all.length;
        const page = all.slice(parsed.offset, parsed.offset + parsed.limit);
        const bounded: AgentTablesTableSummary[] = [];
        let bytes = 2; // "[]"
        let truncatedByBytes = false;
        for (const summary of page) {
          const safe = redactTableSummary(summary);
          const itemBytes =
            Buffer.byteLength(JSON.stringify(safe), "utf8") + (bounded.length > 0 ? 1 : 0);
          if (bytes + itemBytes > MAX_BYTES_PER_PAGE) {
            truncatedByBytes = true;
            break;
          }
          bounded.push(safe);
          bytes += itemBytes;
        }
        const truncated = truncatedByBytes || parsed.offset + bounded.length < totalCount;
        return {
          scopeId,
          ownerId,
          tables: bounded,
          totalCount,
          truncated,
          ...(truncated ? { nextOffset: parsed.offset + bounded.length } : {}),
        };
      }),
    ),
  };

  const tableDescribe: ToolEntry = {
    requiredCapability: "thread:read",
    unavailable,
    definition: {
      name: QOOQI_TABLE_DESCRIBE_TOOL_NAME,
      description:
        "Inspect a single agent table's ownership, sharing grants, and columns in your current project scope. Only tables you own or have read access to can be described.",
      inputSchema: {
        type: "object",
        properties: {
          tableName: {
            type: "string",
            maxLength: 128,
            description: "Exact name of the table to describe.",
          },
          timeoutMs: {
            type: "integer",
            minimum: MIN_QUERY_TIMEOUT_MS,
            maximum: MAX_QUERY_TIMEOUT_MS,
          },
        },
        required: ["tableName"],
        additionalProperties: false,
      },
      annotations: { title: "Describe an agent table", ...READ_ONLY_TOOL_ANNOTATIONS },
    },
    handler: wrapHandler((args, context) =>
      Effect.gen(function* () {
        const parsed = yield* Effect.try({
          try: () => {
            assertAllowedArgs(args, DESCRIBE_ALLOWED_KEYS);
            const tableName = readRequiredString(args, "tableName");
            const nameError = validateTableNameValue(tableName);
            if (nameError !== null) {
              throw new GatewayToolError("INVALID_TABLE_NAME", nameError);
            }
            const timeoutMs = readOptionalBoundedInt(
              args,
              "timeoutMs",
              MIN_QUERY_TIMEOUT_MS,
              MAX_QUERY_TIMEOUT_MS,
            );
            return { tableName, timeoutMs };
          },
          catch: toGatewayToolError,
        });

        const { scopeId, ownerId } = yield* resolveCallerIdentity(context);
        const described = yield* agentTables.describeTable({
          scopeId,
          ownerId,
          tableName: parsed.tableName,
          ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
        });
        const columns: AgentTablesColumnInfo[] = [];
        let bytes = 2;
        let truncated = false;
        for (const column of described.columns) {
          if (columns.length >= MAX_DESCRIBED_COLUMNS) {
            truncated = true;
            break;
          }
          const safe = redactColumnInfo(column);
          const itemBytes =
            Buffer.byteLength(JSON.stringify(safe), "utf8") + (columns.length > 0 ? 1 : 0);
          if (bytes + itemBytes > MAX_BYTES_PER_PAGE) {
            truncated = true;
            break;
          }
          columns.push(safe);
          bytes += itemBytes;
        }
        return {
          scopeId,
          ownerId,
          table: redactTableSummary(described.table),
          columns,
          totalColumns: described.columns.length,
          truncated,
        };
      }),
    ),
  };

  const tableShare: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    unavailable,
    definition: {
      name: QOOQI_TABLE_SHARE_TOOL_NAME,
      description:
        'Grant or revoke access to an agent table you own within your current project scope. Supply either targetThreadId (a thread in the same project) or targetOwnerId (a canonical ownerId or "*" for all agents in this project scope). Pass access="none" to revoke sharing.',
      inputSchema: {
        type: "object",
        properties: {
          tableName: {
            type: "string",
            maxLength: 128,
            description: "Exact name of the table you own.",
          },
          targetThreadId: {
            type: "string",
            description:
              "Thread ID in the same project to share with or unshare from. Mutually exclusive with targetOwnerId.",
          },
          targetOwnerId: {
            type: "string",
            description:
              'Canonical owner ID (as returned in ownerId by table tools) or "*" for all agents in this project scope. Mutually exclusive with targetThreadId.',
          },
          access: {
            type: "string",
            enum: ["read", "write", "admin", "none"],
            description:
              'Access level to grant ("read", "write", "admin"), or "none" to revoke the grant.',
          },
          timeoutMs: {
            type: "integer",
            minimum: MIN_QUERY_TIMEOUT_MS,
            maximum: MAX_QUERY_TIMEOUT_MS,
          },
        },
        required: ["tableName", "access"],
        additionalProperties: false,
      },
      annotations: { title: "Share or unshare an agent table", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: wrapHandler((args, context) =>
      Effect.gen(function* () {
        const parsed = yield* Effect.try({
          try: () => {
            assertAllowedArgs(args, SHARE_ALLOWED_KEYS);
            const tableName = readRequiredString(args, "tableName");
            const nameError = validateTableNameValue(tableName);
            if (nameError !== null) {
              throw new GatewayToolError("INVALID_TABLE_NAME", nameError);
            }
            const targetThreadId = readOptionalString(args, "targetThreadId");
            const targetOwnerId = readOptionalString(args, "targetOwnerId");
            if (
              (targetThreadId === undefined && targetOwnerId === undefined) ||
              (targetThreadId !== undefined && targetOwnerId !== undefined)
            ) {
              throw new GatewayToolError(
                "INVALID_INPUT",
                'Specify exactly one of "targetThreadId" or "targetOwnerId".',
              );
            }
            if (targetOwnerId !== undefined && !isValidShareTargetOwnerId(targetOwnerId)) {
              throw new GatewayToolError(
                "INVALID_OWNER_ID",
                `Invalid targetOwnerId "${targetOwnerId}".`,
              );
            }
            const accessRaw = readRequiredString(args, "access");
            if (
              accessRaw !== "read" &&
              accessRaw !== "write" &&
              accessRaw !== "admin" &&
              accessRaw !== "none"
            ) {
              throw new GatewayToolError(
                "INVALID_INPUT",
                'Argument "access" must be "read", "write", "admin", or "none".',
              );
            }
            const timeoutMs = readOptionalBoundedInt(
              args,
              "timeoutMs",
              MIN_QUERY_TIMEOUT_MS,
              MAX_QUERY_TIMEOUT_MS,
            );
            return {
              tableName,
              targetThreadId,
              targetOwnerId,
              access: accessRaw as AgentTableAccessLevel | "none",
              timeoutMs,
            };
          },
          catch: toGatewayToolError,
        });

        yield* context.assertCallerTurnActive();
        const { caller, scopeId, ownerId } = yield* resolveCallerIdentity(context);

        let resolvedTargetOwnerId: string;
        if (parsed.targetThreadId !== undefined) {
          const targetThread = yield* requireThreadShell(parsed.targetThreadId).pipe(
            Effect.mapError((error) => new GatewayToolError("NOT_FOUND", errorText(error))),
          );
          if (targetThread.projectId !== caller.projectId) {
            return yield* Effect.fail(
              new GatewayToolError(
                "PERMISSION_DENIED",
                "Cannot share an agent table with a thread in a different project.",
              ),
            );
          }
          resolvedTargetOwnerId = yield* resolveOwnerId(targetThread.id, null);
        } else {
          resolvedTargetOwnerId = parsed.targetOwnerId!;
        }

        const updated =
          parsed.access === "none"
            ? yield* agentTables.unshareTable({
                scopeId,
                ownerId,
                tableName: parsed.tableName,
                targetOwnerId: resolvedTargetOwnerId,
                ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
              })
            : yield* agentTables.shareTable({
                scopeId,
                ownerId,
                tableName: parsed.tableName,
                targetOwnerId: resolvedTargetOwnerId,
                access: parsed.access,
                ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
              });

        return {
          scopeId,
          ownerId,
          action: parsed.access === "none" ? "unshared" : "shared",
          targetOwnerId: resolvedTargetOwnerId,
          access: parsed.access,
          table: redactTableSummary(updated),
          truncated: false,
        };
      }),
    ),
  };

  return [tableQuery, tableExecute, tableList, tableDescribe, tableShare];
}
