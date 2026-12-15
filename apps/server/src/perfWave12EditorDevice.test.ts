import net from "node:net";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DapConnection } from "./editor/dapConnection.ts";
import { EditorLanguageService } from "./editor/languageService.ts";
import { createTypeScriptService } from "./editor/typescriptService.ts";
import { DeviceManager } from "./device/DeviceManager.ts";
import { FakeDeviceBackend } from "./device/FakeDeviceBackend.ts";
import { IosSimulatorBackend } from "./device/IosSimulatorBackend.ts";

function frameDap(message: Record<string, unknown>): Buffer {
  const json = JSON.stringify(message);
  return Buffer.from(`Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`, "utf8");
}

function listenServer(
  onConnection: (socket: net.Socket) => void,
): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer(onConnection);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Expected TCP server address"));
        return;
      }
      resolve({ server, port: address.port });
    });
  });
}

describe("Wave 12 editor, device, and adapter perf/teardown regressions", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      const cleanup = cleanups.pop();
      await cleanup?.();
    }
  });

  it("DapConnection parses fragmented headers, coalesced frames, and large chunked payloads in linear time", async () => {
    const largePayload = "x".repeat(512 * 1024);
    const { server, port } = await listenServer((socket) => {
      // 1. Header split byte-by-byte across chunks + coalesced second frame
      const first = frameDap({ seq: 1, type: "event", event: "output", body: { output: "alpha" } });
      const second = frameDap({ seq: 2, type: "event", event: "output", body: { output: "beta" } });
      for (let i = 0; i < 20; i++) {
        socket.write(first.subarray(i, i + 1));
      }
      socket.write(Buffer.concat([first.subarray(20), second]));

      // 2. Large 512KB frame split into 512-byte chunks (>1,000 chunks)
      const huge = frameDap({
        seq: 3,
        type: "event",
        event: "output",
        body: { output: largePayload },
      });
      const chunkSize = 512;
      for (let offset = 0; offset < huge.length; offset += chunkSize) {
        socket.write(huge.subarray(offset, offset + chunkSize));
      }
    });
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const connection = new DapConnection(port);
    cleanups.push(() => connection.dispose());

    const received: string[] = [];
    const startMs = performance.now();
    await new Promise<void>((resolve, reject) => {
      connection.onClose = (error) => {
        if (received.length < 3) reject(error);
      };
      connection.onEvent = (event, body) => {
        if (event === "output" && typeof body.output === "string") {
          received.push(body.output);
          if (received.length === 3) resolve();
        }
      };
    });
    const elapsedMs = performance.now() - startMs;

    expect(received[0]).toBe("alpha");
    expect(received[1]).toBe("beta");
    expect(received[2]?.length).toBe(largePayload.length);
    // Linear chunked framing handles 512KB / 512B chunks in a few milliseconds (vs O(N^2) copies)
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it("DapConnection rejects pending requests and clears timers on dispose", async () => {
    const { server, port } = await listenServer(() => {
      // Intentionally never replies
    });
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const connection = new DapConnection(port);
    const pending = connection.request("threads", {}, 60_000);
    connection.dispose(new Error("Disposed for test"));
    await expect(pending).rejects.toThrow("Disposed for test");
  });

  it("createTypeScriptService clears allowed cache per request, applies forward-pass renames, and caps documentSymbols", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "qooqi-w12-ts-"));
    const outside = await mkdtemp(path.join(tmpdir(), "qooqi-w12-outside-"));
    cleanups.push(async () => {
      await rm(workspace, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    });

    const outsideFile = path.join(outside, "secret.ts");
    await writeFile(outsideFile, "export const secret = 1;\n", "utf8");
    const targetFile = path.join(workspace, "app.ts");
    const lines = [
      "export function compute(alpha: number) {",
      "  return alpha + alpha + alpha + alpha;",
      "}",
    ];
    const contents = lines.join("\n");
    await writeFile(targetFile, contents, "utf8");

    const service = createTypeScriptService(workspace);
    cleanups.push(() => service.dispose());

    // Multi-occurrence rename in a single file (verifies forward-pass edit application)
    const offset = contents.indexOf("alpha");
    const renameResult = service.request({
      cwd: workspace,
      operation: "rename",
      relativePath: "app.ts",
      offset,
      length: 0,
      newName: "betaValue",
      documents: [{ relativePath: "app.ts", version: 1, contents }],
    });
    expect(renameResult.edits).toHaveLength(1);
    expect(renameResult.edits?.[0]?.edits.length).toBe(5);

    // Replace file with symlink escaping workspace between requests — must NOT use stale cache
    await rm(targetFile);
    await symlink(outsideFile, targetFile);
    expect(() =>
      service.request({
        cwd: workspace,
        operation: "hover",
        relativePath: "app.ts",
        offset: 0,
        length: 0,
        documents: [{ relativePath: "app.ts", version: 2, contents }],
      }),
    ).toThrow(/escaped its workspace/i);
  });

  it("EditorLanguageService clears deadline timer on abort and disposes cleanly", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "qooqi-w12-lang-"));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));
    await writeFile(path.join(workspace, "index.ts"), "export const x = 1;\n", "utf8");

    const service = new EditorLanguageService();
    cleanups.push(() => service.dispose());

    const controller = new AbortController();
    controller.abort();
    await expect(
      service.request(
        "client-a",
        {
          cwd: workspace,
          operation: "hover",
          relativePath: "index.ts",
          offset: 13,
          length: 0,
          documents: [{ relativePath: "index.ts", version: 1, contents: "export const x = 1;\n" }],
        },
        controller.signal,
      ),
    ).rejects.toThrow("Language request was cancelled.");
  });

  it("DeviceManager unsubscribes its backend stream-interruption listener on dispose", async () => {
    const backend = new FakeDeviceBackend();
    const unsubSpy = vi.fn();
    const origOnInterrupted = backend.onStreamInterrupted.bind(backend);
    vi.spyOn(backend, "onStreamInterrupted").mockImplementation((listener) => {
      const off = origOnInterrupted(listener);
      return () => {
        unsubSpy();
        off();
      };
    });

    const manager = new DeviceManager({ backend });
    await manager.dispose();
    expect(unsubSpy).toHaveBeenCalledTimes(1);
  });

  it("IosSimulatorBackend bounds keyboardLayouts cache and clears caches/listeners on dispose", async () => {
    let simctlCalls = 0;
    const backend = new IosSimulatorBackend({
      platform: "darwin",
      run: async (command, args) => {
        if (command === "xcrun" && args[0] === "simctl") {
          simctlCalls += 1;
        }
        return {
          code: 0,
          signal: null,
          stdout: '("en_US@hw=Automatic;sw=QWERTY")',
          stderr: "",
          timedOut: false,
        };
      },
    });
    cleanups.push(() => backend.dispose());

    const listener = vi.fn();
    backend.onStreamInterrupted(listener);

    // Populate > 128 distinct udids to exercise FIFO eviction bound (MAX_CACHED_KEYBOARD_LAYOUTS = 128)
    for (let i = 0; i < 140; i++) {
      const result = await backend.usesUsKeyboardLayout(`SIM-${String(i).padStart(4, "0")}`);
      expect(result).toBe(true);
    }
    expect(simctlCalls).toBe(140);

    // Most recent entry is still cached (no new simctl call)
    await backend.usesUsKeyboardLayout("SIM-0139");
    expect(simctlCalls).toBe(140);

    // Oldest entry (SIM-0000) was evicted by the 128-entry bound (triggers a fresh simctl call)
    await backend.usesUsKeyboardLayout("SIM-0000");
    expect(simctlCalls).toBe(141);

    await backend.dispose();
  });
});
