import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ProjectId, ThreadId, type OrchestrationThreadShell } from "@qooqi/contracts";
import {
  QOOQI_CANARY_BUNDLE_ID,
  QOOQI_DESKTOP_BUNDLE_ID_ENV,
  QOOQI_DEVELOPMENT_BUNDLE_ID,
  QOOQI_PRODUCTION_BUNDLE_ID,
  QOOQI_REMOTE_BUNDLE_ID,
} from "@qooqi/shared/desktopIdentity";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeAgentTablesServiceLayer } from "../agentTables/Layers/AgentTablesService.ts";
import {
  AgentTablesService,
  type AgentTablesServiceShape,
} from "../agentTables/Services/AgentTablesService.ts";
import { isValidOwnerId, isValidScopeId } from "../agentTables/agentTablesSchema.ts";
import { clearRegisteredSecrets, registerSecretValue } from "../secrets/runtimeSecretRedaction.ts";
import {
  AGENT_TABLES_TOOL_NAMES,
  QOOQI_TABLE_DESCRIBE_TOOL_NAME,
  QOOQI_TABLE_EXECUTE_TOOL_NAME,
  QOOQI_TABLE_LIST_TOOL_NAME,
  QOOQI_TABLE_QUERY_TOOL_NAME,
  QOOQI_TABLE_SHARE_TOOL_NAME,
  deriveAgentTableOwnerId,
  deriveAgentTableScopeId,
  makeAgentGatewayTablesTools,
} from "./agentTablesTools.ts";
import type { McpToolCallResult } from "./protocol.ts";
import type { ToolContext, ToolEntry } from "./toolRuntime.ts";

function makeContext(threadId: string, overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    principal: {
      kind: "provider-session",
      sessionKey: `session:${threadId}`,
      threadId,
      provider: "codex",
      turnId: `turn:${threadId}`,
    },
    callerThreadId: threadId,
    callerThreadLabel: `Label ${threadId}`,
    callerSessionKey: `session:${threadId}`,
    callerProvider: "codex",
    callerCapabilities: new Set(["thread:read", "thread:write"]),
    callerTurnId: `turn:${threadId}`,
    assertCallerTurnActive: () => Effect.void,
    jsonRpcRequestId: 1,
    ...overrides,
  };
}

function makeThreadShell(threadId: string, projectId: string): OrchestrationThreadShell {
  return {
    id: ThreadId.makeUnsafe(threadId),
    projectId: ProjectId.makeUnsafe(projectId),
  } as OrchestrationThreadShell;
}

function parseToolResult(result: McpToolCallResult): Record<string, unknown> {
  const first = result.content[0];
  if (!first || first.type !== "text") {
    throw new Error("Expected text MCP tool result.");
  }
  return JSON.parse(first.text) as Record<string, unknown>;
}

describe("agentTablesTools", () => {
  let tempHome: string;

  beforeEach(async () => {
    clearRegisteredSecrets();
    vi.unstubAllEnvs();
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_REMOTE_BUNDLE_ID);
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-gateway-tables-test-"));
  });

  afterEach(async () => {
    clearRegisteredSecrets();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  async function withLiveTools<A>(
    program: (helpers: {
      readonly service: AgentTablesServiceShape;
      readonly byName: ReadonlyMap<string, ToolEntry>;
      readonly call: (
        name: string,
        args: Record<string, unknown>,
        ctx: ToolContext,
      ) => Effect.Effect<McpToolCallResult>;
    }) => Effect.Effect<A>,
    options: {
      readonly threads?: ReadonlyMap<string, OrchestrationThreadShell>;
      readonly mateIdsByThread?: ReadonlyMap<string, string>;
      readonly serviceEnabled?: boolean;
    } = {},
  ): Promise<A> {
    const threads =
      options.threads ??
      new Map<string, OrchestrationThreadShell>([
        ["thread-a", makeThreadShell("thread-a", "project-1")],
        ["thread-b", makeThreadShell("thread-b", "project-1")],
        ["thread-other-project", makeThreadShell("thread-other-project", "project-2")],
      ]);
    const layer = makeAgentTablesServiceLayer({
      qooqiHome: tempHome,
      enabled: options.serviceEnabled ?? true,
    });
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* AgentTablesService;
          const tools = makeAgentGatewayTablesTools({
            agentTables: service,
            requireThreadShell: (threadId) => {
              const found = threads.get(threadId);
              return found
                ? Effect.succeed(found)
                : Effect.fail(new Error(`Thread "${threadId}" was not found.`));
            },
            ...(options.mateIdsByThread
              ? {
                  resolveMateIdForThread: ({ threadId }) =>
                    Effect.succeed(options.mateIdsByThread?.get(threadId) ?? null),
                }
              : {}),
          });
          const byName = new Map(tools.map((tool) => [tool.definition.name, tool]));
          const call = (name: string, args: Record<string, unknown>, ctx: ToolContext) => {
            const entry = byName.get(name);
            if (!entry) throw new Error(`Missing tool ${name}`);
            return entry.handler(args, ctx);
          };
          return yield* program({ service, byName, call });
        }).pipe(Effect.provide(layer)),
      ),
    );
  }

  it("derives valid, deterministic, collision-resistant scopeId and ownerId even for exotic IDs", () => {
    const scope1 = deriveAgentTableScopeId("project:alpha/../../etc");
    const scope2 = deriveAgentTableScopeId("project:beta");
    expect(isValidScopeId(scope1)).toBe(true);
    expect(isValidScopeId(scope2)).toBe(true);
    expect(scope1).not.toBe(scope2);
    expect(scope1).toBe(deriveAgentTableScopeId("project:alpha/../../etc"));

    const thrOwner = deriveAgentTableOwnerId({ kind: "thread", id: "thread:with:colons" });
    const mateOwner = deriveAgentTableOwnerId({ kind: "mate", id: "thread:with:colons" });
    expect(isValidOwnerId(thrOwner)).toBe(true);
    expect(isValidOwnerId(mateOwner)).toBe(true);
    expect(thrOwner).not.toBe(mateOwner);
  });

  it("exposes exact 5 tools with read/write capabilities and omits scopeId/ownerId from schemas", async () => {
    await withLiveTools(({ byName }) =>
      Effect.sync(() => {
        expect([...byName.keys()]).toEqual([...AGENT_TABLES_TOOL_NAMES]);
        for (const readTool of [
          QOOQI_TABLE_QUERY_TOOL_NAME,
          QOOQI_TABLE_LIST_TOOL_NAME,
          QOOQI_TABLE_DESCRIBE_TOOL_NAME,
        ]) {
          const entry = byName.get(readTool)!;
          expect(entry.requiredCapability).toBe("thread:read");
          expect(entry.requiresActiveTurn).toBeUndefined();
          const props = entry.definition.inputSchema.properties as Record<string, unknown>;
          expect(props.scopeId).toBeUndefined();
          expect(props.ownerId).toBeUndefined();
          expect(entry.definition.inputSchema.additionalProperties).toBe(false);
        }
        for (const writeTool of [QOOQI_TABLE_EXECUTE_TOOL_NAME, QOOQI_TABLE_SHARE_TOOL_NAME]) {
          const entry = byName.get(writeTool)!;
          expect(entry.requiredCapability).toBe("thread:write");
          expect(entry.requiresActiveTurn).toBe(true);
          const props = entry.definition.inputSchema.properties as Record<string, unknown>;
          expect(props.scopeId).toBeUndefined();
          expect(props.ownerId).toBeUndefined();
          expect(entry.definition.inputSchema.additionalProperties).toBe(false);
        }
      }),
    );
  });

  it("supports end-to-end CRUD, pagination, list, describe, sharing, and unsharing across threads", async () => {
    const ctxA = makeContext("thread-a");
    const ctxB = makeContext("thread-b");
    const ctxOtherProject = makeContext("thread-other-project");

    await withLiveTools(({ call }) =>
      Effect.gen(function* () {
        const created = yield* call(
          QOOQI_TABLE_EXECUTE_TOOL_NAME,
          {
            sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL, score INTEGER DEFAULT 0)",
          },
          ctxA,
        );
        expect(created.isError).toBeUndefined();
        const createdJson = parseToolResult(created);
        expect(createdJson.scopeId).toBe(deriveAgentTableScopeId("project-1"));
        expect(createdJson.ownerId).toBe(
          deriveAgentTableOwnerId({ kind: "thread", id: "thread-a" }),
        );
        expect(createdJson.truncated).toBe(false);

        const insPlain = yield* call(
          QOOQI_TABLE_EXECUTE_TOOL_NAME,
          {
            sql: "INSERT INTO notes (body, score) VALUES (?, ?)",
            params: ["note-1", 10],
          },
          ctxA,
        );
        expect(insPlain.isError).toBeUndefined();
        const insPlainJson = parseToolResult(insPlain);
        expect(insPlainJson.changes).toBe(1);
        expect(insPlainJson.lastInsertRowid).toBe(1);

        for (let i = 2; i <= 5; i += 1) {
          const ins = yield* call(
            QOOQI_TABLE_EXECUTE_TOOL_NAME,
            {
              sql: "INSERT INTO notes (body, score) VALUES (?, ?) RETURNING id, body",
              params: [`note-${i}`, i * 10],
            },
            ctxA,
          );
          expect(ins.isError).toBeUndefined();
          const insJson = parseToolResult(ins);
          expect(insJson.rows).toEqual([{ id: i, body: `note-${i}` }]);
        }

        // Paginated SELECT via qooqi_table_query
        const page1 = yield* call(
          QOOQI_TABLE_QUERY_TOOL_NAME,
          {
            sql: "SELECT id, body, score FROM notes WHERE score >= :min ORDER BY id ASC",
            params: { min: 10 },
            maxRows: 2,
          },
          ctxA,
        );
        expect(page1.isError).toBeUndefined();
        const page1Json = parseToolResult(page1);
        expect(page1Json.rows).toEqual([
          { id: 1, body: "note-1", score: 10 },
          { id: 2, body: "note-2", score: 20 },
        ]);
        expect(page1Json.truncated).toBe(true);
        expect(page1Json.truncationReason).toBe("max_rows");
        expect(page1Json.nextOffset).toBe(2);

        const page2 = yield* call(
          QOOQI_TABLE_QUERY_TOOL_NAME,
          {
            sql: "SELECT id, body, score FROM notes ORDER BY id ASC",
            maxRows: 10,
            offset: 2,
          },
          ctxA,
        );
        const page2Json = parseToolResult(page2);
        expect(page2Json.rows).toHaveLength(3);
        expect(page2Json.truncated).toBe(false);

        // List & describe
        const listed = parseToolResult(yield* call(QOOQI_TABLE_LIST_TOOL_NAME, {}, ctxA));
        expect(listed.truncated).toBe(false);
        expect((listed.tables as Array<{ name: string }>).map((t) => t.name)).toEqual(["notes"]);

        const described = parseToolResult(
          yield* call(QOOQI_TABLE_DESCRIBE_TOOL_NAME, { tableName: "notes" }, ctxA),
        );
        expect(described.truncated).toBe(false);
        expect((described.columns as Array<{ name: string }>).map((c) => c.name)).toEqual([
          "id",
          "body",
          "score",
        ]);

        // Thread B in same project cannot read or drop Thread A's private table before sharing.
        const deniedRead = yield* call(
          QOOQI_TABLE_QUERY_TOOL_NAME,
          { sql: "SELECT * FROM notes" },
          ctxB,
        );
        expect(deniedRead.isError).toBe(true);
        expect((parseToolResult(deniedRead).error as { code: string }).code).toBe(
          "PERMISSION_DENIED",
        );

        const deniedDrop = yield* call(
          QOOQI_TABLE_EXECUTE_TOOL_NAME,
          { sql: "DROP TABLE notes" },
          ctxB,
        );
        expect(deniedDrop.isError).toBe(true);
        expect((parseToolResult(deniedDrop).error as { code: string }).code).toBe(
          "PERMISSION_DENIED",
        );

        // Share read access with thread-b
        const sharedRead = yield* call(
          QOOQI_TABLE_SHARE_TOOL_NAME,
          { tableName: "notes", targetThreadId: "thread-b", access: "read" },
          ctxA,
        );
        expect(sharedRead.isError).toBeUndefined();
        expect(parseToolResult(sharedRead).action).toBe("shared");

        // Thread B can now query, but STILL cannot write or drop.
        const allowedRead = yield* call(
          QOOQI_TABLE_QUERY_TOOL_NAME,
          { sql: "SELECT count(*) AS cnt FROM notes" },
          ctxB,
        );
        expect(allowedRead.isError).toBeUndefined();
        expect(parseToolResult(allowedRead).rows).toEqual([{ cnt: 5 }]);

        const deniedWrite = yield* call(
          QOOQI_TABLE_EXECUTE_TOOL_NAME,
          { sql: "DELETE FROM notes WHERE id = 1" },
          ctxB,
        );
        expect(deniedWrite.isError).toBe(true);
        expect((parseToolResult(deniedWrite).error as { code: string }).code).toBe(
          "PERMISSION_DENIED",
        );

        // Revoke sharing with access: "none"
        const revoked = yield* call(
          QOOQI_TABLE_SHARE_TOOL_NAME,
          { tableName: "notes", targetThreadId: "thread-b", access: "none" },
          ctxA,
        );
        expect(revoked.isError).toBeUndefined();
        expect(parseToolResult(revoked).action).toBe("unshared");

        const deniedAfterRevoke = yield* call(
          QOOQI_TABLE_QUERY_TOOL_NAME,
          { sql: "SELECT * FROM notes" },
          ctxB,
        );
        expect(deniedAfterRevoke.isError).toBe(true);
        expect((parseToolResult(deniedAfterRevoke).error as { code: string }).code).toBe(
          "PERMISSION_DENIED",
        );

        // Wildcard share "*" stays isolated inside project-1; project-2 STILL cannot see it.
        yield* call(
          QOOQI_TABLE_SHARE_TOOL_NAME,
          { tableName: "notes", targetOwnerId: "*", access: "read" },
          ctxA,
        );
        const project2List = parseToolResult(
          yield* call(QOOQI_TABLE_LIST_TOOL_NAME, {}, ctxOtherProject),
        );
        expect(project2List.tables).toEqual([]);
        expect(project2List.scopeId).toBe(deriveAgentTableScopeId("project-2"));
      }),
    );
  });

  it("hard-rejects caller-supplied scopeId/ownerId spoofing and cross-project sharing with zero DB calls", async () => {
    let serviceCalls = 0;
    const spyService: AgentTablesServiceShape = {
      enabled: true,
      rootDir: tempHome,
      query: () => {
        serviceCalls += 1;
        return Effect.die("must not be called");
      },
      listTables: () => {
        serviceCalls += 1;
        return Effect.die("must not be called");
      },
      describeTable: () => {
        serviceCalls += 1;
        return Effect.die("must not be called");
      },
      shareTable: () => {
        serviceCalls += 1;
        return Effect.die("must not be called");
      },
      unshareTable: () => {
        serviceCalls += 1;
        return Effect.die("must not be called");
      },
      closeScope: () => Effect.void,
      getWorkerPid: () => Effect.succeed(null),
    };

    const threads = new Map([
      ["thread-a", makeThreadShell("thread-a", "project-1")],
      ["thread-other", makeThreadShell("thread-other", "project-2")],
    ]);
    const tools = makeAgentGatewayTablesTools({
      agentTables: spyService,
      requireThreadShell: (id) =>
        threads.has(id) ? Effect.succeed(threads.get(id)!) : Effect.fail(new Error("missing")),
    });
    const byName = new Map(tools.map((tool) => [tool.definition.name, tool]));
    const ctx = makeContext("thread-a");

    const spoofAttempts: ReadonlyArray<{
      readonly tool: string;
      readonly args: Record<string, unknown>;
      readonly expectedCode: string;
    }> = [
      {
        tool: QOOQI_TABLE_QUERY_TOOL_NAME,
        args: { sql: "SELECT 1", scopeId: "project-2" },
        expectedCode: "INVALID_INPUT",
      },
      {
        tool: QOOQI_TABLE_EXECUTE_TOOL_NAME,
        args: { sql: "CREATE TABLE t (id INTEGER)", ownerId: "agent-b" },
        expectedCode: "INVALID_INPUT",
      },
      {
        tool: QOOQI_TABLE_LIST_TOOL_NAME,
        args: { scopeId: "other_scope" },
        expectedCode: "INVALID_INPUT",
      },
      {
        tool: QOOQI_TABLE_DESCRIBE_TOOL_NAME,
        args: { tableName: "notes", ownerId: "victim" },
        expectedCode: "INVALID_INPUT",
      },
      {
        tool: QOOQI_TABLE_SHARE_TOOL_NAME,
        args: {
          tableName: "notes",
          targetOwnerId: "*",
          access: "read",
          scopeId: "project-2",
        },
        expectedCode: "INVALID_INPUT",
      },
      {
        tool: QOOQI_TABLE_SHARE_TOOL_NAME,
        args: {
          tableName: "notes",
          targetThreadId: "thread-other",
          access: "read",
        },
        expectedCode: "PERMISSION_DENIED",
      },
    ];

    for (const attempt of spoofAttempts) {
      const result = await Effect.runPromise(byName.get(attempt.tool)!.handler(attempt.args, ctx));
      expect(result.isError).toBe(true);
      expect((parseToolResult(result).error as { code: string }).code).toBe(attempt.expectedCode);
    }
    expect(serviceCalls).toBe(0);
  });

  it("enforces read/write SQL separation, blocks dangerous SQL, and derives distinct mate ownerIds", async () => {
    const ctxMateA = makeContext("thread-mate-a");
    const ctxMateB = makeContext("thread-mate-b");
    const threads = new Map([
      ["thread-mate-a", makeThreadShell("thread-mate-a", "project-1")],
      ["thread-mate-b", makeThreadShell("thread-mate-b", "project-1")],
    ]);
    const mateIdsByThread = new Map([
      ["thread-mate-a", "mate-alpha"],
      ["thread-mate-b", "mate-beta"],
    ]);

    await withLiveTools(
      ({ call }) =>
        Effect.gen(function* () {
          // qooqi_table_query rejects writes & PRAGMA/ATTACH
          for (const badQuery of [
            "CREATE TABLE sneaky (id INTEGER)",
            "INSERT INTO sneaky VALUES (1)",
            "PRAGMA user_version",
            "ATTACH DATABASE '/tmp/x.db' AS x",
            "SELECT 1; DROP TABLE x",
          ]) {
            const res = yield* call(QOOQI_TABLE_QUERY_TOOL_NAME, { sql: badQuery }, ctxMateA);
            expect(res.isError).toBe(true);
            expect((parseToolResult(res).error as { code: string }).code).toBe("SQL_NOT_ALLOWED");
          }

          // qooqi_table_execute rejects pure SELECT
          const selectInExec = yield* call(
            QOOQI_TABLE_EXECUTE_TOOL_NAME,
            { sql: "SELECT 1" },
            ctxMateA,
          );
          expect(selectInExec.isError).toBe(true);
          expect((parseToolResult(selectInExec).error as { code: string }).code).toBe(
            "SQL_NOT_ALLOWED",
          );

          // Mate A creates a table -> owned by mate-alpha, inaccessible to mate-beta
          const created = parseToolResult(
            yield* call(
              QOOQI_TABLE_EXECUTE_TOOL_NAME,
              { sql: "CREATE TABLE mate_ledger (id INTEGER PRIMARY KEY, entry TEXT)" },
              ctxMateA,
            ),
          );
          expect(created.ownerId).toBe(deriveAgentTableOwnerId({ kind: "mate", id: "mate-alpha" }));

          const mateBDrop = yield* call(
            QOOQI_TABLE_EXECUTE_TOOL_NAME,
            { sql: "DROP TABLE mate_ledger" },
            ctxMateB,
          );
          expect(mateBDrop.isError).toBe(true);
          expect((parseToolResult(mateBDrop).error as { code: string }).code).toBe(
            "PERMISSION_DENIED",
          );
        }),
      { threads, mateIdsByThread },
    );
  });

  it("redacts registered and static secrets from query rows, RETURNING rows, and errors", async () => {
    const runtimeSecret = "qooqi_live_super_secret_token_987654321";
    registerSecretValue(runtimeSecret);
    const ctx = makeContext("thread-a");

    await withLiveTools(({ call }) =>
      Effect.gen(function* () {
        yield* call(
          QOOQI_TABLE_EXECUTE_TOOL_NAME,
          { sql: "CREATE TABLE secrets_test (id INTEGER PRIMARY KEY, payload TEXT)" },
          ctx,
        );
        const inserted = parseToolResult(
          yield* call(
            QOOQI_TABLE_EXECUTE_TOOL_NAME,
            {
              sql: "INSERT INTO secrets_test (payload) VALUES (?) RETURNING id, payload",
              params: [
                `runtime=${runtimeSecret} openai=sk-proj-ABCDEFGHIJKLMN1234567890 auth=Bearer supersecrettoken12345`,
              ],
            },
            ctx,
          ),
        );
        const returningPayload = String(
          ((inserted.rows as Array<{ payload: string }>)[0] ?? {}).payload ?? "",
        );
        expect(returningPayload).not.toContain(runtimeSecret);
        expect(returningPayload).not.toContain("sk-proj-ABCDEFGHIJKLMN1234567890");
        expect(returningPayload).not.toContain("supersecrettoken12345");
        expect(returningPayload).toContain("[redacted]");

        const queried = parseToolResult(
          yield* call(
            QOOQI_TABLE_QUERY_TOOL_NAME,
            { sql: "SELECT payload FROM secrets_test" },
            ctx,
          ),
        );
        const queriedPayload = String(
          ((queried.rows as Array<{ payload: string }>)[0] ?? {}).payload ?? "",
        );
        expect(queriedPayload).not.toContain(runtimeSecret);
        expect(queriedPayload).not.toContain("sk-proj-ABCDEFGHIJKLMN1234567890");
        expect(queriedPayload).toContain("[redacted]");
      }),
    );
  });

  it("hides and refuses all tools on Stable (production) via BETA_ONLY_FEATURES with zero DB/process I/O", async () => {
    let serviceCalls = 0;
    let threadLookups = 0;
    const spyService: AgentTablesServiceShape = {
      enabled: true,
      rootDir: tempHome,
      query: () => {
        serviceCalls += 1;
        return Effect.die("must not run on Stable");
      },
      listTables: () => {
        serviceCalls += 1;
        return Effect.die("must not run on Stable");
      },
      describeTable: () => {
        serviceCalls += 1;
        return Effect.die("must not run on Stable");
      },
      shareTable: () => {
        serviceCalls += 1;
        return Effect.die("must not run on Stable");
      },
      unshareTable: () => {
        serviceCalls += 1;
        return Effect.die("must not run on Stable");
      },
      closeScope: () => Effect.void,
      getWorkerPid: () => Effect.succeed(null),
    };

    const tools = makeAgentGatewayTablesTools({
      agentTables: spyService,
      requireThreadShell: () => {
        threadLookups += 1;
        return Effect.succeed(makeThreadShell("thread-a", "project-1"));
      },
    });

    // Enabled on pre-release desktop flavors
    for (const bundleId of [
      QOOQI_REMOTE_BUNDLE_ID,
      QOOQI_CANARY_BUNDLE_ID,
      QOOQI_DEVELOPMENT_BUNDLE_ID,
    ]) {
      vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, bundleId);
      for (const tool of tools) {
        expect(tool.unavailable?.()).toBeNull();
      }
    }

    // Disabled on Stable (`production`): hidden (`unavailable !== null`) AND refused (`FEATURE_DISABLED`)
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_PRODUCTION_BUNDLE_ID);
    const ctx = makeContext("thread-a");
    for (const tool of tools) {
      const unavail = tool.unavailable?.();
      expect(unavail).not.toBeNull();
      expect(unavail?.code).toBe("FEATURE_DISABLED");

      const direct = await Effect.runPromise(tool.handler({ sql: "SELECT 1" }, ctx));
      expect(direct.isError).toBe(true);
      expect((parseToolResult(direct).error as { code: string }).code).toBe("FEATURE_DISABLED");
    }

    expect(serviceCalls).toBe(0);
    expect(threadLookups).toBe(0);
  });
});
