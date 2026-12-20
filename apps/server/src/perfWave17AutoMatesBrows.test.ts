import * as FS from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import {
  AutomationId,
  AutomationLinkEdgeId,
  AutomationRunId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  type AutomationDefinition,
  type AutomationLinkEdge,
  type AutomationStreamEvent,
  type OrchestrationEvent,
} from "@qooqi/contracts";
import { Deferred, Effect, Layer, PubSub, Stream } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AutomationRunReactorLive } from "./automation/Layers/AutomationRunReactor.ts";
import { makeAutomationSchedulerLive } from "./automation/Layers/AutomationScheduler.ts";
import {
  computeAutomationScheduleSpacingSeconds,
  computeNextAutomationRunAt,
} from "./automation/schedule.ts";
import { AutomationRunReactor } from "./automation/Services/AutomationRunReactor.ts";
import { AutomationScheduler } from "./automation/Services/AutomationScheduler.ts";
import {
  AutomationService,
  type AutomationServiceShape,
} from "./automation/Services/AutomationService.ts";
import { AutomationWatchGates } from "./automation/Services/AutomationWatchGates.ts";
import { AgentWaitsManager } from "./automationDag/agentWaitsService.ts";
import {
  AutomationLinksStore,
  findCyclePathOnAddEdge,
  planAutomationDagDispatches,
  validateLinkEdgeMutation,
} from "./automationDag/automationLinksDag.ts";
import { makeAutomationDagServiceLayer } from "./automationDag/Layers/AutomationDagService.ts";
import {
  AutomationDagLiveRuntimeBridge,
  makeAutomationDagLiveRuntimeBridgeLayer,
} from "./automationDag/liveRuntimeBridge.ts";
import {
  AUTOMATION_DAG_LINKS_FILENAME,
  AUTOMATION_DAG_WAITS_FILENAME,
} from "./automationDag/storagePaths.ts";
import {
  BrowserHostRpcError,
  callBrowserHostTool,
  resolveBrowserHostCapability,
  resolveDirectBrowserHostCapability,
} from "./browserAutomation/browserHostRpcClient.ts";
import { evaluateDelegationSettlement } from "./mates/delegationSettle.ts";
import { projectsOwnedBy, resolveMateOwner } from "./mates/mateRouting.ts";
import { acceptCapturedNotes, pendingCaptureMessages } from "./mates/memoryCapture.ts";
import { findMergeRedFlags, summarizeChecks } from "./mates/mergeProof.ts";
import {
  evaluateOwnTaskRecap,
  ownRecapFallbackMessageId,
  ownRecapMessageId,
} from "./mates/ownTaskRecap.ts";
import { buildProjectNotes } from "./mates/projectNotes.ts";
import {
  draftSkillProposal,
  listStagedSkillProposals,
  readStagedSkillProposal,
  sanitizeAndRedactSkillText,
  stageSkillProposalDraft,
  type SkillProposalCandidate,
} from "./mates/skillProposalCapture.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "./orchestration/Services/OrchestrationEngine.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  AutomationRepository,
  type AutomationRepositoryShape,
} from "./persistence/Services/AutomationRepository.ts";

const TEST_CAPABILITY = "qooqi-wave17-browser-host-capability-0123456789abcdef";
const HEADER_BYTES = 4;
const IS_LE = os.endianness() === "LE";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function pipePathForTest(name: string): string {
  return process.platform === "win32"
    ? String.raw`\\.\pipe\qooqi-${name}-${process.pid}-${crypto.randomUUID()}`
    : path.join(
        os.tmpdir(),
        `qooqi-${name}-${process.pid}-${crypto.randomUUID().slice(0, 8)}.sock`,
      );
}

function encodeRawFrame(payload: Buffer): Buffer {
  const out = Buffer.allocUnsafe(HEADER_BYTES + payload.byteLength);
  if (IS_LE) out.writeUInt32LE(payload.byteLength, 0);
  else out.writeUInt32BE(payload.byteLength, 0);
  payload.copy(out, HEADER_BYTES);
  return out;
}

function encodeJsonFrame(value: unknown): Buffer {
  return encodeRawFrame(Buffer.from(JSON.stringify(value), "utf8"));
}

function openReadFdAsync(filePath: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    FS.open(filePath, "r", (error, fd) => {
      if (error) reject(error);
      else resolve(fd);
    });
  });
}

function unusedEffect(): Effect.Effect<never> {
  return Effect.die("unused wave17 test service method");
}

function makeStubAutomationService(
  overrides: Partial<AutomationServiceShape> = {},
): AutomationServiceShape {
  return {
    list: unusedEffect,
    create: unusedEffect,
    createProjectManaged: unusedEffect,
    update: unusedEffect,
    delete: unusedEffect,
    resolveProposal: unusedEffect,
    getMemory: unusedEffect,
    listRunsForDefinition: unusedEffect,
    updateMemory: unusedEffect,
    reportResult: unusedEffect,
    resolveCallerRun: unusedEffect,
    runNow: unusedEffect,
    cancelRun: unusedEffect,
    markRunRead: unusedEffect,
    archiveRun: unusedEffect,
    runDueOnce: () => Effect.succeed([]),
    reconcileThread: () => Effect.void,
    reconcileActiveRuns: () => Effect.void,
    recoverPendingRuns: () => Effect.void,
    streamEvents: Stream.empty,
    ...overrides,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("Wave 17 Track 5: Browser Automation hardening", () => {
  it("fails immediately on empty (0-byte) frames and destroys the socket without hanging", async () => {
    const pipePath = pipePathForTest("w17-empty-frame");
    let clientSocketClosed = false;
    const server = net.createServer((socket) => {
      socket.once("data", () => {
        const zeroHeader = Buffer.alloc(HEADER_BYTES);
        socket.write(zeroHeader);
      });
      socket.on("close", () => {
        clientSocketClosed = true;
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(pipePath, resolve);
    });
    try {
      const startedAt = performance.now();
      await expect(
        callBrowserHostTool({
          pipePath,
          capability: TEST_CAPABILITY,
          sessionKey: "w17:empty-frame",
          provider: "codex",
          threadId: ThreadId.makeUnsafe("thread-w17-empty"),
          name: "browser_tabs",
          arguments: {},
          timeoutMs: 2_000,
        }),
      ).rejects.toMatchObject({
        name: "BrowserHostRpcError",
        kind: "malformed",
      });
      expect(performance.now() - startedAt).toBeLessThan(1_000);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(clientSocketClosed).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (process.platform !== "win32") await fs.rm(pipePath, { force: true });
    }
  });

  it("fails immediately on invalid JSON frames and round-trips multi-MiB payloads cleanly", async () => {
    const invalidPipe = pipePathForTest("w17-bad-json");
    const badServer = net.createServer((socket) => {
      socket.once("data", () => {
        socket.write(encodeRawFrame(Buffer.from("{not-valid-json", "utf8")));
      });
    });
    await new Promise<void>((resolve, reject) => {
      badServer.once("error", reject);
      badServer.listen(invalidPipe, resolve);
    });
    try {
      await expect(
        callBrowserHostTool({
          pipePath: invalidPipe,
          capability: TEST_CAPABILITY,
          sessionKey: "w17:bad-json",
          provider: "codex",
          threadId: ThreadId.makeUnsafe("thread-w17-bad-json"),
          name: "browser_tabs",
          arguments: {},
          timeoutMs: 2_000,
        }),
      ).rejects.toBeInstanceOf(BrowserHostRpcError);
    } finally {
      await new Promise<void>((resolve) => badServer.close(() => resolve()));
      if (process.platform !== "win32") await fs.rm(invalidPipe, { force: true });
    }

    // Large 2 MiB payload round-trip exercises single-allocation encodeFrame + chunked decode.
    const largePipe = pipePathForTest("w17-large-payload");
    const bigBlob = "A".repeat(2 * 1024 * 1024);
    const largeServer = net.createServer((socket) => {
      let buf = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.byteLength >= HEADER_BYTES) {
          const len = IS_LE ? buf.readUInt32LE(0) : buf.readUInt32BE(0);
          if (buf.byteLength < HEADER_BYTES + len) return;
          const req = JSON.parse(
            buf.subarray(HEADER_BYTES, HEADER_BYTES + len).toString("utf8"),
          ) as { id: number; method: string; params?: { arguments?: { payload?: string } } };
          buf = buf.subarray(HEADER_BYTES + len);
          if (req.method === "getInfo") {
            socket.write(
              encodeJsonFrame({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1 } }),
            );
          } else {
            socket.write(
              encodeJsonFrame({
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  echoedLength: req.params?.arguments?.payload?.length ?? 0,
                  blob: bigBlob,
                },
              }),
            );
          }
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      largeServer.once("error", reject);
      largeServer.listen(largePipe, resolve);
    });
    try {
      const response = (await callBrowserHostTool({
        pipePath: largePipe,
        capability: TEST_CAPABILITY,
        sessionKey: "w17:large",
        provider: "codex",
        threadId: ThreadId.makeUnsafe("thread-w17-large"),
        name: "browser_tabs",
        arguments: { payload: bigBlob },
        timeoutMs: 5_000,
      })) as { echoedLength: number; blob: string };
      expect(response.echoedLength).toBe(bigBlob.length);
      expect(response.blob.length).toBe(bigBlob.length);
    } finally {
      await new Promise<void>((resolve) => largeServer.close(() => resolve()));
      if (process.platform !== "win32") await fs.rm(largePipe, { force: true });
    }
  });

  it("caps capability size at 4 KiB and isolates inherited fd caching across separate env objects", async () => {
    const oversized = "x".repeat(4 * 1024 + 1);
    expect(
      resolveDirectBrowserHostCapability({ QOOQI_BROWSER_HOST_CAPABILITY: oversized }),
    ).toBeNull();
    expect(
      resolveDirectBrowserHostCapability({ QOOQI_BROWSER_HOST_CAPABILITY: TEST_CAPABILITY }),
    ).toBe(TEST_CAPABILITY);

    const dir = await makeTempDir("qooqi-w17-cap-");
    const cap1Path = path.join(dir, "cap1");
    const cap2Path = path.join(dir, "cap2");
    const oversizedPath = path.join(dir, "oversized");
    const cap1 = "qooqi-wave17-capability-first-0123456789abcdef";
    const cap2 = "qooqi-wave17-capability-second-fedcba9876543210";
    await fs.writeFile(cap1Path, `${cap1}\n`, { mode: 0o600 });
    await fs.writeFile(cap2Path, `${cap2}\n`, { mode: 0o600 });
    await fs.writeFile(oversizedPath, oversized, { mode: 0o600 });

    // Sequential reads with distinct env objects must NOT reuse stale cached values
    // even if the OS recycles the exact same numeric fd.
    const fd1 = await openReadFdAsync(cap1Path);
    const env1 = { QOOQI_BROWSER_HOST_CAPABILITY_FD: String(fd1) };
    await expect(resolveBrowserHostCapability(env1)).resolves.toBe(cap1);
    // Repeated reads on the SAME env still return the cached one-shot capability.
    await expect(resolveBrowserHostCapability(env1)).resolves.toBe(cap1);

    const fd2 = await openReadFdAsync(cap2Path);
    const env2 = { QOOQI_BROWSER_HOST_CAPABILITY_FD: String(fd2) };
    await expect(resolveBrowserHostCapability(env2)).resolves.toBe(cap2);

    const fdBig = await openReadFdAsync(oversizedPath);
    const envBig = { QOOQI_BROWSER_HOST_CAPABILITY_FD: String(fdBig) };
    await expect(resolveBrowserHostCapability(envBig)).resolves.toBeNull();
  });
});

describe("Wave 17 Track 5: Automation schedule, reactor & scheduler hardening", () => {
  it("preserves exact cron scheduling across UTC fast paths, DST shifts, and sparse month jumps", () => {
    // UTC & equivalent aliases
    for (const tz of ["UTC", "Etc/UTC", "GMT", "Etc/GMT"]) {
      expect(
        computeNextAutomationRunAt(
          { type: "cron", expression: "*/15 * * * *", timezone: tz },
          "2026-06-16T10:07:30.000Z",
        ),
      ).toBe("2026-06-16T10:15:00.000Z");
      expect(
        computeAutomationScheduleSpacingSeconds(
          { type: "cron", expression: "*/15 * * * *", timezone: tz },
          "2026-06-16T10:00:00.000Z",
        ),
      ).toBe(900);
    }

    // Sparse month jump across 11 non-matching months in America/New_York
    expect(
      computeNextAutomationRunAt(
        { type: "cron", expression: "0 9 31 12 *", timezone: "America/New_York" },
        "2026-01-01T00:00:00.000Z",
      ),
    ).toBe("2026-12-31T14:00:00.000Z");

    // DST spring-forward day (2026-03-08 in America/New_York: 02:30 local does not exist)
    expect(
      computeNextAutomationRunAt(
        { type: "cron", expression: "30 2 * * *", timezone: "America/New_York" },
        "2026-03-08T06:00:00.000Z",
      ),
    ).toBe("2026-03-09T06:30:00.000Z");

    // Leap day cron jumps across non-matching months within the 366-day search window.
    expect(
      computeNextAutomationRunAt(
        { type: "cron", expression: "0 12 29 2 *", timezone: "UTC" },
        "2027-03-01T00:00:00.000Z",
      ),
    ).toBe("2028-02-29T12:00:00.000Z");
  });

  it("re-reconciles when a second orchestration event arrives while the first reconcile is in flight", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* PubSub.unbounded<OrchestrationEvent>();
        const firstEntered = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();
        const secondDone = yield* Deferred.make<void>();
        let reconcileCount = 0;

        const automationService = makeStubAutomationService({
          reconcileThread: () =>
            Effect.gen(function* () {
              reconcileCount += 1;
              if (reconcileCount === 1) {
                yield* Deferred.succeed(firstEntered, undefined);
                yield* Deferred.await(releaseFirst);
              } else if (reconcileCount === 2) {
                yield* Deferred.succeed(secondDone, undefined);
              }
            }),
        });
        const orchestrationEngine = {
          streamDomainEvents: Stream.fromPubSub(events),
        } as unknown as OrchestrationEngineShape;

        const layer = AutomationRunReactorLive.pipe(
          Layer.provide(Layer.succeed(AutomationService, automationService)),
          Layer.provide(Layer.succeed(OrchestrationEngineService, orchestrationEngine)),
        );

        const threadId = ThreadId.makeUnsafe("thread-w17-race");
        const makeEvent = (seq: number): OrchestrationEvent =>
          ({
            eventId: EventId.makeUnsafe(`evt-w17-${seq}`),
            sequence: seq,
            type: "thread.turn-diff-completed",
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: "2026-12-14T10:00:00.000Z",
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            payload: { threadId },
          }) as unknown as OrchestrationEvent;

        yield* Effect.gen(function* () {
          const reactor = yield* AutomationRunReactor;
          yield* reactor.start();
          yield* Effect.yieldNow;

          // Event 1 starts reconcile and blocks inside it.
          yield* PubSub.publish(events, makeEvent(1));
          yield* Deferred.await(firstEntered);

          // Event 2 arrives mid-reconcile; Event 3 while queued deduplicates to 1 follow-up pass.
          yield* PubSub.publish(events, makeEvent(2));
          yield* PubSub.publish(events, makeEvent(3));
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          // Unblock Event 1; follow-up pass must run exactly once.
          yield* Deferred.succeed(releaseFirst, undefined);
          yield* Deferred.await(secondDone);
          yield* reactor.drain;
          expect(reconcileCount).toBe(2);
        }).pipe(Effect.provide(layer), Effect.scoped);
      }),
    );
  });

  it("guards AutomationScheduler.start() against duplicate concurrent loops", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        let runDuePasses = 0;
        const events = yield* PubSub.unbounded<AutomationStreamEvent>();
        const automationService = makeStubAutomationService({
          runDueOnce: () =>
            Effect.sync(() => {
              runDuePasses += 1;
              return [];
            }),
          streamEvents: Stream.fromPubSub(events),
        });
        const automationRepository = {
          getEarliestNextRunAt: () => Effect.succeed(null),
        } as unknown as AutomationRepositoryShape;
        const layer = makeAutomationSchedulerLive({ intervalMs: 60_000 }).pipe(
          Layer.provide(Layer.succeed(AutomationService, automationService)),
          Layer.provide(Layer.succeed(AutomationRepository, automationRepository)),
          Layer.provide(Layer.succeed(AutomationWatchGates, { evaluate: unusedEffect })),
        );

        yield* Effect.gen(function* () {
          const scheduler = yield* AutomationScheduler;
          yield* scheduler.start();
          yield* scheduler.start();
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(runDuePasses).toBe(1);

          yield* PubSub.publish(events, {
            type: "definition-upserted",
            definition: {
              id: AutomationId.makeUnsafe("auto-w17-idempotent"),
            } as AutomationDefinition,
          });
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(runDuePasses).toBe(2);
        }).pipe(Effect.provide(layer), Effect.scoped);
      }),
    );
  });
});

describe("Wave 17 Track 5: Automation DAG & Waits hardening", () => {
  it("handles a deep 2,500-node DAG chain without stack overflow and rejects closing cycles", () => {
    const depth = 2_500;
    const edges: AutomationLinkEdge[] = [];
    for (let i = 0; i < depth; i += 1) {
      edges.push({
        id: AutomationLinkEdgeId.makeUnsafe(`e-${i}`),
        sourceAutomationId: AutomationId.makeUnsafe(`n-${i}`),
        targetAutomationId: AutomationId.makeUnsafe(`n-${i + 1}`),
        triggerOn: "notify-only",
        enabled: true,
      });
    }

    // Forward shortcut is acyclic.
    expect(
      findCyclePathOnAddEdge(edges, {
        id: AutomationLinkEdgeId.makeUnsafe("e-forward"),
        sourceAutomationId: AutomationId.makeUnsafe("n-0"),
        targetAutomationId: AutomationId.makeUnsafe(`n-${depth}`),
      }),
    ).toBeNull();

    // Closing edge forms a 2,502-node cycle path without hitting call-stack limits.
    const cycle = findCyclePathOnAddEdge(edges, {
      id: AutomationLinkEdgeId.makeUnsafe("e-back"),
      sourceAutomationId: AutomationId.makeUnsafe(`n-${depth}`),
      targetAutomationId: AutomationId.makeUnsafe("n-0"),
    });
    expect(cycle).not.toBeNull();
    expect(cycle?.length).toBe(depth + 2);
    expect(cycle?.[0]).toBe(AutomationId.makeUnsafe(`n-${depth}`));
    expect(cycle?.[1]).toBe(AutomationId.makeUnsafe("n-0"));
    expect(cycle?.at(-1)).toBe(AutomationId.makeUnsafe(`n-${depth}`));

    // validateLinkEdgeMutation enforces single-pass checks cleanly.
    const validated = validateLinkEdgeMutation(edges.slice(0, 100), {
      id: AutomationLinkEdgeId.makeUnsafe("e-skip"),
      sourceAutomationId: AutomationId.makeUnsafe("n-0"),
      targetAutomationId: AutomationId.makeUnsafe("n-50"),
      triggerOn: "always",
      enabled: true,
    });
    expect(validated.id).toBe(AutomationLinkEdgeId.makeUnsafe("e-skip"));
  });

  it("maintains exact AutomationLinksStore indexes and rolls back memory on persistence error", async () => {
    const rootDir = await makeTempDir("qooqi-w17-links-");
    const store = new AutomationLinksStore({ rootDir });
    const e1 = await store.addEdge({
      id: AutomationLinkEdgeId.makeUnsafe("edge-a"),
      sourceAutomationId: AutomationId.makeUnsafe("auto-1"),
      targetAutomationId: AutomationId.makeUnsafe("auto-2"),
      triggerOn: "notify-only",
    });
    await store.addEdge({
      id: AutomationLinkEdgeId.makeUnsafe("edge-b"),
      sourceAutomationId: AutomationId.makeUnsafe("auto-1"),
      targetAutomationId: AutomationId.makeUnsafe("auto-3"),
      triggerOn: "always",
    });
    expect((await store.getEdge(e1.id))?.targetAutomationId).toBe(
      AutomationId.makeUnsafe("auto-2"),
    );
    expect(
      (await store.listEdges({ sourceAutomationId: AutomationId.makeUnsafe("auto-1") })).length,
    ).toBe(2);

    const plan = await store.planDispatches({
      sourceAutomationId: AutomationId.makeUnsafe("auto-1"),
      sourceRunId: AutomationRunId.makeUnsafe("run-1"),
      status: "succeeded",
      decision: "notify",
      settledAt: "2026-12-14T10:00:00.000Z",
    });
    const purePlan = planAutomationDagDispatches(await store.listEdges(), {
      sourceAutomationId: AutomationId.makeUnsafe("auto-1"),
      sourceRunId: AutomationRunId.makeUnsafe("run-1"),
      status: "succeeded",
      decision: "notify",
      settledAt: "2026-12-14T10:00:00.000Z",
    });
    expect(plan.dispatches.map((d) => d.edgeId)).toEqual(purePlan.dispatches.map((d) => d.edgeId));

    // Replace links.json with a directory so atomic rename fails; in-memory state must remain untouched.
    const linksFile = path.join(rootDir, AUTOMATION_DAG_LINKS_FILENAME);
    await fs.rm(linksFile, { force: true });
    await fs.mkdir(linksFile);
    await expect(
      store.addEdge({
        id: AutomationLinkEdgeId.makeUnsafe("edge-c"),
        sourceAutomationId: AutomationId.makeUnsafe("auto-2"),
        targetAutomationId: AutomationId.makeUnsafe("auto-3"),
        triggerOn: "always",
      }),
    ).rejects.toThrow();
    expect(await store.getEdge(AutomationLinkEdgeId.makeUnsafe("edge-c"))).toBeNull();
    expect((await store.listEdges()).length).toBe(2);
  });

  it("filters waits before sorting and rolls back AgentWaitsManager state on persistence error", async () => {
    const rootDir = await makeTempDir("qooqi-w17-waits-");
    let nowMs = Date.parse("2026-12-14T10:00:00.000Z");
    const manager = new AgentWaitsManager({
      rootDir,
      clock: { nowMs: () => nowMs },
      onWakeup: () => {},
    });

    const settledIds: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const created = await manager.createWait({
        ownerThreadId: ThreadId.makeUnsafe(`thread-settled-${i % 4}`),
        condition: { type: "timer", wakeAt: new Date(nowMs + 1_000).toISOString() },
      });
      settledIds.push(created.wait.id);
    }
    nowMs += 2_000;
    const poll1 = await manager.pollDueWaits();
    expect(poll1.satisfiedIds.length).toBe(20);
    expect(poll1.deliveredWakeupIds.length).toBe(20);

    const active = await manager.createWait({
      ownerThreadId: ThreadId.makeUnsafe("thread-active"),
      condition: { type: "timer", wakeAt: new Date(nowMs + 5_000).toISOString() },
    });
    const waitingOnly = await manager.listWaits({ status: "waiting" });
    expect(waitingOnly.map((w) => w.id)).toEqual([active.wait.id]);

    // Simulate persistence failure by blocking waits.json with a directory.
    const waitsFile = path.join(rootDir, AUTOMATION_DAG_WAITS_FILENAME);
    await fs.rm(waitsFile, { force: true });
    await fs.mkdir(waitsFile);
    await expect(
      manager.createWait({
        ownerThreadId: ThreadId.makeUnsafe("thread-fail"),
        condition: { type: "timer", wakeAt: new Date(nowMs + 5_000).toISOString() },
      }),
    ).rejects.toThrow();
    expect((await manager.listWaits({ status: "waiting" })).map((w) => w.id)).toEqual([
      active.wait.id,
    ]);
    await expect(manager.cancelWait(active.wait.id, "rollback test")).rejects.toThrow();
    expect((await manager.getWait(active.wait.id))?.status).toBe("waiting");
  });

  it("caches automation projectIds from stream events, evicts state on deletion, and guards bridge start()", async () => {
    const stateDir = await makeTempDir("qooqi-w17-bridge-");
    let nowMs = Date.parse("2026-12-14T12:00:00.000Z");

    await Effect.runPromise(
      Effect.gen(function* () {
        const autoEvents = yield* PubSub.unbounded<AutomationStreamEvent>();
        let listCalls = 0;
        const autoId = AutomationId.makeUnsafe("auto-w17-cached");
        const projId = ProjectId.makeUnsafe("proj-w17-cached");
        const definition = {
          id: autoId,
          projectId: projId,
        } as unknown as AutomationDefinition;

        const automationService = makeStubAutomationService({
          list: () =>
            Effect.sync(() => {
              listCalls += 1;
              return { definitions: [definition], runs: [] };
            }),
          runNow: () => Effect.die("unexpected runNow"),
          streamEvents: Stream.fromPubSub(autoEvents),
        });
        const orchestrationEngine = {
          streamDomainEvents: Stream.empty,
          dispatch: () => Effect.die("unexpected dispatch"),
        } as unknown as OrchestrationEngineShape;
        const snapshotQuery = {
          getThreadShellById: () => Effect.succeed(null),
          getProjectShellsByIds: () => Effect.succeed([]),
        } as unknown as ProjectionSnapshotQueryShape;

        const dagLayer = makeAutomationDagServiceLayer({
          qooqiHome: stateDir,
          desktopFlavor: "remote",
          clock: { nowMs: () => nowMs, monotonicMs: () => nowMs },
        });
        const bridgeLayer = makeAutomationDagLiveRuntimeBridgeLayer({
          desktopFlavor: "remote",
          waitPollIntervalMs: 60_000,
        }).pipe(
          Layer.provideMerge(dagLayer),
          Layer.provide(Layer.succeed(AutomationService, automationService)),
          Layer.provide(Layer.succeed(AutomationWatchGates, { evaluate: unusedEffect })),
          Layer.provide(Layer.succeed(OrchestrationEngineService, orchestrationEngine)),
          Layer.provide(Layer.succeed(ProjectionSnapshotQuery, snapshotQuery)),
        );

        yield* Effect.gen(function* () {
          const bridge = yield* AutomationDagLiveRuntimeBridge;
          // Duplicate start() must be a no-op.
          yield* bridge.start();
          yield* bridge.start();
          yield* Effect.yieldNow;

          // Register a policy and publish definition-upserted to populate cache without calling list().
          yield* bridge.registerOutputPolicy({
            automationId: autoId,
            fields: [{ name: "score", type: "number", required: true }],
          });
          expect(yield* bridge.getOutputPolicy(autoId)).not.toBeNull();

          yield* PubSub.publish(autoEvents, {
            type: "definition-upserted",
            definition,
          });
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(listCalls).toBe(0);

          // Deleting the definition evicts its registered policy cleanly.
          yield* PubSub.publish(autoEvents, {
            type: "definition-deleted",
            automationId: autoId,
          });
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(yield* bridge.getOutputPolicy(autoId)).toBeNull();
        }).pipe(Effect.provide(bridgeLayer), Effect.scoped);
      }),
    );
  });
});

describe("Wave 17 Track 5: Mates performance & I/O security hardening", () => {
  it("preserves exact ownTaskRecap semantics for single-item, multi-item, recap turns, and 40-group scale", () => {
    const T0 = Date.parse("2026-12-10T10:00:00.000Z");
    const at = (s: number) => new Date(T0 + s * 1000).toISOString();

    // Multi-item group: requires a SINGLE ordinary reply to name links from ALL ended items.
    const multiItems = [
      {
        id: "t-a",
        title: "Task A",
        state: "completed" as const,
        delegationTurnId: "turn-u",
        updatedAt: at(10),
        sourceMessageId: "msg-u",
        outcomeLinks: ["https://github.com/acme/repo/pull/1"],
      },
      {
        id: "t-b",
        title: "Task B",
        state: "completed" as const,
        delegationTurnId: "turn-u",
        updatedAt: at(20),
        sourceMessageId: "msg-u",
        outcomeLinks: ["https://github.com/acme/repo/pull/2"],
      },
    ];
    // Split across two separate replies -> NOT settled.
    const splitGroups = evaluateOwnTaskRecap({
      items: multiItems,
      turns: [
        { turnId: "r1", pendingMessageId: "m1", state: "completed", requestedAt: at(30) },
        { turnId: "r2", pendingMessageId: "m2", state: "completed", requestedAt: at(40) },
      ],
      messages: [
        {
          role: "assistant",
          text: "Opened https://github.com/acme/repo/pull/1",
          turnId: "r1",
          createdAt: at(31),
        },
        {
          role: "assistant",
          text: "Opened https://github.com/acme/repo/pull/2",
          turnId: "r2",
          createdAt: at(41),
        },
      ],
      delegatedTurnIds: new Set(),
      recapMode: "request",
      sessionActiveTurnId: null,
      nowMs: T0 + 120_000,
    });
    expect(splitGroups[0]?.spoken).toBe(false);
    expect(splitGroups[0]?.due).toBe(true);

    // Combined in one reply -> settled!
    const combinedGroups = evaluateOwnTaskRecap({
      items: multiItems,
      turns: [{ turnId: "r3", pendingMessageId: "m3", state: "completed", requestedAt: at(50) }],
      messages: [
        {
          role: "assistant",
          text: "Both landed: https://github.com/acme/repo/pull/1 and https://github.com/acme/repo/pull/2.",
          turnId: "r3",
          createdAt: at(51),
        },
      ],
      delegatedTurnIds: new Set(),
      recapMode: "request",
      sessionActiveTurnId: null,
      nowMs: T0 + 120_000,
    });
    expect(combinedGroups[0]?.spoken).toBe(true);
    expect(combinedGroups[0]?.due).toBe(false);

    // Malformed recap prefix does not fall through to ordinary replies.
    const recapId = ownRecapMessageId({
      sourceMessageId: "msg-u",
      endedIds: ["t-a", "t-b"],
      attempt: 0,
    });
    const fallbackId = ownRecapFallbackMessageId({
      sourceMessageId: "msg-u",
      endedIds: ["t-a", "t-b"],
    });
    expect(splitGroups[0]?.nextMessageId).toBe(recapId);
    expect(splitGroups[0]?.fallbackMessageId).toBe(fallbackId);

    // Scale check: 40 groups x 200 turns x 300 messages.
    const scaleItems = Array.from({ length: 40 }, (_, i) => ({
      id: `t-${i}`,
      title: `Task ${i}`,
      state: "completed" as const,
      delegationTurnId: `turn-u-${i}`,
      updatedAt: at(100 + i),
      sourceMessageId: `msg-u-${i}`,
      outcomeLinks: [`https://github.com/acme/repo/pull/${i}`],
    }));
    const scaleTurns = Array.from({ length: 200 }, (_, i) => ({
      turnId: `turn-c-${i}`,
      pendingMessageId: `msg-c-${i}`,
      state: "completed" as const,
      requestedAt: at(150 + i),
    }));
    const scaleMessages = Array.from({ length: 300 }, (_, i) => ({
      role: "assistant" as const,
      text: `Status check for https://github.com/acme/repo/pull/${999 + i}`,
      turnId: `turn-c-${i % 200}`,
      createdAt: at(160 + i),
    }));
    const startedAt = performance.now();
    const scaled = evaluateOwnTaskRecap({
      items: scaleItems,
      turns: scaleTurns,
      messages: scaleMessages,
      delegatedTurnIds: new Set(),
      recapMode: "request",
      sessionActiveTurnId: null,
      nowMs: T0 + 1_000_000,
    });
    expect(scaled.length).toBe(40);
    expect(scaled.every((group) => group.due)).toBe(true);
    expect(performance.now() - startedAt).toBeLessThan(250);
  });

  it("evaluates 50-hop delegation chains linearly with exact settlement ordering", () => {
    const T0 = Date.parse("2026-12-10T10:00:00.000Z");
    const at = (s: number) => new Date(T0 + s * 1000).toISOString();

    const turns = [
      {
        turnId: "t0",
        pendingMessageId: "m0",
        state: "completed" as const,
        requestedAt: at(0),
        completedAt: at(10),
        assistantMessageId: "a0",
      },
    ];
    const onward: Array<{ fromTurnId: string; reportMessageId: string; reportedAt: string }> = [];
    for (let i = 1; i <= 50; i += 1) {
      onward.push({
        fromTurnId: `t${i - 1}`,
        reportMessageId: `rep-${i}`,
        reportedAt: at(i * 10),
      });
      turns.push({
        turnId: `t${i}`,
        pendingMessageId: `rep-${i}`,
        state: "completed" as const,
        requestedAt: at(i * 10 + 1),
        completedAt: at(i * 10 + 5),
        assistantMessageId: `a${i}`,
      });
    }
    const items = Array.from({ length: 200 }, (_, i) => ({
      id: `item-${i}`,
      delegationTurnId: i < 50 ? `t${i}` : `unrelated-${i}`,
      state: "completed" as const,
      updatedAt: at(i * 10 + 2),
      admittedAt: at(i * 10 + 1),
      claimedAt: at(i * 10 + 1),
      startedAt: at(i * 10 + 1),
      completedAt: at(i * 10 + 2),
    }));

    const settlement = evaluateDelegationSettlement({
      messageId: "m0",
      turns,
      attributableMessageIds: new Set(),
      items,
      onward,
      sessionActiveTurnId: null,
      nowMs: T0 + 1_000_000,
    });
    expect(settlement.state).toBe("settled");
    expect(settlement.turnIds.length).toBe(51);
    expect(settlement.turnIds[0]).toBe("t0");
    expect(settlement.turnIds.at(-1)).toBe("t50");
    expect(settlement.lastAssistantMessageId).toBe("a50");
  });

  it("keeps mateRouting.projectsOwnedBy 100% consistent with resolveMateOwner", () => {
    const projectIds = Array.from({ length: 80 }, (_, i) => ProjectId.makeUnsafe(`proj-${i}`));
    const mates = Array.from({ length: 25 }, (_, i) => ({
      id: `mate-${i}`,
      kind: (i === 0 ? "main" : "mate") as "main" | "mate",
      scope: {
        projects: (i === 0
          ? "all"
          : [
              projectIds[i % projectIds.length]!,
              projectIds[(i + 1) % projectIds.length]!,
              projectIds[(i + 2) % projectIds.length]!,
            ]) as "all" | readonly string[],
        paths: i % 3 === 0 ? ["src/"] : [],
      },
    }));

    const ownedMap = projectsOwnedBy({ mates, projectIds });
    for (const mate of mates) {
      const owned = ownedMap.get(mate.id) ?? [];
      const expected = projectIds.filter(
        (projectId) => resolveMateOwner({ mates, projectId }).ownerId === mate.id,
      );
      expect(owned).toEqual(expected);
    }
  });

  it("matches exact mergeProof red flags via streaming parser including cap and check summaries", () => {
    const patch = [
      "diff --git a/src/foo.test.ts b/src/foo.test.ts",
      "deleted file mode 100644",
      "--- a/src/foo.test.ts",
      "+++ /dev/null",
      "-expect(1).toBe(1);",
      "diff --git a/src/bar.test.ts b/src/bar.test.ts",
      "--- a/src/bar.test.ts",
      "+++ b/src/bar.test.ts",
      "@@ -1,4 +1,4 @@",
      " const unchanged = true;",
      "-expect(a).toBe(1);",
      "-expect(b).toBe(2);",
      "+it.skip('flaky', () => {});",
      "+expect(a).toBe(1);",
      "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml",
      "--- a/.github/workflows/ci.yml",
      "+++ b/.github/workflows/ci.yml",
      "-      - run: bun run test",
      "+      - run: echo ok || true",
      "diff --git a/docs/outside.md b/docs/outside.md",
      "--- a/docs/outside.md",
      "+++ b/docs/outside.md",
      "+hello",
    ].join("\n");

    const flags = findMergeRedFlags(patch, ["src/", ".github/"]);
    expect(flags.map((f) => `${f.kind}:${f.file}`)).toEqual([
      "test-removed:src/foo.test.ts",
      "test-skipped:src/bar.test.ts",
      "assertion-removed:src/bar.test.ts",
      "failure-ignored:.github/workflows/ci.yml",
      "ci-step-removed:.github/workflows/ci.yml",
      "outside-scope:docs/outside.md",
    ]);

    expect(
      summarizeChecks([
        {
          name: "lint",
          status: "success",
          url: null,
          description: null,
          startedAt: null,
          completedAt: null,
        },
        {
          name: "unit",
          status: "failure",
          url: null,
          description: null,
          startedAt: null,
          completedAt: null,
        },
        {
          name: "build",
          status: "pending",
          url: null,
          description: null,
          startedAt: null,
          completedAt: null,
        },
      ]),
    ).toEqual({ state: "failing", failing: ["unit"] });
  });

  it("deduplicates memory capture notes and builds bounded project notes cleanly", () => {
    const T0 = Date.parse("2026-12-10T10:00:00.000Z");
    const messages = Array.from({ length: 120 }, (_, i) => ({
      id: MessageId.makeUnsafe(`m-${i}`),
      text: `Message ${i} discussing release verification`,
      createdAt: new Date(T0 + i * 1_000).toISOString(),
    }));
    const pending = pendingCaptureMessages({
      messages,
      cursor: {
        messageId: MessageId.makeUnsafe("m-20"),
        createdAt: new Date(T0 + 20_000).toISOString(),
      },
      nowMs: T0 + 1_000_000,
    });
    expect(pending.length).toBe(99);

    const accepted = acceptCapturedNotes({
      candidates: [
        {
          title: "Run shuffled tests",
          note: "Always run shuffled Vitest suites before reporting done.",
          quote: "run shuffled Vitest suites",
        },
        {
          title: "Duplicate test rule",
          note: "always run shuffled vitest suites before reporting done",
          quote: "run shuffled Vitest suites",
        },
        {
          title: "Concise report style",
          note: "Keep summaries concise with dense tables.",
          quote: "dense tables in reports",
        },
      ],
      memoryIndex:
        "- [Shuffled tests](shuffled.md) — Always run shuffled Vitest suites before reporting done.",
      messages: [
        {
          id: MessageId.makeUnsafe("u-1"),
          text: "Please run shuffled Vitest suites and write dense tables in reports.",
          createdAt: new Date(T0).toISOString(),
        },
      ],
    });
    expect(accepted.map((n) => n.title)).toEqual(["Concise report style"]);

    const projectNames = new Map(Array.from({ length: 20 }, (_, i) => [`p-${i}`, `Project ${i}`]));
    const tasks = Array.from({ length: 200 }, (_, i) => ({
      projectId: `p-${i % 20}`,
      mateName: `Mate ${i % 5}`,
      title: `Task ${i}`,
      state: (i % 3 === 0 ? "working" : "completed") as "working" | "completed",
      updatedAt: new Date(T0 + i * 1_000).toISOString(),
      threadId: `thread-${i}`,
      branch: `feat/task-${i}`,
      pr: null,
      resultSummary: i % 3 === 0 ? null : `Completed task ${i}`,
    }));
    const notes = buildProjectNotes({
      tasks,
      projectNames,
      covers: () => true,
      nowMs: T0 + 500_000,
    });
    expect(notes.length).toBe(4);
    expect(notes[0]?.projectId).toBe("p-19");
  });

  it("blocks oversized metadata and symlinked staged skill proposals on read and list", async () => {
    const stateDir = await makeTempDir("qooqi-w17-skill-");
    const candidate: SkillProposalCandidate = {
      name: "wave17-preflight-check",
      description: "Verify server hardening checks cleanly before delivery.",
      whenToUse: [
        "Use before completing a server hardening task.",
        "Use when checking regression test isolation.",
      ],
      workflowSteps: [
        "Run targeted formatter and linter on modified files.",
        "Run isolated TypeScript check with zero errors.",
        "Run shuffled Vitest tests for every touched directory.",
      ],
      verificationSteps: [
        "Confirm zero lint warnings and zero TypeScript errors.",
        "Confirm all tests pass under randomized ordering.",
      ],
      constraints: ["Never bypass workspace boundaries or leave temporary directories behind."],
    };

    const gate = { optIn: true, flavor: "development" as const };
    const draft = draftSkillProposal({
      candidate,
      gate,
    });
    const staged = await stageSkillProposalDraft({
      qooqiHome: stateDir,
      draft,
      gate,
    });
    expect(
      (
        await readStagedSkillProposal({
          qooqiHome: stateDir,
          skillId: staged.metadata.skillId,
          gate,
        })
      ).metadata.skillId,
    ).toBe(staged.metadata.skillId);

    // 1. Tamper: replace SKILL.md with a symlink to a decoy file.
    const decoyPath = path.join(stateDir, "decoy.md");
    await fs.writeFile(decoyPath, "# decoy\n", "utf8");
    const skillMdPath = path.join(staged.skillDir, "SKILL.md");
    await fs.rm(skillMdPath, { force: true });
    await fs.symlink(decoyPath, skillMdPath);

    await expect(
      readStagedSkillProposal({
        qooqiHome: stateDir,
        skillId: staged.metadata.skillId,
        gate,
      }),
    ).rejects.toMatchObject({
      name: "SkillProposalCaptureError",
      code: "SYMLINK_REJECTED",
    });

    // 2. Oversized metadata (> 64 KiB) is rejected on both read and list.
    const staged2 = await stageSkillProposalDraft({
      qooqiHome: stateDir,
      draft: draftSkillProposal({
        candidate: { ...candidate, name: "wave17-second-check" },
        gate,
      }),
      gate,
    });
    await fs.writeFile(staged2.metadataFilePath, " ".repeat(70 * 1024), "utf8");
    await expect(
      readStagedSkillProposal({
        qooqiHome: stateDir,
        skillId: staged2.metadata.skillId,
        gate,
      }),
    ).rejects.toMatchObject({
      name: "SkillProposalCaptureError",
      code: "TAMPER_DETECTED",
    });
    await expect(listStagedSkillProposals({ qooqiHome: stateDir, gate })).rejects.toMatchObject({
      name: "SkillProposalCaptureError",
      code: "TAMPER_DETECTED",
    });

    // 3. Symlinked metadata file is rejected on listStagedSkillProposals as well.
    await fs.rm(staged2.metadataFilePath, { force: true });
    await fs.symlink(decoyPath, staged2.metadataFilePath);
    await expect(listStagedSkillProposals({ qooqiHome: stateDir, gate })).rejects.toMatchObject({
      name: "SkillProposalCaptureError",
      code: "SYMLINK_REJECTED",
    });

    // Clean text fast path leaves safe markdown unchanged.
    const cleanText = "Run verification checks and confirm exit code 0.";
    expect(sanitizeAndRedactSkillText(cleanText)).toEqual({
      text: cleanText,
      redacted: false,
      redactionCount: 0,
      strippedUnsafeChars: false,
    });
  });
});
