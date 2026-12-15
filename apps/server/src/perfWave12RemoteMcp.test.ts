import type { EnvironmentId } from "@qooqi/contracts";
import { EventEmitter } from "node:events";
import * as FS from "node:fs/promises";
import type http from "node:http";
import * as Net from "node:net";
import * as OS from "node:os";
import * as Path from "node:path";
import { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

import {
  BrowserHostRpcError,
  callBrowserHostTool,
} from "./browserAutomation/browserHostRpcClient.ts";
import { RemoteResourcePool } from "./hostConnections/resourcePool.ts";
import { ensureLocalSshRuntime } from "./hostConnections/sshRuntime.ts";
import { SseJsonRpcCollector } from "./mcpConnectors/proxy.ts";
import { McpConnectorRuntime } from "./mcpConnectors/runtime.ts";
import { StdioConnectorSessions } from "./mcpConnectors/stdio.ts";
import { RemoteConnectionGateway } from "./remoteSessions/gateway.ts";
import { RemoteSessionRegistry } from "./remoteSessions/sessionRegistry.ts";

const IS_LITTLE_ENDIAN = OS.endianness() === "LE";

function encodeBrowserFrame(message: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.allocUnsafe(4);
  if (IS_LITTLE_ENDIAN) header.writeUInt32LE(payload.byteLength, 0);
  else header.writeUInt32BE(payload.byteLength, 0);
  return Buffer.concat([header, payload]);
}

function readBrowserFrameLength(buffer: Buffer): number {
  return IS_LITTLE_ENDIAN ? buffer.readUInt32LE(0) : buffer.readUInt32BE(0);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Wave 12 Remote/MCP/Hosts performance, bounds & teardown", () => {
  it("BrowserHostRpcConnection decodes multi-megabyte chunked frames in O(N) without O(N^2) Buffer.concat", async () => {
    const tmpDir = await FS.mkdtemp(Path.join(OS.tmpdir(), "qooqi-w12-browser-rpc-"));
    const pipePath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\qooqi-w12-browser-${process.pid}-${Date.now()}`
        : Path.join(tmpDir, "host.sock");
    const largeImage = "A".repeat(4 * 1024 * 1024);

    const server = Net.createServer((socket) => {
      let incoming = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        incoming = Buffer.concat([incoming, chunk]);
        while (incoming.byteLength >= 4) {
          const length = readBrowserFrameLength(incoming);
          if (incoming.byteLength < 4 + length) break;
          const req = JSON.parse(incoming.subarray(4, 4 + length).toString("utf8")) as {
            id: number;
            method: string;
          };
          incoming = incoming.subarray(4 + length);
          if (req.method === "getInfo") {
            // Split the 4-byte header itself across two tiny writes to verify partial-header assembly.
            const frame = encodeBrowserFrame({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                type: "qooqi-browser-host",
                metadata: { protocolVersion: 1, sessionId: "sess-w12", methods: ["executeTool"] },
              },
            });
            socket.write(frame.subarray(0, 2));
            socket.write(frame.subarray(2));
          } else if (req.method === "executeTool") {
            const frame = encodeBrowserFrame({
              jsonrpc: "2.0",
              id: req.id,
              result: { ok: true, payload: largeImage },
            });
            const chunkSize = 16 * 1024;
            for (let offset = 0; offset < frame.byteLength; offset += chunkSize) {
              socket.write(frame.subarray(offset, Math.min(frame.byteLength, offset + chunkSize)));
            }
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(pipePath, resolve));
    try {
      const start = performance.now();
      const result = (await callBrowserHostTool({
        pipePath,
        capability: "c".repeat(40),
        sessionKey: "sess-w12",
        provider: "codex",
        threadId: "thread-w12" as never,
        name: "browser_screenshot" as never,
        arguments: {},
        timeoutMs: 10_000,
      })) as { ok: boolean; payload: string };
      const elapsedMs = performance.now() - start;

      expect(result.ok).toBe(true);
      expect(result.payload.length).toBe(largeImage.length);
      expect(elapsedMs).toBeLessThan(3_000);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await FS.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("BrowserHostRpcConnection rejects oversize requests without leaking abort listeners or timers", async () => {
    const tmpDir = await FS.mkdtemp(Path.join(OS.tmpdir(), "qooqi-w12-browser-oversize-"));
    const pipePath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\qooqi-w12-oversize-${process.pid}-${Date.now()}`
        : Path.join(tmpDir, "host.sock");

    const server = Net.createServer((socket) => {
      let incoming = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        incoming = Buffer.concat([incoming, chunk]);
        while (incoming.byteLength >= 4) {
          const length = readBrowserFrameLength(incoming);
          if (incoming.byteLength < 4 + length) break;
          const req = JSON.parse(incoming.subarray(4, 4 + length).toString("utf8")) as {
            id: number;
            method: string;
          };
          incoming = incoming.subarray(4 + length);
          if (req.method === "getInfo") {
            socket.write(
              encodeBrowserFrame({
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  type: "qooqi-browser-host",
                  metadata: { protocolVersion: 1, sessionId: "sess-ov", methods: ["executeTool"] },
                },
              }),
            );
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(pipePath, resolve));
    const controller = new AbortController();
    const addSpy = vi.spyOn(controller.signal, "addEventListener");
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    try {
      await expect(
        callBrowserHostTool({
          pipePath,
          capability: "d".repeat(40),
          sessionKey: "sess-ov",
          provider: "codex",
          threadId: "thread-ov" as never,
          name: "browser_screenshot" as never,
          arguments: { blob: "X".repeat(13 * 1024 * 1024) },
          timeoutMs: 10_000,
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: BrowserHostRpcError.name, kind: "malformed" });

      expect(removeSpy.mock.calls.length).toBe(addSpy.mock.calls.length);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await FS.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("SseJsonRpcCollector scans large chunked SSE events in linear time with exact parity", () => {
    const encoder = new TextEncoder();
    const collector = new SseJsonRpcCollector(["1"]);
    const bigText = "z".repeat(4 * 1024 * 1024);
    const event = `data: {"jsonrpc":"2.0","id":1,"result":{"text":"${bigText}"}}\n\n`;
    const bytes = encoder.encode(event);
    const chunkSize = 16 * 1024;

    const start = performance.now();
    let complete = false;
    for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
      complete = collector.push(
        bytes.subarray(offset, Math.min(bytes.byteLength, offset + chunkSize)),
      );
    }
    const elapsedMs = performance.now() - start;

    expect(complete).toBe(true);
    expect(collector.responses()).toEqual([{ jsonrpc: "2.0", id: 1, result: { text: bigText } }]);
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it("McpConnectorRuntime bounds resolved proposals and avoids redundant publish on idle refresh", async () => {
    let saved: string | null = null;
    let publishCount = 0;
    let now = 1_000_000;
    const runtime = new McpConnectorRuntime({
      load: async () => saved,
      save: async (doc) => {
        saved = doc;
      },
      publish: () => {
        publishCount += 1;
      },
      redirectUrl: () => "http://127.0.0.1/oauth/mcp/callback",
      clientVersion: "1.0.0",
      logWarning: () => {},
      now: () => now,
    });
    await runtime.init();
    const publishesAfterInit = publishCount;

    now += 20_000;
    await runtime.refreshLocalStatus();
    expect(publishCount).toBe(publishesAfterInit);

    for (let i = 0; i < 120; i += 1) {
      const proposal = await runtime.proposeAdd(
        { name: `Proposal ${i}`, url: `https://mcp-${i}.example.com/mcp` },
        "thread-proposals",
      );
      await runtime.resolveProposal({
        proposalId: proposal.proposalId,
        resolution: "dismissed",
      });
    }

    const proposals = runtime.listProposals();
    expect(proposals.length).toBeLessThanOrEqual(100);
    expect(proposals.every((item) => item.state === "dismissed")).toBe(true);
    // Most recent proposals are preserved.
    expect(proposals.at(-1)?.connector.name).toBe("Proposal 119");

    await runtime.dispose();
  });

  it("RemoteResourcePool.close cancels queued acquire waiters immediately", async () => {
    let releaseFirst: (() => void) | undefined;
    let releaseSecond: (() => void) | undefined;
    let authCalls = 0;

    const pool = new RemoteResourcePool({
      channel: {
        environmentId: "env-pool-w12",
        expiresAtSeconds: Math.floor(Date.now() / 1_000) + 3_600,
        open: async () =>
          new Duplex({
            read() {},
            write(_c, _e, cb) {
              cb();
            },
          }),
        authorize: () => {
          authCalls += 1;
          return new Promise<Record<string, string>>((resolve) => {
            if (authCalls === 1) releaseFirst = () => resolve({ authorization: "Bearer a" });
            else releaseSecond = () => resolve({ authorization: "Bearer b" });
          });
        },
      },
    });

    const makeFakeReq = () =>
      ({
        method: "GET",
        headers: {},
        once: vi.fn(),
        on: vi.fn(),
      }) as unknown as http.IncomingMessage;

    const makeFakeRes = () => {
      const res = new EventEmitter() as EventEmitter & {
        destroyed: boolean;
        destroy: () => void;
      };
      res.destroyed = false;
      res.destroy = () => {
        res.destroyed = true;
        // Deliberately do NOT emit "close" to prove pool.close() cancels waiters directly.
      };
      return res as unknown as http.ServerResponse;
    };

    const ref = {
      environmentId: "env-pool-w12" as EnvironmentId,
      resource: { kind: "attachment" as const, attachmentId: "att-1" },
    };

    const p1 = pool.forward(makeFakeReq(), makeFakeRes(), ref);
    const p2 = pool.forward(makeFakeReq(), makeFakeRes(), ref);
    // Third request is queued in #waiting because max concurrent transfers = 2.
    const p3 = pool.forward(makeFakeReq(), makeFakeRes(), ref);
    await new Promise<void>((resolve) => setImmediate(resolve));

    pool.close();
    releaseFirst?.();
    releaseSecond?.();

    await expect(p3).rejects.toThrow("Remote resource queue cancelled");
    await expect(p1).rejects.toThrow();
    await expect(p2).rejects.toThrow();
  });

  it("ensureLocalSshRuntime cancels response body stream on non-OK HTTP responses", async () => {
    const cancel = vi.fn(async () => undefined);
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false,
      status: 404,
      body: { cancel } as unknown as ReadableStream<Uint8Array>,
    } as Response);

    const tmpDir = await FS.mkdtemp(Path.join(OS.tmpdir(), "qooqi-w12-ssh-rt-"));
    try {
      await expect(
        ensureLocalSshRuntime({
          stateDir: tmpDir,
          version: "1.2.3",
          arch: "arm64",
          platform: "darwin",
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(/no published runtime/i);
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      await FS.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("RemoteConnectionGateway detaches handshake message listener on socket close", async () => {
    const sessions = new RemoteSessionRegistry();
    const gateway = new RemoteConnectionGateway({
      mintService: { mint: vi.fn() } as never,
      identity: {} as never,
      environmentId: "env-gw-w12",
      keyGeneration: 1,
      authorizeDevice: async () => undefined,
      sessions,
      bridgeToLocal: async () => undefined,
    });

    const fakeSocket = new EventEmitter() as EventEmitter & {
      readyState: number;
      close: () => void;
      send: () => void;
    };
    fakeSocket.readyState = WebSocket.OPEN;
    fakeSocket.close = vi.fn();
    fakeSocket.send = vi.fn();

    await gateway.accept(fakeSocket as never, "direct");
    expect(fakeSocket.listenerCount("message")).toBe(1);

    fakeSocket.emit("close");
    expect(fakeSocket.listenerCount("message")).toBe(0);
  });

  it("StdioConnectorSessions exposes clean teardown on dispose", async () => {
    const sessions = new StdioConnectorSessions(
      () => true,
      async () => undefined,
    );
    await expect(sessions.dispose()).resolves.toBeUndefined();
  });
});
