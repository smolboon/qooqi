import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { AutomationId, ProjectId, ThreadId, type OrchestrationThreadShell } from "@qooqi/contracts";
import {
  QOOQI_CANARY_BUNDLE_ID,
  QOOQI_DESKTOP_BUNDLE_ID_ENV,
  QOOQI_DEVELOPMENT_BUNDLE_ID,
  QOOQI_PRODUCTION_BUNDLE_ID,
  QOOQI_REMOTE_BUNDLE_ID,
} from "@qooqi/shared/desktopIdentity";
import { Effect, Option } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeAutomationDagServiceLayer } from "../automationDag/Layers/AutomationDagService.ts";
import {
  AutomationDagService,
  type AutomationDagServiceShape,
} from "../automationDag/Services/AutomationDagService.ts";
import { clearRegisteredSecrets, registerSecretValue } from "../secrets/runtimeSecretRedaction.ts";
import {
  AGENT_WAITS_TOOL_NAMES,
  QOOQI_AWAIT_EVENT_TOOL_NAME,
  QOOQI_CANCEL_WAIT_TOOL_NAME,
  QOOQI_LIST_WAITS_TOOL_NAME,
  makeAgentGatewayWaitsTools,
} from "./agentWaitsTools.ts";
import type { McpToolCallResult } from "./protocol.ts";
import type { ToolContext, ToolEntry } from "./toolRuntime.ts";

const FIXED_NOW_ISO = "2026-12-14T10:00:00.000Z";
const FIXED_NOW_MS = Date.parse(FIXED_NOW_ISO);
const FUTURE_WAKE_ISO = "2026-12-14T11:00:00.000Z";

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

describe("agentWaitsTools", () => {
  let tempHome: string;

  beforeEach(async () => {
    clearRegisteredSecrets();
    vi.unstubAllEnvs();
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_REMOTE_BUNDLE_ID);
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-gateway-waits-test-"));
  });

  afterEach(async () => {
    clearRegisteredSecrets();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  async function withLiveTools<A, E = never>(
    program: (helpers: {
      readonly service: AutomationDagServiceShape;
      readonly byName: ReadonlyMap<string, ToolEntry>;
      readonly call: (
        name: string,
        args: Record<string, unknown>,
        ctx: ToolContext,
      ) => Effect.Effect<McpToolCallResult>;
    }) => Effect.Effect<A, E>,
    options: {
      readonly threads?: ReadonlyMap<string, OrchestrationThreadShell>;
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
    const layer = makeAutomationDagServiceLayer({
      qooqiHome: tempHome,
      enabled: options.serviceEnabled ?? true,
      clock: { nowMs: () => FIXED_NOW_MS, monotonicMs: () => 0 },
    });
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* AutomationDagService;
          const tools = makeAgentGatewayWaitsTools({
            automationDag: service,
            snapshotQuery: {
              getThreadShellById: (threadId) =>
                Effect.succeed(Option.fromNullishOr(threads.get(threadId))),
            },
            requireThreadShell: (threadId) => {
              const found = threads.get(threadId);
              return found
                ? Effect.succeed(found)
                : Effect.fail(new Error(`Thread "${threadId}" was not found.`));
            },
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

  it("exposes exact 3 tools with strict capabilities and schemas excluding identity/shell fields", async () => {
    await withLiveTools(({ byName }) =>
      Effect.sync(() => {
        expect([...byName.keys()]).toEqual([...AGENT_WAITS_TOOL_NAMES]);

        const awaitEntry = byName.get(QOOQI_AWAIT_EVENT_TOOL_NAME)!;
        expect(awaitEntry.requiredCapability).toBe("thread:write");
        expect(awaitEntry.requiresActiveTurn).toBe(true);
        const awaitProps = awaitEntry.definition.inputSchema.properties as Record<string, unknown>;
        expect(awaitProps.ownerThreadId).toBeUndefined();
        expect(awaitProps.ownerAutomationId).toBeUndefined();
        expect(awaitProps.projectId).toBeUndefined();
        expect(awaitProps.command).toBeUndefined();
        expect(awaitProps.shell).toBeUndefined();
        expect(awaitProps.script).toBeUndefined();
        expect(awaitEntry.definition.inputSchema.additionalProperties).toBe(false);

        const listEntry = byName.get(QOOQI_LIST_WAITS_TOOL_NAME)!;
        expect(listEntry.requiredCapability).toBe("thread:read");
        expect(listEntry.requiresActiveTurn).toBeUndefined();
        expect(listEntry.definition.inputSchema.additionalProperties).toBe(false);

        const cancelEntry = byName.get(QOOQI_CANCEL_WAIT_TOOL_NAME)!;
        expect(cancelEntry.requiredCapability).toBe("thread:write");
        expect(cancelEntry.requiresActiveTurn).toBe(true);
        expect(cancelEntry.definition.inputSchema.additionalProperties).toBe(false);
      }),
    );
  });

  it("supports timer, thread-settled, and built-in watch-gate waits plus listing, pagination, and cancellation", async () => {
    const ctxA = makeContext("thread-a");

    await withLiveTools(({ call }) =>
      Effect.gen(function* () {
        // 1. Timer wait
        const timerRes = yield* call(
          QOOQI_AWAIT_EVENT_TOOL_NAME,
          {
            label: "Check deploy in an hour",
            condition: { type: "timer", wakeAt: FUTURE_WAKE_ISO },
          },
          ctxA,
        );
        expect(timerRes.isError).toBeUndefined();
        const timerJson = parseToolResult(timerRes);
        expect(timerJson.releaseSession).toBe(true);
        const timerWait = timerJson.wait as {
          id: string;
          ownerThreadId: string;
          status: string;
          condition: { type: string; wakeAt: string };
        };
        expect(timerWait.ownerThreadId).toBe("thread-a");
        expect(timerWait.status).toBe("waiting");
        expect(timerWait.condition).toEqual({ type: "timer", wakeAt: FUTURE_WAKE_ISO });

        // 2. Thread-settled wait on sibling thread in the same project
        const settledRes = yield* call(
          QOOQI_AWAIT_EVENT_TOOL_NAME,
          {
            label: "Wait for worker B",
            condition: {
              type: "thread-settled",
              threadId: "thread-b",
              expectedStatus: "completed",
            },
            timeoutSeconds: 1800,
          },
          ctxA,
        );
        expect(settledRes.isError).toBeUndefined();
        expect((parseToolResult(settledRes).wait as { ownerThreadId: string }).ownerThreadId).toBe(
          "thread-a",
        );

        // 3. Built-in watch-gate waits: pr-checks, branch-head, url
        const prRes = yield* call(
          QOOQI_AWAIT_EVENT_TOOL_NAME,
          {
            condition: {
              type: "watch-gate",
              gate: { type: "pr-checks", repository: "smolboon/qooqi", number: 42 },
              mode: "match",
              expectedFields: { checks: "passing" },
            },
          },
          ctxA,
        );
        expect(prRes.isError).toBeUndefined();
        const prWait = parseToolResult(prRes).wait as {
          condition: { type: string; projectId: string };
        };
        expect(prWait.condition.projectId).toBe("project-1");

        const branchRes = yield* call(
          QOOQI_AWAIT_EVENT_TOOL_NAME,
          {
            condition: {
              type: "watch-gate",
              gate: { type: "branch-head", branch: "main", remote: "origin" },
              mode: "changed",
            },
          },
          ctxA,
        );
        expect(branchRes.isError).toBeUndefined();

        const urlRes = yield* call(
          QOOQI_AWAIT_EVENT_TOOL_NAME,
          {
            condition: {
              type: "watch-gate",
              gate: { type: "url", url: "https://status.example.com/health" },
              mode: "changed",
            },
          },
          ctxA,
        );
        expect(urlRes.isError).toBeUndefined();

        // Paginated list
        const page1 = parseToolResult(
          yield* call(QOOQI_LIST_WAITS_TOOL_NAME, { status: "waiting", limit: 2, offset: 0 }, ctxA),
        );
        expect(page1.totalCount).toBe(5);
        expect(page1.waits).toHaveLength(2);
        expect(page1.truncated).toBe(true);
        expect(page1.nextOffset).toBe(2);

        // Cancel own wait
        const cancelled = parseToolResult(
          yield* call(
            QOOQI_CANCEL_WAIT_TOOL_NAME,
            { waitId: timerWait.id, reason: "No longer needed" },
            ctxA,
          ),
        );
        expect(cancelled.cancelled).toBe(true);
        expect((cancelled.wait as { status: string }).status).toBe("cancelled");

        // Waiting filter now excludes cancelled wait
        const remaining = parseToolResult(
          yield* call(QOOQI_LIST_WAITS_TOOL_NAME, { status: "waiting" }, ctxA),
        );
        expect(remaining.totalCount).toBe(4);
      }),
    );
  });

  it("hard-rejects shell/command/script fields and unsafe URL/gate probes with zero service calls", async () => {
    let serviceCalls = 0;
    const spyService = {
      enabled: true,
      rootDir: tempHome,
      createWait: () => {
        serviceCalls += 1;
        return Effect.die("must not create unsafe wait");
      },
      getWait: () => {
        serviceCalls += 1;
        return Effect.die("must not run");
      },
      listWaits: () => {
        serviceCalls += 1;
        return Effect.die("must not run");
      },
      cancelWait: () => {
        serviceCalls += 1;
        return Effect.die("must not run");
      },
    } as unknown as AutomationDagServiceShape;

    const threads = new Map([["thread-a", makeThreadShell("thread-a", "project-1")]]);
    const tools = makeAgentGatewayWaitsTools({
      automationDag: spyService,
      snapshotQuery: {
        getThreadShellById: (id) => Effect.succeed(Option.fromNullishOr(threads.get(id))),
      },
      requireThreadShell: (id) =>
        threads.has(id) ? Effect.succeed(threads.get(id)!) : Effect.fail(new Error("missing")),
    });
    const awaitTool = tools.find((tool) => tool.definition.name === QOOQI_AWAIT_EVENT_TOOL_NAME)!;
    const ctx = makeContext("thread-a");

    const unsafePayloads: ReadonlyArray<Record<string, unknown>> = [
      { condition: { type: "shell", command: "curl https://evil.example" } },
      { condition: { type: "command", cmd: "echo pwned" } },
      { condition: { type: "script", script: "exit 0" } },
      { condition: { type: "exec", binary: "/bin/sh" } },
      { condition: { type: "timer", wakeAt: FUTURE_WAKE_ISO }, command: "rm -rf /" },
      { condition: { type: "timer", wakeAt: FUTURE_WAKE_ISO, shell: "bash -c id" } },
      {
        condition: {
          type: "thread-settled",
          threadId: "thread-a",
          checkScript: "node -e 1",
        },
      },
      {
        condition: {
          type: "watch-gate",
          gate: { type: "shell", command: "git status" },
        },
      },
      {
        condition: {
          type: "watch-gate",
          gate: { type: "url", url: "https://example.com/ok", shellCommand: "whoami" },
        },
      },
      {
        condition: {
          type: "watch-gate",
          gate: { type: "url", url: "http://example.com/insecure" },
        },
      },
      {
        condition: {
          type: "watch-gate",
          gate: { type: "url", url: "file:///etc/passwd" },
        },
      },
      {
        condition: {
          type: "watch-gate",
          gate: { type: "url", url: "https://user:pass@example.com/secret" },
        },
      },
    ];

    for (const payload of unsafePayloads) {
      const result = await Effect.runPromise(awaitTool.handler(payload, ctx));
      expect(result.isError).toBe(true);
      expect((parseToolResult(result).error as { code: string }).code).toBe("UNSAFE_CONDITION");
    }

    expect(serviceCalls).toBe(0);
  });

  it("enforces strict caller session ownership across projects and threads on create, list, and cancel", async () => {
    const ctxA = makeContext("thread-a");
    const ctxB = makeContext("thread-b");
    const ctxOtherProject = makeContext("thread-other-project");

    await withLiveTools(({ service, call }) =>
      Effect.gen(function* () {
        // Seed a wait owned by thread-a (project-1) and one automation-only wait (ownerThreadId=null).
        const createdA = parseToolResult(
          yield* call(
            QOOQI_AWAIT_EVENT_TOOL_NAME,
            { label: "Project 1 wait", condition: { type: "timer", wakeAt: FUTURE_WAKE_ISO } },
            ctxA,
          ),
        );
        const waitAId = (createdA.wait as { id: string }).id;

        const autoOnly = yield* service.createWait({
          ownerAutomationId: AutomationId.makeUnsafe("auto-bg"),
          condition: { type: "timer", wakeAt: FUTURE_WAKE_ISO },
        });

        // Spoofing ownerThreadId / projectId is rejected.
        for (const [toolName, args] of [
          [
            QOOQI_AWAIT_EVENT_TOOL_NAME,
            {
              ownerThreadId: "thread-b",
              condition: { type: "timer", wakeAt: FUTURE_WAKE_ISO },
            },
          ],
          [QOOQI_LIST_WAITS_TOOL_NAME, { ownerThreadId: "thread-a" }],
          [QOOQI_LIST_WAITS_TOOL_NAME, { projectId: "project-1" }],
          [QOOQI_CANCEL_WAIT_TOOL_NAME, { waitId: waitAId, ownerThreadId: "thread-a" }],
        ] as const) {
          const spoof = yield* call(toolName, args, ctxOtherProject);
          expect(spoof.isError).toBe(true);
          expect((parseToolResult(spoof).error as { code: string }).code).toBe("INVALID_INPUT");
        }

        // Cross-project thread-settled and watch-gate projectId spoofing are denied.
        const crossThreadWait = yield* call(
          QOOQI_AWAIT_EVENT_TOOL_NAME,
          { condition: { type: "thread-settled", threadId: "thread-other-project" } },
          ctxA,
        );
        expect(crossThreadWait.isError).toBe(true);
        expect((parseToolResult(crossThreadWait).error as { code: string }).code).toBe(
          "PERMISSION_DENIED",
        );

        const crossWatchGate = yield* call(
          QOOQI_AWAIT_EVENT_TOOL_NAME,
          {
            condition: {
              type: "watch-gate",
              projectId: "project-2",
              gate: { type: "branch-head", branch: "main" },
            },
          },
          ctxA,
        );
        expect(crossWatchGate.isError).toBe(true);
        expect((parseToolResult(crossWatchGate).error as { code: string }).code).toBe(
          "PERMISSION_DENIED",
        );

        // Project 2 caller sees 0 waits in both thread and project scopes.
        const otherThreadList = parseToolResult(
          yield* call(QOOQI_LIST_WAITS_TOOL_NAME, {}, ctxOtherProject),
        );
        expect(otherThreadList.waits).toEqual([]);
        const otherProjectList = parseToolResult(
          yield* call(QOOQI_LIST_WAITS_TOOL_NAME, { scope: "project" }, ctxOtherProject),
        );
        expect(otherProjectList.waits).toEqual([]);

        // Same-project peer thread B sees 0 waits in thread scope, sees thread-a's wait in project scope,
        // and never sees automation-only waits without a thread owner.
        const peerThreadList = parseToolResult(yield* call(QOOQI_LIST_WAITS_TOOL_NAME, {}, ctxB));
        expect(peerThreadList.waits).toEqual([]);
        const peerProjectList = parseToolResult(
          yield* call(QOOQI_LIST_WAITS_TOOL_NAME, { scope: "project" }, ctxB),
        );
        expect((peerProjectList.waits as Array<{ id: string }>).map((w) => w.id)).toEqual([
          waitAId,
        ]);

        // Cross-project AND cross-thread cancellation MUST be denied, leaving waitA untouched.
        const crossProjectCancel = yield* call(
          QOOQI_CANCEL_WAIT_TOOL_NAME,
          { waitId: waitAId },
          ctxOtherProject,
        );
        expect(crossProjectCancel.isError).toBe(true);
        expect((parseToolResult(crossProjectCancel).error as { code: string }).code).toBe(
          "PERMISSION_DENIED",
        );

        const peerCancel = yield* call(QOOQI_CANCEL_WAIT_TOOL_NAME, { waitId: waitAId }, ctxB);
        expect(peerCancel.isError).toBe(true);
        expect((parseToolResult(peerCancel).error as { code: string }).code).toBe(
          "PERMISSION_DENIED",
        );

        const autoOnlyCancel = yield* call(
          QOOQI_CANCEL_WAIT_TOOL_NAME,
          { waitId: autoOnly.wait.id },
          ctxA,
        );
        expect(autoOnlyCancel.isError).toBe(true);
        expect((parseToolResult(autoOnlyCancel).error as { code: string }).code).toBe(
          "PERMISSION_DENIED",
        );

        // Verify waitA is still active!
        const stillActive = parseToolResult(
          yield* call(QOOQI_LIST_WAITS_TOOL_NAME, { status: "waiting" }, ctxA),
        );
        expect((stillActive.waits as Array<{ id: string }>).map((w) => w.id)).toEqual([waitAId]);
      }),
    );
  });

  it("redacts registered runtime and static secrets from wait labels and reasons", async () => {
    const runtimeSecret = "qooqi_wait_runtime_secret_1234567890";
    registerSecretValue(runtimeSecret);
    const ctx = makeContext("thread-a");

    await withLiveTools(({ call }) =>
      Effect.gen(function* () {
        const res = parseToolResult(
          yield* call(
            QOOQI_AWAIT_EVENT_TOOL_NAME,
            {
              label: `Wait with ${runtimeSecret}`,
              reason: "token=sk-proj-ABCDEFGHIJKLMN1234567890",
              condition: { type: "timer", wakeAt: FUTURE_WAKE_ISO },
            },
            ctx,
          ),
        );
        const serialized = JSON.stringify(res);
        expect(serialized).not.toContain(runtimeSecret);
        expect(serialized).not.toContain("sk-proj-ABCDEFGHIJKLMN1234567890");
        expect(serialized).toContain("[redacted]");
      }),
    );
  });

  it("hides and refuses all wait tools on Stable (production) via BETA_ONLY_FEATURES with zero disk/timer I/O", async () => {
    let serviceCalls = 0;
    let threadLookups = 0;
    const spyService = {
      enabled: true,
      rootDir: tempHome,
      createWait: () => {
        serviceCalls += 1;
        return Effect.die("must not run on Stable");
      },
      getWait: () => {
        serviceCalls += 1;
        return Effect.die("must not run on Stable");
      },
      listWaits: () => {
        serviceCalls += 1;
        return Effect.die("must not run on Stable");
      },
      cancelWait: () => {
        serviceCalls += 1;
        return Effect.die("must not run on Stable");
      },
    } as unknown as AutomationDagServiceShape;

    const tools = makeAgentGatewayWaitsTools({
      automationDag: spyService,
      snapshotQuery: {
        getThreadShellById: () => {
          threadLookups += 1;
          return Effect.succeed(Option.none());
        },
      },
      requireThreadShell: () => {
        threadLookups += 1;
        return Effect.succeed(makeThreadShell("thread-a", "project-1"));
      },
    });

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

    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_PRODUCTION_BUNDLE_ID);
    const ctx = makeContext("thread-a");
    for (const tool of tools) {
      const unavail = tool.unavailable?.();
      expect(unavail).not.toBeNull();
      expect(unavail?.code).toBe("FEATURE_DISABLED");

      const direct = await Effect.runPromise(
        tool.handler(
          { condition: { type: "timer", wakeAt: FUTURE_WAKE_ISO }, waitId: "wait-1" },
          ctx,
        ),
      );
      expect(direct.isError).toBe(true);
      expect((parseToolResult(direct).error as { code: string }).code).toBe("FEATURE_DISABLED");
    }

    expect(serviceCalls).toBe(0);
    expect(threadLookups).toBe(0);
  });
});
