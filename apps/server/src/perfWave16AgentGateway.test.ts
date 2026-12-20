import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  type OrchestrationEvent,
  type OrchestrationThreadShell,
} from "@qooqi/contracts";
import { Effect, Option, Stream } from "effect";
import type { HttpServerRequest } from "effect/unstable/http";
import { afterEach, describe, expect, it, vi } from "vitest";

import { makeAgentGatewayStdioBootstrapRegistry } from "./agentGateway/Layers/AgentGatewayCredentials.ts";
import { makeAgentGatewaySessionRegistry } from "./agentGateway/Layers/AgentGatewaySessionRegistry.ts";
import { makeComputerForegroundConsent } from "./agentGateway/computerForegroundConsent.ts";
import { boundedWorkspacePath } from "./agentGateway/computerWorkspacePath.ts";
import { sanitizeDiagnosticValue } from "./agentGateway/diagnosticSanitizer.ts";
import { readMcpJsonBody } from "./agentGateway/httpRoute.ts";
import { makeAgentGatewayInFlightRequestRegistry } from "./agentGateway/inFlightRequestRegistry.ts";
import { callAgentGatewayMcpTool, listAgentGatewayMcpTools } from "./agentGateway/mcpInjection.ts";
import { ensureAgentGatewayStdioProxyScript } from "./agentGateway/stdioProxyScript.ts";
import {
  appendDiagnosticEventGroups,
  groupDiagnosticEvents,
  shapeDiagnosticEventGroups,
  shapeDiagnosticEvents,
  type MutableDiagnosticEventGroup,
} from "./agentGateway/threadDiagnosticSummary.ts";
import { makeThreadDiagnosticPageReaders } from "./agentGateway/threadDiagnosticTools.ts";
import {
  immediateLineageParentIds,
  isThreadWithinCallerReadScope,
  makeThreadReadAuthorizer,
} from "./agentGateway/threadReadScope.ts";
import { makeThreadReadTools } from "./agentGateway/threadReadTools.ts";
import { ResponseBodyTooLargeError } from "./httpResponseBounds.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs = 4_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
      timer.unref();
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function stopChild(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await withTimeout(new Promise<void>((resolve) => child.once("exit", () => resolve()))).catch(
    () => undefined,
  );
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("Wave 16 Agent Gateway hardening and performance", () => {
  it("mcpInjection discards unread error bodies, caps response size, and enforces request deadlines", async () => {
    const connection = { url: "http://127.0.0.1:4123/mcp", bearerToken: "sagw_test_token" };

    // 1. Non-OK response must cancel its unread body stream so sockets are released.
    const cancelSpy = vi.fn(async () => undefined);
    const errorStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("internal server error details"));
      },
      cancel: cancelSpy,
    });
    await expect(
      listAgentGatewayMcpTools({
        connection,
        fetch: async () => new Response(errorStream, { status: 503 }),
      }),
    ).rejects.toThrow("HTTP 503");
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    // 2. Oversized streamed body cancels reader and throws ResponseBodyTooLargeError.
    const largeCancelSpy = vi.fn(async () => undefined);
    const largeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(512).fill(97));
      },
      cancel: largeCancelSpy,
    });
    await expect(
      callAgentGatewayMcpTool({
        connection,
        name: "qooqi_list_threads",
        arguments: {},
        maxResponseBytes: 1_024,
        fetch: async () => new Response(largeStream, { status: 200 }),
      }),
    ).rejects.toBeInstanceOf(ResponseBodyTooLargeError);
    expect(largeCancelSpy).toHaveBeenCalledTimes(1);

    // 3. Hard deadline aborts a hung request even when caller omits signal.
    let observedSignal: AbortSignal | undefined;
    await expect(
      listAgentGatewayMcpTools({
        connection,
        timeoutMs: 30,
        fetch: (_input, init) => {
          observedSignal = init?.signal ?? undefined;
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), {
              once: true,
            });
          });
        },
      }),
    ).rejects.toThrow();
    expect(observedSignal?.aborted).toBe(true);
  });

  it("stdioProxyScript bounds bootstrap/MCP responses and handles burst chunks with clean drain", async () => {
    const stateDir = await makeTempDir("qooqi-wave16-stdio-");
    const scriptPath = await Effect.runPromise(
      ensureAgentGatewayStdioProxyScript(stateDir).pipe(Effect.provide(NodeServices.layer)),
    );

    let mode: "oversize-bootstrap" | "oversize-mcp" | "burst" = "oversize-bootstrap";
    let server: Server | undefined;
    let child: ChildProcessWithoutNullStreams | undefined;

    try {
      server = createServer(async (request, response) => {
        if (request.url === "/mcp/bootstrap") {
          if (mode === "oversize-bootstrap") {
            const huge = JSON.stringify({ bearerToken: "a".repeat(70 * 1024) });
            response.setHeader("Content-Type", "application/json");
            response.setHeader("Content-Length", String(Buffer.byteLength(huge)));
            response.end(huge);
            return;
          }
          response.setHeader("Content-Type", "application/json");
          response.end(JSON.stringify({ bearerToken: "ok-token" }));
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const message = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: string };
        if (mode === "oversize-mcp") {
          response.setHeader("Content-Type", "application/json");
          response.setHeader("Content-Length", String(33 * 1024 * 1024));
          response.writeHead(200);
          response.end();
          return;
        }
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }));
      });
      await new Promise<void>((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(0, "127.0.0.1", () => {
          server!.off("error", reject);
          resolve();
        });
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing server address");
      const url = `http://127.0.0.1:${address.port}/mcp`;

      // Case A: oversized bootstrap response fails cleanly with byte-limit error.
      child = spawn(process.execPath, [scriptPath], {
        env: {
          PATH: process.env.PATH,
          QOOQI_AGENT_GATEWAY_URL: url,
          QOOQI_AGENT_GATEWAY_BOOTSTRAP_TOKEN: "oversize-bootstrap-token",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const bootstrapErr = deferred<Record<string, unknown>>();
      let buf = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) bootstrapErr.resolve(JSON.parse(line) as Record<string, unknown>);
        }
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: "b1", method: "ping" })}\n`);
      const errMsg = await withTimeout(bootstrapErr.promise);
      expect(errMsg).toMatchObject({
        id: "b1",
        error: { code: -32603, message: expect.stringContaining("65536-byte limit") },
      });
      child.stdin.end();
      await withTimeout(new Promise<void>((resolve) => child!.once("exit", () => resolve())));
      child = undefined;

      // Case B: oversized MCP response rejects cleanly without buffering, then burst framing succeeds.
      mode = "oversize-mcp";
      child = spawn(process.execPath, [scriptPath], {
        env: {
          PATH: process.env.PATH,
          QOOQI_AGENT_GATEWAY_URL: url,
          QOOQI_AGENT_GATEWAY_TOKEN: "direct-token",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const received = new Map<string, Record<string, unknown>>();
      const oversizeDone = deferred<Record<string, unknown>>();
      const burstDone = deferred<void>();
      const burstCount = 120;
      let stdoutBuf = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdoutBuf += chunk;
        let start = 0;
        let idx: number;
        while ((idx = stdoutBuf.indexOf("\n", start)) !== -1) {
          const line = stdoutBuf.slice(start, idx).trim();
          start = idx + 1;
          if (!line) continue;
          const parsed = JSON.parse(line) as Record<string, unknown>;
          const id = String(parsed.id);
          if (id === "oversize-1") {
            oversizeDone.resolve(parsed);
          } else {
            received.set(id, parsed);
            if (received.size === burstCount) burstDone.resolve(undefined);
          }
        }
        if (start > 0) stdoutBuf = stdoutBuf.slice(start);
      });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: "oversize-1", method: "ping" })}\n`,
      );
      expect(await withTimeout(oversizeDone.promise)).toMatchObject({
        id: "oversize-1",
        error: { code: -32603, message: expect.stringContaining("limit") },
      });

      mode = "burst";
      let payload = "";
      for (let i = 0; i < burstCount; i += 1) {
        payload += `${JSON.stringify({ jsonrpc: "2.0", id: `p-${i}`, method: "ping" })}\n`;
      }
      child.stdin.write(payload);
      await withTimeout(burstDone.promise);
      expect(received.size).toBe(burstCount);
      child.stdin.end();
      await withTimeout(new Promise<void>((resolve) => child!.once("exit", () => resolve())));
    } finally {
      if (child) await stopChild(child);
      if (server) await closeServer(server);
    }
  });

  it("readMcpJsonBody handles single-chunk, split UTF-8 multi-chunk, invalid, and oversized payloads", async () => {
    const mkReq = (
      chunks: ReadonlyArray<Uint8Array>,
      headers: Record<string, string> = {},
    ): HttpServerRequest.HttpServerRequest =>
      ({
        headers,
        stream: Stream.fromIterable(chunks),
      }) as unknown as HttpServerRequest.HttpServerRequest;

    const single = await Effect.runPromise(
      readMcpJsonBody(mkReq([new TextEncoder().encode('{"jsonrpc":"2.0","id":1}')]), 1024),
    );
    expect(single).toEqual({ kind: "ok", body: { jsonrpc: "2.0", id: 1 } });

    // Split a 4-byte emoji UTF-8 sequence across two chunks.
    const utf8 = Buffer.from(JSON.stringify({ text: "hello 🚀 world" }), "utf8");
    const splitAt = utf8.indexOf(0xf0) + 2;
    const multi = await Effect.runPromise(
      readMcpJsonBody(mkReq([utf8.subarray(0, splitAt), utf8.subarray(splitAt)]), 1024),
    );
    expect(multi).toEqual({ kind: "ok", body: { text: "hello 🚀 world" } });

    const tooLarge = await Effect.runPromise(
      readMcpJsonBody(mkReq([new Uint8Array(600), new Uint8Array(600)]), 1024),
    );
    expect(tooLarge).toEqual({ kind: "too-large" });

    const invalid = await Effect.runPromise(
      readMcpJsonBody(mkReq([new TextEncoder().encode("{bad")]), 1024),
    );
    expect(invalid).toEqual({ kind: "invalid" });
  });

  it("makeAgentGatewayStdioBootstrapRegistry prunes expired tokens, enforces pending cap, and revokes per session", () => {
    let clock = 1_000;
    let seq = 0;
    const activeSessions = new Set(["sess-a", "sess-b"]);
    const registry = makeAgentGatewayStdioBootstrapRegistry({
      sessionIsActive: (token) => activeSessions.has(token),
      now: () => clock,
      randomId: () => String(++seq),
      ttlMs: 100,
      maxPendingTokens: 4,
    });

    const tok1 = registry.issue("sess-a")!;
    const tok2 = registry.issue("sess-a")!;
    clock += 150; // tok1 and tok2 are now expired; next issue must prune them.
    const tok3 = registry.issue("sess-b")!;
    expect(registry.exchange(tok1)).toBeNull();
    expect(registry.exchange(tok2)).toBeNull();
    expect(registry.exchange(tok3)).toBe("sess-b");

    // Pending cap evicts oldest live entry cleanly.
    const live = Array.from({ length: 6 }, () => registry.issue("sess-a")!);
    expect(registry.exchange(live[0]!)).toBeNull();
    expect(registry.exchange(live[1]!)).toBeNull();
    expect(registry.exchange(live[5]!)).toBe("sess-a");

    // Per-session revocation removes only the revoked session's tokens.
    const aLive = registry.issue("sess-a")!;
    const bLive = registry.issue("sess-b")!;
    registry.revokeSession("sess-a");
    expect(registry.exchange(aLive)).toBeNull();
    expect(registry.exchange(bLive)).toBe("sess-b");
  });

  it("makeAgentGatewayInFlightRequestRegistry indexes by session and bounds cancelled turn tombstones", async () => {
    const registry = makeAgentGatewayInFlightRequestRegistry();
    const cancelledIds: string[] = [];

    for (let sessionIndex = 0; sessionIndex < 200; sessionIndex += 1) {
      const sessionKey = `session-${sessionIndex}`;
      registry.register({
        sessionKey,
        turnId: "turn-1",
        requestId: `req-${sessionIndex}-a`,
        cancel: async () => {
          cancelledIds.push(`${sessionKey}:a`);
        },
      });
      registry.register({
        sessionKey,
        turnId: "turn-2",
        requestId: `req-${sessionIndex}-b`,
        cancel: async () => {
          cancelledIds.push(`${sessionKey}:b`);
        },
      });
    }

    const result = registry.cancelTurn("session-137", "turn-1");
    await result.settled;
    expect(result.count).toBe(1);
    expect(cancelledIds).toEqual(["session-137:a"]);

    // Racing registration on the cancelled turn is cancelled immediately, even if cancel throws sync.
    let racingCancelAttempted = false;
    registry.register({
      sessionKey: "session-137",
      turnId: "turn-1",
      requestId: "req-late",
      cancel: () => {
        racingCancelAttempted = true;
        throw new Error("sync boom");
      },
    });
    expect(racingCancelAttempted).toBe(true);

    // Repeated turn cancellations across many turns evict oldest tombstones past the per-session cap.
    for (let turn = 0; turn < 600; turn += 1) {
      registry.cancelTurn("session-cap", `turn-${turn}`);
    }
    let oldTurnCancelled = false;
    const unregisterOld = registry.register({
      sessionKey: "session-cap",
      turnId: "turn-0",
      requestId: "req-old",
      cancel: async () => {
        oldTurnCancelled = true;
      },
    });
    expect(oldTurnCancelled).toBe(false);
    unregisterOld();

    let recentTurnCancelled = false;
    registry.register({
      sessionKey: "session-cap",
      turnId: "turn-599",
      requestId: "req-recent",
      cancel: async () => {
        recentTurnCancelled = true;
      },
    });
    expect(recentTurnCancelled).toBe(true);
  });

  it("AgentGatewaySessionRegistry indexes by thread and avoids per-verify cloning on disabled threads", () => {
    let id = 0;
    const registry = makeAgentGatewaySessionRegistry({ randomId: () => String(++id) });
    const t1 = ThreadId.makeUnsafe("thread-1");
    const t2 = ThreadId.makeUnsafe("thread-2");
    const s1 = registry.issue(t1, "codex", {
      additionalCapabilities: ["computer:control"],
    });
    const s2 = registry.issue(t1, "claudeAgent");
    const s3 = registry.issue(t2, "codex", {
      additionalCapabilities: ["computer:control"],
    });

    expect(registry.computerControlProvisioned?.(t1, "codex")).toBe(true);
    expect(registry.computerControlProvisioned?.(t1, "claudeAgent")).toBe(false);

    registry.setComputerControlEnabled?.(t1, false);
    expect(registry.computerControlProvisioned?.(t1, "codex")).toBe(false);
    expect(registry.computerControlProvisioned?.(t2, "codex")).toBe(true);

    // Repeated verify calls on a disabled thread must reuse the stripped identity reference.
    const v1 = registry.verify(s1.token);
    const v2 = registry.verify(s1.token);
    expect(v1).not.toBeNull();
    expect(v1).toBe(v2);
    expect(v1?.capabilities.has("computer:control")).toBe(false);

    registry.retireWriteAuthority(s2.token, "turn-retired-1");
    expect(registry.listRetiredWriteAuthorities("thread-1")).toHaveLength(1);
    expect(registry.listRetiredWriteAuthorities("thread-2")).toHaveLength(0);

    registry.revoke(s1.token);
    registry.revoke(s2.token);
    registry.revoke(s3.token);
    expect(registry.listRetiredWriteAuthorities("thread-1")).toEqual([]);
  });

  it("makeComputerForegroundConsent bounds cardGrantFrontiers to 512 threads via LRU eviction", async () => {
    const grantedThreads = new Set<string>();
    const consent = makeComputerForegroundConsent({
      gate: {
        hasForegroundGrant: (threadId) => grantedThreads.has(threadId),
        requestForegroundTask: async ({ threadId }) => {
          grantedThreads.add(threadId);
          return "accept";
        },
      },
      loadMessages: async () => [],
      knownAppNames: () => [],
      publish: () => async () => undefined,
    });

    const mkContext = (threadId: string) =>
      ({
        callerThreadId: threadId,
        callerTurnId: "turn-1",
        assertCallerTurnActive: () => Effect.void,
      }) as unknown as Parameters<typeof consent.resolveForegroundAuthorization>[0];

    const controller = new AbortController();
    for (let index = 0; index < 520; index += 1) {
      const threadId = `thread-fg-${index}`;
      const outcome = await consent.requestForegroundConsent(
        "computer_click",
        {},
        mkContext(threadId),
        controller.signal,
      );
      expect(outcome).toBe("authorized");
    }

    // Oldest thread's frontier was evicted; newest thread's frontier remains intact.
    expect(
      (await consent.resolveForegroundAuthorization(mkContext("thread-fg-0")))
        .userRequestedVisibleUse,
    ).toBe(false);
    expect(
      (await consent.resolveForegroundAuthorization(mkContext("thread-fg-519")))
        .userRequestedVisibleUse,
    ).toBe(true);
  });

  it("qooqi_read_thread_events coalesces incrementally across 250-event chunks identically to single-pass grouping", async () => {
    // 1,200 newest-first events with runs crossing 250-event chunk boundaries.
    const totalEvents = 1_200;
    const allEventsNewestFirst: OrchestrationEvent[] = [];
    for (let i = 0; i < totalEvents; i += 1) {
      const sequence = totalEvents - i;
      const bucket = Math.floor(i / 40);
      const isMessage = bucket % 3 !== 2;
      allEventsNewestFirst.push({
        sequence,
        eventId: EventId.makeUnsafe(`evt-${sequence}`),
        type: isMessage ? "thread.message-sent" : "thread.turn-completed",
        occurredAt: "2026-12-20T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        payload: isMessage
          ? {
              message: {
                messageId: MessageId.makeUnsafe(`msg-${bucket}`),
                role: "assistant",
                text: `chunk-${sequence}`,
                isStreaming: true,
              },
            }
          : { turnId: `turn-${bucket}`, state: "completed" },
      } as unknown as OrchestrationEvent);
    }

    // Verify incremental append matches single-shot groupDiagnosticEvents & shapeDiagnosticEvents.
    const incremental: MutableDiagnosticEventGroup[] = [];
    for (let offset = 0; offset < allEventsNewestFirst.length; offset += 250) {
      appendDiagnosticEventGroups(incremental, allEventsNewestFirst.slice(offset, offset + 250));
    }
    expect(
      incremental.map(({ event, coalescedEventCount, oldestSequence }) => ({
        sequence: event.sequence,
        coalescedEventCount,
        oldestSequence,
      })),
    ).toEqual(
      groupDiagnosticEvents(allEventsNewestFirst).map(
        ({ event, coalescedEventCount, oldestSequence }) => ({
          sequence: event.sequence,
          coalescedEventCount,
          oldestSequence,
        }),
      ),
    );
    expect(shapeDiagnosticEventGroups(incremental, "summary")).toEqual(
      shapeDiagnosticEvents(allEventsNewestFirst, "summary"),
    );

    // End-to-end check through qooqi_read_thread_events handler.
    const { readEvents } = makeThreadDiagnosticPageReaders({
      eventStore: {
        getThreadHighWaterSequence: () => Effect.succeed(totalEvents),
        readThreadEvents: ({
          throughSequenceInclusive,
          beforeSequenceExclusive,
          limit,
        }: {
          readonly throughSequenceInclusive: number;
          readonly beforeSequenceExclusive?: number;
          readonly limit: number;
        }) =>
          Effect.succeed(
            allEventsNewestFirst
              .filter(
                (event) =>
                  event.sequence <= throughSequenceInclusive &&
                  (beforeSequenceExclusive === undefined ||
                    event.sequence < beforeSequenceExclusive),
              )
              .slice(0, limit),
          ),
      } as unknown as Parameters<typeof makeThreadDiagnosticPageReaders>[0]["eventStore"],
      providerRuntimeEvents: {} as Parameters<
        typeof makeThreadDiagnosticPageReaders
      >[0]["providerRuntimeEvents"],
      requireThreadShell: () =>
        Effect.succeed({ id: ThreadId.makeUnsafe("thread-diag") } as OrchestrationThreadShell),
    });

    const limit = 12;
    const response = await Effect.runPromise(
      readEvents.handler({ threadId: "thread-diag", limit, payloadMode: "summary" }),
    );
    expect(response.isError).toBeUndefined();
    const firstPart = response.content[0];
    expect(firstPart?.type).toBe("text");
    const parsed = JSON.parse(firstPart?.type === "text" ? firstPart.text : "{}") as {
      events: unknown[];
      coverage: { pageHasOlder: boolean };
      nextCursor?: string;
    };
    const expectedFull = shapeDiagnosticEvents(allEventsNewestFirst, "summary");
    expect(parsed.events).toEqual(expectedFull.slice(-limit));
    expect(parsed.coverage.pageHasOlder).toBe(true);
    expect(parsed.nextCursor).toBeTypeOf("string");
  });

  it("threadReadScope reverse-BFS descendant index matches isThreadWithinCallerReadScope at depths 31/32/33 and cycles", async () => {
    const mkShell = (
      id: string,
      projectId: string,
      links: {
        parentThreadId?: string | null;
        sourceThreadId?: string | null;
        forkSourceThreadId?: string | null;
        sidechatSourceThreadId?: string | null;
      } = {},
    ): OrchestrationThreadShell =>
      ({
        id: ThreadId.makeUnsafe(id),
        projectId: ProjectId.makeUnsafe(projectId),
        parentThreadId: links.parentThreadId ? ThreadId.makeUnsafe(links.parentThreadId) : null,
        sourceThreadId: links.sourceThreadId ? ThreadId.makeUnsafe(links.sourceThreadId) : null,
        forkSourceThreadId: links.forkSourceThreadId
          ? ThreadId.makeUnsafe(links.forkSourceThreadId)
          : null,
        sidechatSourceThreadId: links.sidechatSourceThreadId
          ? ThreadId.makeUnsafe(links.sidechatSourceThreadId)
          : null,
      }) as unknown as OrchestrationThreadShell;

    const shells: OrchestrationThreadShell[] = [];
    shells.push(mkShell("caller", "proj-caller"));
    // Deep descendant chain reaching exact MAX_LINEAGE_DEPTH (32) and beyond (33, 34).
    let prev = "caller";
    for (let depth = 1; depth <= 34; depth += 1) {
      const id = `desc-${depth}`;
      shells.push(
        mkShell(
          id,
          `proj-desc-${depth}`,
          depth % 2 === 0 ? { forkSourceThreadId: prev } : { parentThreadId: prev },
        ),
      );
      prev = id;
    }
    // Deep ancestor chain + cycle + sibling + 1,000 unrelated cross-project threads.
    shells.push(mkShell("anc-1", "proj-anc-1", { sidechatSourceThreadId: "anc-2" }));
    shells.push(mkShell("anc-2", "proj-anc-2", { parentThreadId: "anc-1" }));
    shells[0] = mkShell("caller", "proj-caller", {
      parentThreadId: "anc-1",
      sourceThreadId: "anc-1", // duplicate link must deduplicate
      forkSourceThreadId: "caller", // self link must be ignored
    });
    shells.push(mkShell("sibling", "proj-sib", { sourceThreadId: "anc-1" }));
    for (let i = 0; i < 1_000; i += 1) {
      shells.push(
        mkShell(`unrelated-${i}`, `proj-other-${i}`, {
          parentThreadId: i > 0 ? `unrelated-${i - 1}` : null,
        }),
      );
    }

    expect(immediateLineageParentIds(shells[0]!)).toEqual(["anc-1"]);

    const byId = new Map(shells.map((shell) => [shell.id as string, shell]));
    const caller = byId.get("caller")!;
    const authorizer = makeThreadReadAuthorizer({
      snapshotQuery: {
        getThreadShellById: (id) => Effect.succeed(Option.fromNullishOr(byId.get(id as string))),
      },
      projectAgentService: {
        resolvePrincipalForThread: (threadId) =>
          Effect.succeed({ kind: "unmanaged" as const, threadId, projectId: caller.projectId }),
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
    const visibleIds = visible.map((shell) => shell.id as string);
    expect(visibleIds).toEqual(expected.map((shell) => shell.id as string));
    expect(visibleIds).toContain("desc-31");
    expect(visibleIds).toContain("desc-32");
    expect(visibleIds).not.toContain("desc-33");
    expect(visibleIds).not.toContain("unrelated-500");
  });

  it("sanitizeDiagnosticValue caps wide objects early without polluting prototypes", () => {
    const wide: Record<string, unknown> = {};
    for (let i = 0; i < 2_000; i += 1) {
      wide[`k${i}`] = i;
    }
    const sanitized = sanitizeDiagnosticValue(wide) as Record<string, unknown>;
    expect(Object.keys(sanitized)).toHaveLength(50);
    expect(sanitized.k0).toBe(0);
    expect(sanitized.k49).toBe(49);

    const withProto = JSON.parse('{"__proto__":{"polluted":true},"apiKey":"secret","ok":1}');
    const safeProto = sanitizeDiagnosticValue(withProto) as Record<string, unknown>;
    expect(Object.hasOwn(safeProto, "__proto__")).toBe(true);
    expect(safeProto.apiKey).toBe("[redacted]");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("boundedWorkspacePath supports root workspace paths and rejects escapes", async () => {
    const root = await makeTempDir("qooqi-wave16-ws-");
    const canonicalRoot = await fs.realpath(root);
    const insideFile = path.join(canonicalRoot, "ok.txt");
    await fs.writeFile(insideFile, "hi", "utf8");
    expect(await boundedWorkspacePath(insideFile, canonicalRoot, "file")).toBe(insideFile);

    // POSIX root workspace containment check must not double-slash "//".
    if (path.sep === "/") {
      expect(await boundedWorkspacePath(insideFile, "/", "file")).toBe(insideFile);
    }

    const outsideRoot = await makeTempDir("qooqi-wave16-out-");
    const outsideFile = path.join(outsideRoot, "secret.txt");
    await fs.writeFile(outsideFile, "nope", "utf8");
    const linkPath = path.join(canonicalRoot, "escape.txt");
    await fs.symlink(outsideFile, linkPath);
    await expect(boundedWorkspacePath(linkPath, canonicalRoot, "file")).rejects.toThrow(
      "resolves outside",
    );
  });

  it("qooqi_list_threads fuses filters in one pass and keeps deterministic descending updatedAt order", async () => {
    const mkThread = (
      id: string,
      updatedAt: string,
      overrides: Partial<OrchestrationThreadShell> = {},
    ): OrchestrationThreadShell =>
      ({
        id: ThreadId.makeUnsafe(id),
        projectId: ProjectId.makeUnsafe("proj-1"),
        title: `Task ${id}`,
        modelSelection: { provider: "codex", model: "gpt-5" },
        session: null,
        latestTurn: null,
        parentThreadId: null,
        creationSource: null,
        envMode: "local",
        branch: null,
        worktreePath: null,
        archivedAt: null,
        updatedAt,
        createdAt: updatedAt,
        ...overrides,
      }) as unknown as OrchestrationThreadShell;

    const threads: OrchestrationThreadShell[] = [
      mkThread("t-tie-a", "2026-12-20T10:00:00.000Z"),
      mkThread("t-tie-b", "2026-12-20T10:00:00.000Z"),
      mkThread("t-newer", "2026-12-20T11:00:00.000Z"),
      mkThread("t-archived", "2026-12-20T12:00:00.000Z", {
        archivedAt: "2026-12-20T12:00:00.000Z",
      }),
      mkThread("t-other-proj", "2026-12-20T12:00:00.000Z", {
        projectId: ProjectId.makeUnsafe("proj-2"),
      }),
    ];

    const tools = makeThreadReadTools({
      snapshotQuery: {
        getShellSnapshot: () => Effect.succeed({ projects: [], threads }),
      } as unknown as Parameters<typeof makeThreadReadTools>[0]["snapshotQuery"],
      projectionTurns: {} as Parameters<typeof makeThreadReadTools>[0]["projectionTurns"],
      providerDiscovery: {} as Parameters<typeof makeThreadReadTools>[0]["providerDiscovery"],
      loadProviderAvailabilities: Effect.succeed(new Map()),
      workspacePaths: {} as Parameters<typeof makeThreadReadTools>[0]["workspacePaths"],
      requireThreadShell: () => Effect.succeed(threads[0]!),
    });
    const listThreads = tools.find((tool) => tool.definition.name === "qooqi_list_threads")!;
    const result = await Effect.runPromise(
      listThreads.handler({ projectId: "proj-1", titleContains: "task" }, {
        callerThreadId: "t-tie-a",
      } as unknown as Parameters<typeof listThreads.handler>[1]),
    );
    expect(result.isError).toBeUndefined();
    const first = result.content[0];
    const body = JSON.parse(first?.type === "text" ? first.text : "{}") as {
      threads: Array<{ threadId: string }>;
      totalMatching: number;
    };
    expect(body.totalMatching).toBe(3);
    expect(body.threads.map((item) => item.threadId)).toEqual(["t-newer", "t-tie-a", "t-tie-b"]);
  });
});
