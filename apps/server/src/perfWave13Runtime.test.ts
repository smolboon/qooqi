import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import {
  AuthSessionId,
  AutomationId,
  AutomationLinkEdgeId,
  ProjectId,
  ThreadId,
  type AutomationLinkEdge,
  type OrchestrationThreadShell,
} from "@qooqi/contracts";
import { Deferred, Effect, Fiber, Option } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";

import {
  isThreadWithinCallerReadScope,
  makeThreadReadAuthorizer,
} from "./agentGateway/threadReadScope.ts";
import { pruneOutstandingWebSocketTickets } from "./auth/Layers/SessionCredentialService.ts";
import { verifyDagAcyclic } from "./automationDag/automationLinksDag.ts";
import {
  tryWithGitCommandAdmission,
  withGitCommandAdmission,
} from "./git/Layers/GitCommandAdmission.ts";
import { startServerMemoryDiagnostics } from "./memoryDiagnostics.ts";
import { extractSqliteErrorInfo } from "./persistence/SqliteTransientRetry.ts";
import { makeBoundedCallbackIngress } from "./provider/boundedCallbackIngress.ts";
import { forwardBoundedRelayResponses } from "./relaySocket.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Wave 13 runtime queue, auth, and DAG parity", () => {
  it("boundedCallbackIngress drains >512 items in FIFO order and evicts normal items behind terminals", async () => {
    const processed: number[] = [];
    let releaseFirst!: () => void;
    let markFirstStarted!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const ingress = yield* makeBoundedCallbackIngress<
            { readonly id: number; readonly terminal: boolean },
            never,
            never
          >(
            (item) =>
              Effect.promise(async () => {
                if (item.id === 0) {
                  markFirstStarted();
                  await firstGate;
                }
                processed.push(item.id);
              }),
            {
              capacity: 600,
              maxBufferedBytes: 600 * 16,
              terminalReserve: 4,
              isTerminal: (item) => item.terminal,
              sizeOf: () => 16,
            },
          );

          // Item 0 blocks the consumer while 520 normal items fill the head-indexed queue.
          expect(ingress.offer({ id: 0, terminal: false })).toBe("accepted");
          yield* Effect.promise(() => firstStarted);
          for (let i = 1; i <= 520; i += 1) {
            expect(ingress.offer({ id: i, terminal: false })).toBe("accepted");
          }
          expect(ingress.status().queued).toBe(520);

          releaseFirst();
          yield* ingress.stop;
          expect(ingress.status().queued).toBe(0);
          expect(ingress.status().queuedBytes).toBe(0);
        }),
      ),
    );

    expect(processed).toEqual(Array.from({ length: 521 }, (_, idx) => idx));

    // Verify middle eviction (terminal item ahead of normal items in queue).
    const evictedProcessed: string[] = [];
    let releaseSecond!: () => void;
    let markSecondStarted!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const secondStarted = new Promise<void>((resolve) => {
      markSecondStarted = resolve;
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const ingress = yield* makeBoundedCallbackIngress<
            { readonly label: string; readonly terminal: boolean },
            never,
            never
          >(
            (item) =>
              Effect.promise(async () => {
                if (item.label === "blocker") {
                  markSecondStarted();
                  await secondGate;
                }
                evictedProcessed.push(item.label);
              }),
            {
              capacity: 3,
              maxBufferedBytes: 30,
              terminalReserve: 2,
              isTerminal: (item) => item.terminal,
              sizeOf: () => 10,
            },
          );

          expect(ingress.offer({ label: "blocker", terminal: false })).toBe("accepted");
          yield* Effect.promise(() => secondStarted);
          expect(ingress.offer({ label: "norm-1", terminal: false })).toBe("accepted");
          expect(ingress.offer({ label: "term-1", terminal: true })).toBe("accepted");
          // Now queued = [norm-1, term-1], capacity=3, normalCapacity=1.
          // Fill slot 3 with term-2, then term-3 must evict norm-1 (at front) and keep term-1, term-2, term-3.
          expect(ingress.offer({ label: "term-2", terminal: true })).toBe("accepted");
          expect(ingress.offer({ label: "term-3", terminal: true })).toBe("evicted-for-terminal");
          expect(ingress.offer({ label: "term-overflow", terminal: true })).toBe(
            "terminal-overflow",
          );

          releaseSecond();
          yield* ingress.stop;
        }),
      ),
    );
    expect(evictedProcessed).toEqual(["blocker", "term-1", "term-2", "term-3"]);
  });

  it("pruneOutstandingWebSocketTickets returns the original Map without cloning when nothing expired", () => {
    const sessionA = AuthSessionId.makeUnsafe("session-alpha");
    const sessionB = AuthSessionId.makeUnsafe("session-beta");
    const initial = new Map([
      ["ticket-1", { sessionId: sessionA, expiresAtMillis: 5_000 }],
      ["ticket-2", { sessionId: sessionB, expiresAtMillis: 10_000 }],
    ]);

    const untouched = pruneOutstandingWebSocketTickets(initial, 4_999);
    expect(untouched).toBe(initial);
    expect(untouched.size).toBe(2);

    const pruned = pruneOutstandingWebSocketTickets(initial, 5_000);
    expect(pruned).not.toBe(initial);
    expect(Array.from(pruned.keys())).toEqual(["ticket-2"]);
    // Original map must stay immutable.
    expect(initial.size).toBe(2);
  });

  it("GitCommandAdmission preserves FIFO across compaction and handles mid-queue cancellation without leaking permits", async () => {
    const order: number[] = [];
    const baseInput = {
      operation: "CheckpointStore.wave13Test",
      cwd: "/tmp",
      args: ["status"],
    } as const;

    await Effect.runPromise(
      Effect.gen(function* () {
        const blockerGate = yield* Deferred.make<void>();
        const startedCount = { value: 0 };
        const bothStarted = yield* Deferred.make<void>();

        const startBlocker = () =>
          Effect.forkChild(
            withGitCommandAdmission(
              baseInput,
              Effect.gen(function* () {
                startedCount.value += 1;
                if (startedCount.value === 2) {
                  yield* Deferred.succeed(bothStarted, undefined);
                }
                yield* Deferred.await(blockerGate);
              }),
            ),
          );

        const b1 = yield* startBlocker();
        const b2 = yield* startBlocker();
        yield* Deferred.await(bothStarted);

        // Opportunistic caller sees busy while checkpoint permits (2) are occupied.
        const busyResult = yield* tryWithGitCommandAdmission(baseInput, Effect.succeed("ok"));
        expect(Option.isNone(busyResult)).toBe(true);

        // Enqueue 80 waiters (exceeds compaction threshold 64), cancel every 4th waiter mid-queue.
        const fibers: Array<Fiber.Fiber<void, unknown>> = [];
        const expected: number[] = [];
        for (let i = 0; i < 80; i += 1) {
          const fiber = yield* Effect.forkChild(
            withGitCommandAdmission(
              baseInput,
              Effect.sync(() => {
                order.push(i);
              }),
            ),
          );
          fibers.push(fiber);
          if (i % 4 !== 0) {
            expected.push(i);
          }
        }
        // Let forked fibers enter the admission queue.
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        for (let i = 0; i < 80; i += 4) {
          yield* Fiber.interrupt(fibers[i]!);
        }

        yield* Deferred.succeed(blockerGate, undefined);
        yield* Fiber.join(b1);
        yield* Fiber.join(b2);
        for (let i = 0; i < 80; i += 1) {
          if (i % 4 !== 0) {
            yield* Fiber.join(fibers[i]!);
          }
        }

        expect(order).toEqual(expected);

        // Permits must be fully released afterwards.
        const afterIdle = yield* tryWithGitCommandAdmission(baseInput, Effect.succeed("ready"));
        expect(Option.getOrUndefined(afterIdle)).toBe("ready");
      }),
    );
  });

  it("verifyDagAcyclic min-heap matches deterministic lexicographic topological order and detects cycles", () => {
    const mkEdge = (id: string, source: string, target: string): AutomationLinkEdge => ({
      id: AutomationLinkEdgeId.makeUnsafe(id),
      sourceAutomationId: AutomationId.makeUnsafe(source),
      targetAutomationId: AutomationId.makeUnsafe(target),
      triggerOn: "notify-only",
      enabled: true,
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
    });

    // Build a 120-node layered diamond DAG with intentionally reversed edge insertion order.
    const edges: AutomationLinkEdge[] = [];
    for (let layer = 5; layer >= 0; layer -= 1) {
      for (let i = 19; i >= 0; i -= 1) {
        const src = `auto-L${layer}-N${String(i).padStart(2, "0")}`;
        const dst1 = `auto-L${layer + 1}-N${String(i).padStart(2, "0")}`;
        const dst2 = `auto-L${layer + 1}-N${String((i + 1) % 20).padStart(2, "0")}`;
        edges.push(mkEdge(`e-${layer}-${i}-a`, src, dst1));
        edges.push(mkEdge(`e-${layer}-${i}-b`, src, dst2));
      }
    }

    const result = verifyDagAcyclic(edges);
    expect(result.acyclic).toBe(true);
    expect(result.cycleNodes).toEqual([]);
    expect(result.topologicalOrder).toHaveLength(140);
    // Layer 0 nodes must emerge in exact code-unit ascending order first.
    expect(result.topologicalOrder.slice(0, 20)).toEqual(
      Array.from({ length: 20 }, (_, i) => `auto-L0-N${String(i).padStart(2, "0")}`),
    );

    // Adding a back-edge must report acyclic: false and identify cycle participants.
    const withCycle = verifyDagAcyclic([
      mkEdge("c-1", "auto-a", "auto-b"),
      mkEdge("c-2", "auto-b", "auto-c"),
      mkEdge("c-3", "auto-c", "auto-a"),
      mkEdge("c-4", "auto-root", "auto-a"),
    ]);
    expect(withCycle.acyclic).toBe(false);
    expect(withCycle.topologicalOrder).toEqual(["auto-root"]);
    expect(withCycle.cycleNodes).toEqual(["auto-a", "auto-b", "auto-c"]);
  });

  it("threadReadScope filterVisibleThreadsForCaller matches isThreadWithinCallerReadScope across deep chains", async () => {
    const mkShell = (
      id: string,
      projectId: string,
      parentThreadId: string | null = null,
    ): OrchestrationThreadShell =>
      ({
        id: ThreadId.makeUnsafe(id),
        projectId: ProjectId.makeUnsafe(projectId),
        parentThreadId: parentThreadId ? ThreadId.makeUnsafe(parentThreadId) : null,
      }) as unknown as OrchestrationThreadShell;

    const shells: OrchestrationThreadShell[] = [
      mkShell("root-node", "proj-0", null),
      mkShell("mid-1", "proj-1", "root-node"),
      mkShell("mid-2", "proj-2", "mid-1"),
      mkShell("caller-leaf", "proj-3", "mid-2"),
      mkShell("sibling-leaf", "proj-4", "mid-2"),
      mkShell("child-of-caller", "proj-5", "caller-leaf"),
      mkShell("grandchild-of-caller", "proj-6", "child-of-caller"),
      mkShell("same-proj", "proj-3", null),
      mkShell("unrelated-a", "proj-9", null),
      mkShell("unrelated-b", "proj-10", "unrelated-a"),
    ];

    const byId = new Map(shells.map((s) => [s.id as string, s]));
    const caller = byId.get("caller-leaf")!;
    const authorizer = makeThreadReadAuthorizer({
      snapshotQuery: {
        getThreadShellById: (id) => Effect.succeed(Option.fromNullishOr(byId.get(id as string))),
      },
      projectAgentService: {
        resolvePrincipalForThread: (threadId) =>
          Effect.succeed({
            kind: "unmanaged" as const,
            threadId,
            projectId: caller.projectId,
          }),
      },
      requireThreadShell: (id) => Effect.succeed(byId.get(id)!),
    });

    const visible = await Effect.runPromise(
      authorizer.filterVisibleThreadsForCaller(
        { callerThreadId: caller.id, remoteCaller: false } as unknown as Parameters<
          typeof authorizer.filterVisibleThreadsForCaller
        >[0],
        shells,
      ),
    );
    const expected = shells.filter((shell) => isThreadWithinCallerReadScope(caller, shell, byId));
    expect(visible.map((s) => s.id)).toEqual(expected.map((s) => s.id));
    expect(visible.map((s) => s.id)).not.toContain("unrelated-a");
    expect(visible.map((s) => s.id)).not.toContain("unrelated-b");
  });

  it("extractSqliteErrorInfo traverses deep cause chains with an index cursor", () => {
    let nested: Record<string, unknown> = {
      errcode: 517,
      code: "SQLITE_BUSY_SNAPSHOT",
    };
    for (let i = 0; i < 40; i += 1) {
      nested = { message: `wrapper-${i}`, cause: nested };
    }
    expect(extractSqliteErrorInfo(nested)).toEqual({
      primaryCode: 5,
      extendedCode: 517,
      codeName: "SQLITE_BUSY_SNAPSHOT",
    });
  });

  it("memoryDiagnostics respects QOOQI_SERVER_MEMORY_DIAGNOSTICS disable values cleanly", () => {
    vi.stubEnv("QOOQI_SERVER_MEMORY_DIAGNOSTICS", "false");
    expect(startServerMemoryDiagnostics({ mode: "desktop" })).toBeNull();

    vi.stubEnv("QOOQI_SERVER_MEMORY_DIAGNOSTICS", "1");
    const info = vi.fn();
    const warn = vi.fn();
    const stop = startServerMemoryDiagnostics({
      mode: "desktop",
      intervalMs: 60_000,
      logger: { info, warn },
    });
    expect(stop).not.toBeNull();
    expect(info.mock.calls.length + warn.mock.calls.length).toBe(1);
    stop?.();
  });

  it("forwardBoundedRelayResponses delivers 90 burst frames in FIFO order across head compaction", async () => {
    const httpServer = createServer();
    const wss = new WebSocketServer({ server: httpServer });
    const sockets: WebSocket[] = [];
    let stopRelay: (() => void) | undefined;

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    try {
      const port = (httpServer.address() as AddressInfo).port;
      const serverSockets: WebSocket[] = [];
      wss.on("connection", (ws) => {
        serverSockets.push(ws);
      });

      const openClient = () =>
        new Promise<WebSocket>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}`);
          sockets.push(ws);
          ws.once("open", () => resolve(ws));
          ws.once("error", reject);
        });

      const sourceClient = await openClient();
      const targetClient = await openClient();
      await new Promise((r) => setTimeout(r, 20));
      expect(serverSockets).toHaveLength(2);

      stopRelay = forwardBoundedRelayResponses(serverSockets[0]!, serverSockets[1]!);

      const received: string[] = [];
      const allReceived = new Promise<void>((resolve) => {
        targetClient.on("message", (data) => {
          received.push(data.toString("utf8"));
          if (received.length === 90) resolve();
        });
      });

      for (let i = 0; i < 90; i += 1) {
        sourceClient.send(`frame-${i}`);
      }
      await allReceived;
      expect(received).toEqual(Array.from({ length: 90 }, (_, i) => `frame-${i}`));
    } finally {
      stopRelay?.();
      for (const ws of sockets) ws.terminate();
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
