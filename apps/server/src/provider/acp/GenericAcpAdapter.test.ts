// FILE: GenericAcpAdapter.test.ts
// Purpose: Verifies GenericAcpAdapter session lifecycle, streaming, cancellation, confinement forwarding,
//          idle watchdog, real in-memory ACP stdio round-trip, and Stable beta-gate refusal.

import * as OfficialAcp from "@agentclientprotocol/sdk";
import { NodeServices } from "@effect/platform-node";
import {
  ApprovalRequestId,
  type ProviderKind,
  type ProviderRuntimeEvent,
  ThreadId,
  TurnId,
} from "@qooqi/contracts";
import { Deferred, Effect, Fiber, Layer, Queue, ServiceMap, Sink, Stream } from "effect";
import { ChildProcessSpawner } from "effect/unstable/process";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ServerConfig } from "../../config.ts";
import { SEATBELT_EXECUTABLE_PATH } from "../../platform/providerProcessConfinement.ts";
import { ProviderAdapterValidationError, type ProviderAdapterError } from "../Errors.ts";
import { providerAdapterConformanceIssues } from "../providerAdapterConformance.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import type { AcpParsedSessionEvent } from "./AcpRuntimeModel.ts";
import type { AcpSessionRuntimeShape } from "./AcpSessionRuntime.ts";
import {
  COPILOT_ACP_FLAVOR,
  HERMES_ACP_FLAVOR,
  KIMI_ACP_FLAVOR,
  MISTRAL_VIBE_ACP_FLAVOR,
} from "./builtinAcpFlavors.ts";
import {
  type GenericAcpAdapterDeps,
  type GenericAcpAdapterShape,
  type GenericAcpRuntimeFactoryInput,
  buildGenericAcpSpawnInput,
  makeGenericAcpAdapter,
  makeGenericAcpAdapterLayer,
  prepareGenericAcpConfinedSpawn,
  resolveGenericAcpAuthMethodId,
} from "./GenericAcpAdapter.ts";
import { makeFakeAcpSessionRuntime } from "./testing/fakeAcpSessionRuntime.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function makeTestEnvLayer(
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"] = ChildProcessSpawner.make(() =>
    Effect.die(new Error("Unexpected real ChildProcessSpawner.spawn call")),
  ),
) {
  const serverConfigLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "qooqi-generic-acp-test-",
  }).pipe(Layer.provide(NodeServices.layer));
  return Layer.mergeAll(
    NodeServices.layer,
    serverConfigLayer,
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );
}

function runWithAdapter<A, E>(
  flavor: Parameters<typeof makeGenericAcpAdapter>[0],
  deps: GenericAcpAdapterDeps,
  body: (adapter: GenericAcpAdapterShape) => Effect.Effect<A, E>,
  spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"],
): Promise<A> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const adapter = yield* makeGenericAcpAdapter(flavor, deps);
      return yield* body(adapter);
    }).pipe(Effect.scoped, Effect.provide(makeTestEnvLayer(spawner))),
  );
}

describe("GenericAcpAdapter beta gate & validation", () => {
  it("authoritatively rejects gated ACP flavors on Stable builds without spawning or retaining state", async () => {
    const createRuntime = vi.fn(() => Effect.succeed(makeFakeAcpSessionRuntime()));
    const threadId = ThreadId.makeUnsafe("thread-stable-refusal");

    for (const flavor of [
      COPILOT_ACP_FLAVOR,
      KIMI_ACP_FLAVOR,
      MISTRAL_VIBE_ACP_FLAVOR,
      HERMES_ACP_FLAVOR,
    ]) {
      await runWithAdapter(
        flavor,
        {
          desktopFlavor: "production",
          createRuntime,
        },
        (adapter) =>
          Effect.gen(function* () {
            const startExit = yield* adapter
              .startSession({
                threadId,
                provider: flavor.id,
                cwd: process.cwd(),
                runtimeMode: "full-access",
                // Persisted state from a pre-release build must remain inert on Stable.
                resumeCursor: { schemaVersion: 1, sessionId: "persisted-session-id" },
              })
              .pipe(Effect.exit);

            expect(startExit._tag).toBe("Failure");
            if (startExit._tag === "Failure") {
              const failure = startExit.cause.reasons[0];
              expect(failure?._tag).toBe("Fail");
              if (failure?._tag === "Fail") {
                expect(failure.error).toBeInstanceOf(ProviderAdapterValidationError);
                expect(failure.error.message).toContain("Stable");
                expect(failure.error.message).toContain("customAcpProviders");
              }
            }

            expect(yield* adapter.hasSession(threadId)).toBe(false);
            expect(yield* adapter.listSessions()).toEqual([]);
            yield* adapter.stopSession(threadId);

            if (adapter.listModels) {
              const modelsExit = yield* adapter
                .listModels({ provider: flavor.id as ProviderKind, cwd: process.cwd() })
                .pipe(Effect.exit);
              expect(modelsExit._tag).toBe("Failure");
            }
            if (adapter.listCommands) {
              const commandsExit = yield* adapter
                .listCommands({ provider: flavor.id as ProviderKind, cwd: process.cwd() })
                .pipe(Effect.exit);
              expect(commandsExit._tag).toBe("Failure");
            }
          }),
      );
    }

    expect(createRuntime).not.toHaveBeenCalled();
  });

  it("allows gated ACP flavors on remote, canary, cua, development, and unknown desktop flavors", async () => {
    for (const desktopFlavor of ["remote", "canary", "cua", "development", "unknown"] as const) {
      const threadId = ThreadId.makeUnsafe(`thread-${desktopFlavor}`);
      await runWithAdapter(
        COPILOT_ACP_FLAVOR,
        {
          desktopFlavor,
          createRuntime: () =>
            Effect.succeed(makeFakeAcpSessionRuntime({ sessionId: `sess-${desktopFlavor}` })),
        },
        (adapter) =>
          Effect.gen(function* () {
            const session = yield* adapter.startSession({
              threadId,
              provider: "copilot",
              cwd: process.cwd(),
              runtimeMode: "full-access",
            });
            expect(session.provider).toBe("copilot");
            expect(session.status).toBe("ready");
            expect(yield* adapter.hasSession(threadId)).toBe(true);
            yield* adapter.stopSession(threadId);
            expect(yield* adapter.hasSession(threadId)).toBe(false);
          }),
      );
    }
  });

  it("satisfies ProviderAdapter conformance checks and binds via makeGenericAcpAdapterLayer", async () => {
    class CopilotGenericAdapter extends ServiceMap.Service<
      CopilotGenericAdapter,
      GenericAcpAdapterShape
    >()("qooqi/test/CopilotGenericAdapter") {}

    const layer = makeGenericAcpAdapterLayer(CopilotGenericAdapter, COPILOT_ACP_FLAVOR, {
      desktopFlavor: "remote",
      createRuntime: () => Effect.succeed(makeFakeAcpSessionRuntime()),
    }).pipe(Layer.provide(makeTestEnvLayer()));

    await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* CopilotGenericAdapter;
        expect(adapter.provider).toBe("copilot");
        expect(adapter.flavor.id).toBe("copilot");
        expect(
          providerAdapterConformanceIssues(
            adapter as unknown as ProviderAdapterShape<ProviderAdapterError>,
          ),
        ).toEqual([]);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("rejects unsafe custom ACP flavor specs when constructing an adapter", async () => {
    const exit = await Effect.runPromiseExit(
      makeGenericAcpAdapter(
        {
          id: "unsafeCustom",
          displayName: "Unsafe",
          command: "agent; rm -rf /",
        },
        { desktopFlavor: "remote" },
      ).pipe(Effect.scoped, Effect.provide(makeTestEnvLayer())),
    );
    expect(exit._tag).toBe("Failure");
  });
});

describe("GenericAcpAdapter workspace confinement & auth strategy", () => {
  it("forwards workspaceConfined: true by default and strips QOOQI_* control-plane env vars", async () => {
    const capturedInputs: GenericAcpRuntimeFactoryInput[] = [];
    const threadId = ThreadId.makeUnsafe("thread-confinement");

    await runWithAdapter(
      COPILOT_ACP_FLAVOR,
      {
        desktopFlavor: "remote",
        baseEnv: {
          PATH: "/usr/bin:/bin",
          QOOQI_AUTH_TOKEN: "secret-control-plane-token",
          NODE_OPTIONS: "--require=/evil.js",
          GITHUB_TOKEN: "ghp_test_token",
        },
        resolveCommand: (command) => `/usr/local/bin/${command}`,
        createRuntime: (input) => {
          capturedInputs.push(input);
          return Effect.succeed(makeFakeAcpSessionRuntime());
        },
      },
      (adapter) =>
        Effect.gen(function* () {
          yield* adapter.startSession({
            threadId,
            cwd: process.cwd(),
            runtimeMode: "full-access",
          });
          yield* adapter.stopSession(threadId);
        }),
    );

    expect(capturedInputs).toHaveLength(1);
    const spawn = capturedInputs[0]!.spawn;
    expect(spawn.command).toBe("/usr/local/bin/copilot");
    expect(spawn.args).toEqual(["--acp"]);
    expect(spawn.workspaceConfined).toBe(true);
    expect(spawn.env?.QOOQI_AUTH_TOKEN).toBeUndefined();
    expect(spawn.env?.NODE_OPTIONS).toBeUndefined();
    expect(spawn.env?.GITHUB_TOKEN).toBe("ghp_test_token");
  });

  it("prepares OS-confined spawn through AcpProcessConfinement when workspaceConfined is true", async () => {
    const prepared = await prepareGenericAcpConfinedSpawn(KIMI_ACP_FLAVOR, {
      cwd: "/Users/dev/project",
      homeDir: "/Users/dev",
      baseEnv: { PATH: "/usr/bin" },
      resolveCommand: () => "/usr/local/bin/kimi",
      platform: "darwin",
      supportOverride: {
        supported: true,
        backend: "seatbelt",
        executablePath: SEATBELT_EXECUTABLE_PATH,
      },
      resolvePath: async (target) => target,
    });

    try {
      expect(prepared.confined).toBe(true);
      expect(prepared.backend).toBe("seatbelt");
      expect(prepared.command).toBe(SEATBELT_EXECUTABLE_PATH);
      expect(prepared.args).toContain("/usr/local/bin/kimi");
      expect(prepared.args).toContain("acp");
    } finally {
      await prepared.cleanup();
    }
  });

  it("rejects unsafe binaryPath override in buildGenericAcpSpawnInput", () => {
    expect(() =>
      buildGenericAcpSpawnInput(COPILOT_ACP_FLAVOR, {
        cwd: "/tmp/workspace",
        binaryPath: "copilot; rm -rf /",
      }),
    ).toThrow(ProviderAdapterValidationError);
  });

  it("resolves preferred, advertised, and none auth strategies cleanly", async () => {
    const preferredFlavor = {
      ...COPILOT_ACP_FLAVOR,
      authStrategy: "always" as const,
      preferredAuthMethodIds: ["oauth_token", "api_key"],
    };
    const resolvedPreferred = await Effect.runPromise(
      resolveGenericAcpAuthMethodId(preferredFlavor)({
        protocolVersion: 1,
        authMethods: [
          { id: "api_key", name: "API Key" },
          { id: "oauth_token", name: "OAuth" },
        ],
      } as never),
    );
    expect(resolvedPreferred).toBe("oauth_token");

    const noneFlavor = { ...HERMES_ACP_FLAVOR, authStrategy: "none" as const };
    const noneExit = await Effect.runPromiseExit(
      resolveGenericAcpAuthMethodId(noneFlavor)({
        protocolVersion: 1,
        authMethods: [{ id: "api_key", name: "API Key" }],
      } as never),
    );
    expect(noneExit._tag).toBe("Failure");
  });
});

describe("GenericAcpAdapter turn streaming, approvals, cancellation, and watchdog", () => {
  it("streams content deltas, tool calls, usage, and settles turns cleanly before stopSession", async () => {
    const eventQueue = Effect.runSync(Queue.unbounded<AcpParsedSessionEvent>());
    let enqueuedCount = 0;
    const promptCompleted = Deferred.makeUnsafe<void>();

    const mockRuntime: AcpSessionRuntimeShape = {
      ...makeFakeAcpSessionRuntime({ sessionId: "sess-stream-1" }),
      getEvents: () => Stream.fromQueue(eventQueue),
      sessionUpdatesEnqueuedCount: Effect.sync(() => enqueuedCount),
      prompt: () =>
        Effect.gen(function* () {
          enqueuedCount += 3;
          yield* Queue.offer(eventQueue, {
            _tag: "ContentDelta",
            itemId: "msg-1",
            text: "Hello from Copilot ACP",
            rawPayload: { text: "Hello from Copilot ACP" },
          });
          yield* Queue.offer(eventQueue, {
            _tag: "ToolCallUpdated",
            toolCall: {
              toolCallId: "tc-1",
              kind: "execute",
              title: "Run tests",
              status: "completed",
              data: { command: "bun run test" },
            },
            rawPayload: { toolCallId: "tc-1" },
          });
          yield* Queue.offer(eventQueue, {
            _tag: "AssistantItemCompleted",
            itemId: "msg-1",
          });
          yield* Deferred.succeed(promptCompleted, undefined);
          return { stopReason: "end_turn" } as never;
        }),
    };

    const threadId = ThreadId.makeUnsafe("thread-stream-1");

    await runWithAdapter(
      COPILOT_ACP_FLAVOR,
      {
        desktopFlavor: "remote",
        createRuntime: () => Effect.succeed(mockRuntime),
      },
      (adapter) =>
        Effect.gen(function* () {
          const collected: ProviderRuntimeEvent[] = [];
          const turnDone = yield* Deferred.make<ProviderRuntimeEvent>();
          const exited = yield* Deferred.make<ProviderRuntimeEvent>();

          const collector = yield* Stream.runForEach(adapter.streamEvents, (event) =>
            Effect.gen(function* () {
              collected.push(event);
              if (event.type === "turn.completed") {
                yield* Deferred.succeed(turnDone, event);
              }
              if (event.type === "session.exited") {
                yield* Deferred.succeed(exited, event);
              }
            }),
          ).pipe(Effect.forkChild);

          const session = yield* adapter.startSession({
            threadId,
            cwd: process.cwd(),
            runtimeMode: "full-access",
          });
          expect(session.resumeCursor).toEqual({ schemaVersion: 1, sessionId: "sess-stream-1" });

          const turnResult = yield* adapter.sendTurn({
            threadId,
            input: "Say hello",
          });
          yield* Deferred.await(promptCompleted);
          const completedEvent = yield* Deferred.await(turnDone);

          expect(completedEvent.type).toBe("turn.completed");
          if (completedEvent.type === "turn.completed") {
            expect(completedEvent.payload.state).toBe("completed");
          }

          const types = collected.map((event) => event.type);
          expect(types).toContain("session.started");
          expect(types).toContain("thread.started");
          expect(types).toContain("turn.started");
          expect(types).toContain("content.delta");
          expect(types).toContain("item.completed");
          expect(types).toContain("turn.completed");

          const deltaEvent = collected.find((event) => event.type === "content.delta");
          expect(deltaEvent?.turnId).toBe(turnResult.turnId);
          expect(deltaEvent?.provider).toBe("copilot");

          const snapshot = yield* adapter.readThread(threadId);
          expect(snapshot.turns).toHaveLength(1);
          expect(snapshot.turns[0]?.id).toBe(turnResult.turnId);

          yield* adapter.stopSession(threadId);
          // Second stopSession is an idempotent no-op.
          yield* adapter.stopSession(threadId);
          const exitEvent = yield* Deferred.await(exited);
          expect(exitEvent.type).toBe("session.exited");
          expect(yield* adapter.hasSession(threadId)).toBe(false);

          yield* Fiber.interrupt(collector);
        }),
    );
  });

  it("handles permission requests in approval-required mode and resolves them via respondToRequest", async () => {
    let permissionHandler:
      | ((
          params: Parameters<Parameters<AcpSessionRuntimeShape["handleRequestPermission"]>[0]>[0],
        ) => Effect.Effect<
          Awaited<
            Effect.Success<
              ReturnType<Parameters<AcpSessionRuntimeShape["handleRequestPermission"]>[0]>
            >
          >,
          never
        >)
      | undefined;

    const mockRuntime: AcpSessionRuntimeShape = {
      ...makeFakeAcpSessionRuntime({ sessionId: "sess-approval-1" }),
      handleRequestPermission: (handler) =>
        Effect.sync(() => {
          permissionHandler = handler as typeof permissionHandler;
        }),
      prompt: () =>
        Effect.gen(function* () {
          const outcome = yield* permissionHandler!({
            sessionId: "sess-approval-1",
            toolCall: { toolCallId: "tc-perm", kind: "execute", title: "git status" },
            options: [
              { kind: "allow_once", name: "Allow", optionId: "allow-1" },
              { kind: "reject_once", name: "Deny", optionId: "deny-1" },
            ],
          } as never);
          expect(outcome).toEqual({ outcome: { outcome: "selected", optionId: "allow-1" } });
          return { stopReason: "end_turn" } as never;
        }),
    };

    const threadId = ThreadId.makeUnsafe("thread-approval-1");

    await runWithAdapter(
      KIMI_ACP_FLAVOR,
      {
        desktopFlavor: "canary",
        createRuntime: () => Effect.succeed(mockRuntime),
      },
      (adapter) =>
        Effect.gen(function* () {
          const requestOpened = yield* Deferred.make<ApprovalRequestId>();
          const turnDone = yield* Deferred.make<ProviderRuntimeEvent>();

          const collector = yield* Stream.runForEach(adapter.streamEvents, (event) =>
            Effect.gen(function* () {
              if (event.type === "request.opened" && event.requestId) {
                yield* Deferred.succeed(
                  requestOpened,
                  ApprovalRequestId.makeUnsafe(event.requestId),
                );
              }
              if (event.type === "turn.completed") {
                yield* Deferred.succeed(turnDone, event);
              }
            }),
          ).pipe(Effect.forkChild);

          yield* adapter.startSession({
            threadId,
            cwd: process.cwd(),
            runtimeMode: "approval-required",
          });
          yield* adapter.sendTurn({ threadId, input: "Check git status" });

          const requestId = yield* Deferred.await(requestOpened);
          yield* adapter.respondToRequest(threadId, requestId, "accept");

          const completed = yield* Deferred.await(turnDone);
          expect(completed.type).toBe("turn.completed");
          if (completed.type === "turn.completed") {
            expect(completed.payload.state).toBe("completed");
          }

          yield* adapter.stopSession(threadId);
          yield* Fiber.interrupt(collector);
        }),
    );
  });

  it("cancels an active turn via interruptTurn and ignores stale turn ids", async () => {
    const promptEntered = Deferred.makeUnsafe<void>();
    const cancelDeferred = Deferred.makeUnsafe<void>();
    let cancelCalls = 0;

    const mockRuntime: AcpSessionRuntimeShape = {
      ...makeFakeAcpSessionRuntime({ sessionId: "sess-cancel-1" }),
      cancel: Effect.sync(() => {
        cancelCalls += 1;
        Deferred.doneUnsafe(cancelDeferred, Effect.void);
      }),
      prompt: () =>
        Effect.gen(function* () {
          yield* Deferred.succeed(promptEntered, undefined);
          yield* Deferred.await(cancelDeferred);
          return { stopReason: "cancelled" } as never;
        }),
    };

    const threadId = ThreadId.makeUnsafe("thread-cancel-1");

    await runWithAdapter(
      HERMES_ACP_FLAVOR,
      {
        desktopFlavor: "remote",
        createRuntime: () => Effect.succeed(mockRuntime),
      },
      (adapter) =>
        Effect.gen(function* () {
          const turnDone = yield* Deferred.make<ProviderRuntimeEvent>();
          const collector = yield* Stream.runForEach(adapter.streamEvents, (event) =>
            event.type === "turn.completed" ? Deferred.succeed(turnDone, event) : Effect.void,
          ).pipe(Effect.forkChild);

          yield* adapter.startSession({
            threadId,
            cwd: process.cwd(),
            runtimeMode: "full-access",
          });

          const startedTurn = yield* adapter.sendTurn({ threadId, input: "Long task" });
          yield* Deferred.await(promptEntered);

          // Stale turn id must be ignored.
          yield* adapter.interruptTurn(threadId, TurnId.makeUnsafe("turn-wrong-id"));
          expect(cancelCalls).toBe(0);

          // Matching turn id cancels the active turn.
          yield* adapter.interruptTurn(threadId, startedTurn.turnId);
          expect(cancelCalls).toBe(1);

          const completed = yield* Deferred.await(turnDone);
          expect(completed.type).toBe("turn.completed");
          if (completed.type === "turn.completed") {
            expect(completed.payload.state).toBe("cancelled");
            expect(completed.payload.stopReason).toBe("cancelled");
          }

          yield* adapter.stopSession(threadId);
          yield* Fiber.interrupt(collector);
        }),
    );
  });

  it("escalates to session teardown when a cancelled prompt refuses to settle", async () => {
    const promptEntered = Deferred.makeUnsafe<void>();
    const mockRuntime: AcpSessionRuntimeShape = {
      ...makeFakeAcpSessionRuntime({ sessionId: "sess-cancel-escalate" }),
      cancel: Effect.void,
      prompt: () =>
        Effect.gen(function* () {
          yield* Deferred.succeed(promptEntered, undefined);
          return yield* Effect.never;
        }),
    };

    const threadId = ThreadId.makeUnsafe("thread-cancel-escalate");

    await runWithAdapter(
      COPILOT_ACP_FLAVOR,
      {
        desktopFlavor: "remote",
        cancelGraceMs: 40,
        createRuntime: () => Effect.succeed(mockRuntime),
      },
      (adapter) =>
        Effect.gen(function* () {
          yield* adapter.startSession({
            threadId,
            cwd: process.cwd(),
            runtimeMode: "full-access",
          });
          yield* adapter.sendTurn({ threadId, input: "Wedged turn" });
          yield* Deferred.await(promptEntered);

          yield* adapter.interruptTurn(threadId);
          expect(yield* adapter.hasSession(threadId)).toBe(false);
        }),
    );
  });

  it("discovers models and commands with caching and supports forkThread when declared", async () => {
    let runtimeBuilds = 0;
    const mockRuntime: AcpSessionRuntimeShape = {
      ...makeFakeAcpSessionRuntime({ sessionId: "sess-discover-1" }),
      supportsSessionFork: Effect.succeed(true),
      supportsSessionRecovery: Effect.succeed(true),
      forkSession: () => Effect.succeed({ sessionId: "sess-forked-2" } as never),
      getConfigOptions: Effect.succeed([
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "claude-sonnet",
          options: [
            { value: "claude-sonnet", name: "Claude Sonnet" },
            { value: "gpt-5", name: "GPT-5" },
          ],
        },
      ] as never),
      getAvailableCommands: Effect.succeed([
        { name: "review", description: "Review diff" },
      ] as never),
    };

    const forkableFlavor = {
      ...COPILOT_ACP_FLAVOR,
      capabilities: { ...COPILOT_ACP_FLAVOR.capabilities, fork: true },
    };

    await runWithAdapter(
      forkableFlavor,
      {
        desktopFlavor: "remote",
        createRuntime: () => {
          runtimeBuilds += 1;
          return Effect.succeed(mockRuntime);
        },
      },
      (adapter) =>
        Effect.gen(function* () {
          const models1 = yield* adapter.listModels!({
            provider: "copilot" as ProviderKind,
            cwd: process.cwd(),
          });
          expect(models1.cached).toBe(false);
          expect(models1.models.map((m) => m.slug)).toEqual(["claude-sonnet", "gpt-5"]);

          const models2 = yield* adapter.listModels!({
            provider: "copilot" as ProviderKind,
            cwd: process.cwd(),
          });
          expect(models2.cached).toBe(true);
          expect(runtimeBuilds).toBe(1);

          const commands1 = yield* adapter.listCommands!({
            provider: "copilot" as ProviderKind,
            cwd: process.cwd(),
          });
          expect(commands1.cached).toBe(false);
          expect(commands1.commands).toEqual([{ name: "review", description: "Review diff" }]);

          const commands2 = yield* adapter.listCommands!({
            provider: "copilot" as ProviderKind,
            cwd: process.cwd(),
          });
          expect(commands2.cached).toBe(true);
          expect(runtimeBuilds).toBe(2);

          const sourceThreadId = ThreadId.makeUnsafe("thread-fork-source");
          const targetThreadId = ThreadId.makeUnsafe("thread-fork-target");
          yield* adapter.startSession({
            threadId: sourceThreadId,
            cwd: process.cwd(),
            runtimeMode: "full-access",
          });
          const forked = yield* adapter.forkThread!({
            sourceThreadId,
            threadId: targetThreadId,
            cwd: process.cwd(),
            runtimeMode: "full-access",
          });
          expect(forked).toEqual({
            threadId: targetThreadId,
            resumeCursor: { schemaVersion: 1, sessionId: "sess-forked-2" },
          });
          yield* adapter.stopSession(sourceThreadId);
        }),
    );
  });

  it("force-fails a hung turn via AcpTurnIdleWatchdog", async () => {
    const mockRuntime: AcpSessionRuntimeShape = {
      ...makeFakeAcpSessionRuntime({ sessionId: "sess-watchdog-1" }),
      prompt: () => Effect.never,
    };

    const threadId = ThreadId.makeUnsafe("thread-watchdog-1");

    await runWithAdapter(
      MISTRAL_VIBE_ACP_FLAVOR,
      {
        desktopFlavor: "remote",
        turnIdleTimeoutMs: 60,
        turnWatchdogIntervalMs: 15,
        cancelGraceMs: 40,
        createRuntime: () => Effect.succeed(mockRuntime),
      },
      (adapter) =>
        Effect.gen(function* () {
          const turnDone = yield* Deferred.make<ProviderRuntimeEvent>();
          const collector = yield* Stream.runForEach(adapter.streamEvents, (event) =>
            event.type === "turn.completed" ? Deferred.succeed(turnDone, event) : Effect.void,
          ).pipe(Effect.forkChild);

          yield* adapter.startSession({
            threadId,
            cwd: process.cwd(),
            runtimeMode: "full-access",
          });
          yield* adapter.sendTurn({ threadId, input: "Hang forever" });

          const completed = yield* Deferred.await(turnDone);
          expect(completed.type).toBe("turn.completed");
          if (completed.type === "turn.completed") {
            expect(completed.payload.state).toBe("failed");
            expect(completed.payload.errorMessage).toContain("stopped responding");
          }

          yield* Fiber.interrupt(collector);
        }),
    );
  });

  it("runs a real AcpSessionRuntime over an in-memory ACP stdio fixture", async () => {
    const clientToAgent = Effect.runSync(Queue.unbounded<Uint8Array>());
    const agentToClient = Effect.runSync(Queue.unbounded<Uint8Array>());
    let agentConnection: { close(error?: unknown): void } | undefined;

    const agentApp = OfficialAcp.agent({ name: "copilot-stdio-fixture" })
      .onRequest(OfficialAcp.methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: false },
        authMethods: [],
      }))
      .onRequest(OfficialAcp.methods.agent.session.new, () => ({
        sessionId: "stdio-session-42",
      }))
      .onRequest(OfficialAcp.methods.agent.session.prompt, async () => {
        const frame = new TextEncoder().encode(
          `${JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "stdio-session-42",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Stdio ACP reply" },
              },
            },
          })}\n`,
        );
        await Effect.runPromise(Queue.offer(agentToClient, frame));
        return { stopReason: "end_turn" as const };
      });

    const spawner = ChildProcessSpawner.make(() =>
      Effect.sync(() => {
        const input = new ReadableStream<Uint8Array>({
          pull: (controller) =>
            Effect.runPromise(Queue.take(clientToAgent)).then((chunk) => {
              controller.enqueue(chunk);
            }),
        });
        const output = new WritableStream<Uint8Array>({
          write: (chunk) =>
            Effect.runPromise(Queue.offer(agentToClient, chunk)).then(() => undefined),
        });
        agentConnection = agentApp.connect(OfficialAcp.ndJsonStream(output, input));
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(0x7ff_f_ff01),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(true),
          kill: () => Effect.void,
          stdin: Sink.forEach((chunk: Uint8Array) => Queue.offer(clientToAgent, chunk)),
          stdout: Stream.fromQueue(agentToClient),
          stderr: Stream.never,
          all: Stream.never,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.never,
        });
      }),
    );

    const threadId = ThreadId.makeUnsafe("thread-real-stdio");

    try {
      await runWithAdapter(
        {
          ...COPILOT_ACP_FLAVOR,
          // Disable outer OS sandbox wrapper in the in-memory ChildProcessSpawner harness;
          // confinement wrapping itself is verified directly above.
          workspaceConfined: false,
        },
        {
          desktopFlavor: "remote",
          teardownProcessTree: async () => ({ escalated: false, signalErrors: [] }),
        },
        (adapter) =>
          Effect.gen(function* () {
            const deltas: string[] = [];
            const turnDone = yield* Deferred.make<ProviderRuntimeEvent>();

            const collector = yield* Stream.runForEach(adapter.streamEvents, (event) =>
              Effect.gen(function* () {
                if (event.type === "content.delta") {
                  deltas.push(event.payload.delta);
                }
                if (event.type === "turn.completed") {
                  yield* Deferred.succeed(turnDone, event);
                }
              }),
            ).pipe(Effect.forkChild);

            const session = yield* adapter.startSession({
              threadId,
              cwd: process.cwd(),
              runtimeMode: "full-access",
            });
            expect(session.resumeCursor).toEqual({
              schemaVersion: 1,
              sessionId: "stdio-session-42",
            });

            yield* adapter.sendTurn({ threadId, input: "Ping stdio ACP" });
            const completed = yield* Deferred.await(turnDone);
            expect(completed.type).toBe("turn.completed");
            if (completed.type === "turn.completed") {
              expect(completed.payload.state).toBe("completed");
            }
            expect(deltas.join("")).toBe("Stdio ACP reply");

            yield* adapter.stopSession(threadId);
            yield* Fiber.interrupt(collector);
          }),
        spawner,
      );
    } finally {
      agentConnection?.close();
    }
  });
});
