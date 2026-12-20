import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { PassThrough } from "node:stream";
import { WS_PROTOCOL_EPOCH, WsCompatibilityError, type DeviceUiNode } from "@qooqi/contracts";
import { MCP_CONNECTOR_CATALOG } from "@qooqi/shared/mcpConnectors";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DeviceManager } from "./device/DeviceManager.ts";
import { FakeDeviceBackend } from "./device/FakeDeviceBackend.ts";
import { IosSimulatorBackend, normalizeUiNode } from "./device/IosSimulatorBackend.ts";
import { makeBootOwnershipStore } from "./device/bootOwnership.ts";
import { decodeDeviceFrameClientMessage } from "./device/deviceFrameRoute.ts";
import { readCrashReports } from "./device/deviceLogs.ts";
import { readDeviceTypeCatalogue } from "./device/deviceTypeCatalogue.ts";
import { findFocusedNode, formatUiSnapshot, uiFingerprint } from "./device/deviceUiSnapshot.ts";
import { deviceKeyboardTop } from "./device/uiTreeTargeting.ts";
import { ensureDebugAdapter } from "./editor/debugAdapterInstaller.ts";
import { EditorDebugService } from "./editor/debugService.ts";
import { createTypeScriptService } from "./editor/typescriptService.ts";
import { classifyConnectionFailure, RemoteHostTrustError } from "./hostConnections/failure.ts";
import {
  readSshHostRecord,
  writeSshHostRecord,
  type SshHostRecord,
} from "./hostConnections/sshHostRecords.ts";
import { ensureLocalSshRuntime } from "./hostConnections/sshRuntime.ts";
import { sshRouteFile } from "./hostConnections/sshTransport.ts";
import { McpConnectorCatalogClient } from "./mcpConnectors/McpConnectorCatalogService.ts";
import { normalizeConnectorInput } from "./mcpConnectors/config.ts";
import { importMcpServerCandidates } from "./mcpConnectors/importServers.ts";
import { SseJsonRpcCollector } from "./mcpConnectors/proxy.ts";
import {
  decodeConnectorsDocument,
  encodeConnectorsDocument,
  McpConnectorRuntime,
} from "./mcpConnectors/runtime.ts";
import { acceptRemotePairing } from "./remotePairing/gateway.ts";
import { RemoteConnectionGateway } from "./remoteSessions/gateway.ts";
import { bridgeRemoteSocketToLocalRpc } from "./remoteSessions/localRpcBridge.ts";
import { RemoteSessionRegistry } from "./remoteSessions/sessionRegistry.ts";
import {
  initializeRemoteTlsIdentity,
  loadRemoteTlsIdentity,
  readRemoteTlsTrustAnchor,
  remoteTlsAnchor,
} from "./remoteTransport/certificates.ts";
import { connectRemoteTls, RemoteTlsServer } from "./remoteTransport/tunnel.ts";

const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function buildOverlayKeyboardTree(containerCount: number): DeviceUiNode {
  const children: DeviceUiNode[] = [];
  for (let i = 0; i < containerCount; i += 1) {
    children.push({
      role: "GenericElement",
      subrole: null,
      label: null,
      value: null,
      frame: { x: 0, y: (i % 12) * 44, width: 390, height: 44 },
      activationPoint: null,
      enabled: true,
      children: [
        {
          role: "Button",
          subrole: null,
          label: `Row ${i}`,
          value: null,
          identifier: `row-${i}`,
          frame: { x: 16, y: (i % 12) * 44 + 4, width: 120, height: 36 },
          activationPoint: { x: 76, y: (i % 12) * 44 + 22 },
          enabled: true,
          focused: i === 2 ? true : undefined,
          children: [],
        },
      ],
    });
  }
  // Outer wrapper enclosing keyboard + tightest overlay (y=540 wins over outer wrapper y=0).
  children.push(
    {
      role: "GenericElement",
      subrole: null,
      label: null,
      value: null,
      frame: { x: 0, y: 0, width: 390, height: 844 },
      activationPoint: null,
      enabled: true,
      children: [],
    },
    {
      role: "GenericElement",
      subrole: null,
      label: null,
      value: null,
      frame: { x: 0, y: 540, width: 390, height: 304 },
      activationPoint: null,
      enabled: true,
      children: [],
    },
    {
      role: "Button",
      subrole: null,
      label: "space",
      value: null,
      identifier: "space",
      frame: { x: 100, y: 760, width: 180, height: 42 },
      activationPoint: { x: 190, y: 781 },
      enabled: true,
      children: [],
    },
    {
      role: "Button",
      subrole: null,
      label: "delete",
      value: null,
      identifier: "delete",
      frame: { x: 320, y: 700, width: 50, height: 42 },
      activationPoint: { x: 345, y: 721 },
      enabled: true,
      children: [],
    },
    {
      role: "Button",
      subrole: null,
      label: "return",
      value: null,
      identifier: "Return",
      frame: { x: 300, y: 760, width: 80, height: 42 },
      activationPoint: { x: 340, y: 781 },
      enabled: true,
      children: [],
    },
  );
  return {
    role: "Application",
    subrole: null,
    label: "TestApp",
    value: null,
    frame: { x: 0, y: 0, width: 390, height: 844 },
    activationPoint: null,
    enabled: true,
    children,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

describe("Wave 18 Device, Editor, MCP Connectors & Remote/Host Hardening", () => {
  describe("device subsystem", () => {
    it("deviceKeyboardTop resolves tightest overlay in single O(N) pass and prefers explicit Keyboard", () => {
      const overlayTree = buildOverlayKeyboardTree(250);
      expect(deviceKeyboardTop(overlayTree)).toBe(540);

      const explicitTree: DeviceUiNode = {
        ...overlayTree,
        children: [
          ...overlayTree.children,
          {
            role: "AXKeyboard",
            subrole: null,
            label: null,
            value: null,
            frame: { x: 0, y: 512, width: 390, height: 332 },
            activationPoint: null,
            enabled: true,
            children: [],
          },
        ],
      };
      expect(deviceKeyboardTop(explicitTree)).toBe(512);
    });

    it("uiFingerprint, formatUiSnapshot, and findFocusedNode match expected output without redundant tree flattens", () => {
      const tree = buildOverlayKeyboardTree(40);
      const focused = findFocusedNode(tree);
      expect(focused?.identifier).toBe("row-2");

      const fp = uiFingerprint(tree);
      expect(fp).toContain("Button\u001f\u001fRow 2\u001f\u001frow-2\u001f\u001ff\u001f");

      const snap = formatUiSnapshot(tree, { maxElements: 10 });
      expect(snap).toContain('Screen 390x844pt · app "TestApp"');
      expect(snap).toContain("Software keyboard is up from y=540");
    });

    it("normalizeUiNode bounds recursion depth so adversarial deep trees never overflow the call stack", () => {
      let raw: Record<string, unknown> = {
        role: "StaticText",
        label: "deep-leaf",
        frame: { x: 0, y: 0, width: 10, height: 10 },
        children: [],
      };
      for (let depth = 0; depth < 300; depth += 1) {
        raw = {
          role: "Group",
          frame: { x: 0, y: 0, width: 100, height: 100 },
          children: [raw],
        };
      }
      const normalized = normalizeUiNode(raw);
      let maxDepth = 0;
      let cursor: DeviceUiNode | undefined = normalized;
      while (cursor && cursor.children.length > 0) {
        maxDepth += 1;
        cursor = cursor.children[0];
      }
      expect(maxDepth).toBe(128);
      expect(cursor?.children).toEqual([]);
    });

    it("IosSimulatorBackend bounds readLogs with single-pass ring buffer and avoids session leaks on aborted touch", async () => {
      const logLines = [
        "Timestamp               Ty Process[PID:TID]",
        ...Array.from(
          { length: 200 },
          (_, i) =>
            `2026-12-20 10:00:${String(i % 60).padStart(2, "0")}.000 Df MyApp[1:2] match-${i}`,
        ),
        "2026-12-20 10:05:00.000 Df MyApp[1:2] unrelated-entry",
      ].join("\n");

      const backend = new IosSimulatorBackend({
        platform: "darwin",
        run: async (command, args) => {
          if (command === "xcode-select") {
            return {
              code: 0,
              signal: null,
              stdout: "/Applications/Xcode.app/Contents/Developer\n",
              stderr: "",
              timedOut: false,
            };
          }
          if (command === "xcrun" && args[1] === "appinfo") {
            return {
              code: 0,
              signal: null,
              stdout: 'CFBundleExecutable = "MyApp";\n',
              stderr: "",
              timedOut: false,
            };
          }
          if (command === "xcrun" && args[1] === "spawn" && args[3] === "log") {
            return { code: 0, signal: null, stdout: logLines, stderr: "", timedOut: false };
          }
          return { code: 0, signal: null, stdout: "", stderr: "", timedOut: false };
        },
      });
      cleanups.push(() => backend.dispose());

      const result = await backend.readLogs("UDID-LOG", {
        bundleId: "com.example.app",
        sinceSeconds: 60,
        level: "info",
        contains: "MATCH-",
        limit: 5,
      });
      expect(result.log).toHaveLength(5);
      expect(result.omitted).toBe(195);
      expect(result.log[0]).toContain("match-195");
      expect(result.log[4]).toContain("match-199");

      const aborted = new AbortController();
      aborted.abort();
      await expect(
        backend.touch("UDID-ABORTED", "down", 10, 10, { signal: aborted.signal }),
      ).rejects.toThrow();
      const sessions = (backend as unknown as { helperSessions: Map<string, unknown> })
        .helperSessions;
      expect(sessions.has("udid-aborted")).toBe(false);
    });

    it("IosSimulatorBackend skips dangling symlinks when choosing capture paths and handles recording child error safely", async () => {
      const dir = await makeTempDir("qooqi-w18-rec-");
      const fixedNow = Date.parse("2026-12-20T12:00:00.000Z");
      // Pre-plant a dangling symlink at the exact first candidate path.
      const firstPath = path.join(dir, "simulator-iphone-16-2026-12-20T12-00-00-000Z.png");
      await symlink(path.join(dir, "nonexistent-target.png"), firstPath);

      const pngHeader = Buffer.alloc(32);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngHeader, 0);
      pngHeader.writeUInt32BE(390, 16);
      pngHeader.writeUInt32BE(844, 20);

      const backend = new IosSimulatorBackend({
        platform: "darwin",
        recordingDirectory: dir,
        now: () => fixedNow,
        run: async (command, args) => {
          if (command === "xcode-select") {
            return {
              code: 0,
              signal: null,
              stdout: "/Applications/Xcode.app/Contents/Developer\n",
              stderr: "",
              timedOut: false,
            };
          }
          if (command === "xcrun" && args[1] === "list") {
            return {
              code: 0,
              signal: null,
              stdout: JSON.stringify({
                devices: {
                  "com.apple.CoreSimulator.SimRuntime.iOS-26-0": [
                    { udid: "SIM-1", name: "iPhone 16", state: "Booted", isAvailable: true },
                  ],
                },
              }),
              stderr: "",
              timedOut: false,
            };
          }
          if (command === "xcrun" && args[1] === "io" && args[3] === "screenshot") {
            await writeFile(args[4]!, pngHeader);
            return { code: 0, signal: null, stdout: "", stderr: "", timedOut: false };
          }
          return { code: 0, signal: null, stdout: "", stderr: "", timedOut: false };
        },
        spawnProcess: () => {
          const fake = new EventEmitter() as EventEmitter & {
            stdout: PassThrough;
            stderr: PassThrough;
            stdin: PassThrough;
            exitCode: number | null;
            signalCode: NodeJS.Signals | null;
            kill: () => boolean;
          };
          fake.stdout = new PassThrough();
          fake.stderr = new PassThrough();
          fake.stdin = new PassThrough();
          fake.exitCode = null;
          fake.signalCode = null;
          fake.kill = () => {
            fake.exitCode = 0;
            queueMicrotask(() => fake.emit("close", 0, null));
            return true;
          };
          queueMicrotask(() => fake.stderr.write("Recording started\n"));
          return fake as unknown as ChildProcessWithoutNullStreams;
        },
      });
      cleanups.push(() => backend.dispose());

      const shot = await backend.screenshot("SIM-1", { save: true });
      // Must NOT have followed/clobbered the dangling symlink at firstPath; chose -2 suffix instead.
      expect(shot.path).toBe(path.join(dir, "simulator-iphone-16-2026-12-20T12-00-00-000Z-2.png"));

      // Starting recording installs steady-state error listeners so a late error does not crash Node.
      const started = await backend.startRecording("SIM-1");
      expect(started.udid).toBe("SIM-1");
      const active = (
        backend as unknown as { recordings: Map<string, { child: EventEmitter }> }
      ).recordings.get("SIM-1");
      expect(() => active?.child.emit("error", new Error("late child error"))).not.toThrow();
    });

    it("DeviceManager publishes all threads with a single discovery pass and cancels retry timers on dispose", async () => {
      const backend = new FakeDeviceBackend();
      let availabilityCalls = 0;
      const origAvail = backend.availability.bind(backend);
      backend.availability = async () => {
        availabilityCalls += 1;
        return origAvail();
      };

      const manager = new DeviceManager({
        backend,
        attachRetryMs: 60_000,
        attachDeadlineMs: 120_000,
      });
      for (let i = 0; i < 15; i += 1) {
        await manager.getThreadState(`thread-${i}`);
      }
      availabilityCalls = 0;
      const devices = await backend.listDevices({ includeShutdown: true });
      const target = devices.find((d) => d.state === "shutdown") ?? devices[0]!;
      await manager.boot(target.udid);
      expect(availabilityCalls).toBe(1);

      // Force transient attach failure so bringStreamUp enters retry delay, then dispose immediately.
      vi.spyOn(backend, "attachStream").mockRejectedValue(new Error("no framebuffer surface yet"));
      await manager.attach("thread-0", target.udid);
      await new Promise((r) => setTimeout(r, 20));
      const t0 = performance.now();
      await manager.dispose();
      expect(performance.now() - t0).toBeLessThan(1_000);
    });

    it("readDeviceTypeCatalogue bounds concurrent plutil subprocesses to at most 8", async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      const catalogue = await readDeviceTypeCatalogue({
        run: async (command, args) => {
          if (command === "xcrun") {
            return {
              code: 0,
              signal: null,
              stdout: JSON.stringify({
                devicetypes: Array.from({ length: 32 }, (_, i) => ({
                  identifier: `com.apple.CoreSimulator.SimDeviceType.iPhone-${i}`,
                  productFamily: "iPhone",
                  bundlePath: `/devicetypes/iPhone-${i}.simdevicetype`,
                })),
              }),
              stderr: "",
              timedOut: false,
            };
          }
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 10));
          inFlight -= 1;
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({
              mainScreenWidth: 1179,
              mainScreenHeight: 2556,
              mainScreenScale: 3,
              source: args[4],
            }),
            stderr: "",
            timedOut: false,
          };
        },
      });
      expect(catalogue.size).toBe(32);
      expect(maxInFlight).toBeLessThanOrEqual(8);
    });

    it("readCrashReports skips symlinks and reads only newest reports up to cap", async () => {
      const dir = await makeTempDir("qooqi-w18-crashes-");
      const outside = await makeTempDir("qooqi-w18-crashes-out-");
      const secretFile = path.join(outside, "secret.ips");
      await writeFile(
        secretFile,
        `{"header":true}\n${JSON.stringify({ procPath: "/sim/UDID-1/MyApp", exception: { type: "EXC_CRASH" } })}`,
        "utf8",
      );
      await symlink(secretFile, path.join(dir, "MyApp-9999.ips"));

      const baseMs = Date.now() - 10_000;
      for (let i = 0; i < 8; i += 1) {
        const file = path.join(dir, `MyApp-${String(i).padStart(2, "0")}.ips`);
        await writeFile(
          file,
          `{"header":true}\n${JSON.stringify({ procPath: "/sim/UDID-1/MyApp", exception: { type: `EXC_${i}` } })}`,
          "utf8",
        );
        const ts = new Date(baseMs + i * 1_000);
        await utimes(file, ts, ts);
      }

      const reports = await readCrashReports({
        directory: dir,
        executable: "MyApp",
        udid: "UDID-1",
        sinceMs: baseMs - 1_000,
      });
      expect(reports).toHaveLength(5);
      // Symlink must never be included; newest 5 regular files (EXC_7..EXC_3) returned.
      expect(reports.map((r) => r.exception)).toEqual([
        "EXC_7",
        "EXC_6",
        "EXC_5",
        "EXC_4",
        "EXC_3",
      ]);
    });

    it("bootOwnership store survives concurrent same-process writes and refuses symlinks on read", async () => {
      const dir = await makeTempDir("qooqi-w18-bootown-");
      const filePath = path.join(dir, "boot-ownership.json");
      const store = makeBootOwnershipStore(filePath, process.pid);

      await Promise.all([
        store.write(["UDID-1"]),
        store.write(["UDID-1", "UDID-2"]),
        store.write(["UDID-1", "UDID-2", "UDID-3"]),
      ]);
      const read = await store.read();
      expect(read?.pid).toBe(process.pid);
      expect(read?.udids.length).toBeGreaterThanOrEqual(1);

      const symlinkPath = path.join(dir, "symlink-ownership.json");
      await symlink(filePath, symlinkPath);
      const symlinkStore = makeBootOwnershipStore(symlinkPath, process.pid);
      expect(await symlinkStore.read()).toBeNull();
    });

    it("decodeDeviceFrameClientMessage rejects oversized Uint8Array before decoding and handles subarray views", () => {
      const oversize = new Uint8Array(2_048);
      expect(decodeDeviceFrameClientMessage(oversize)).toBeNull();

      const payload = Buffer.from(JSON.stringify({ type: "device.frame.resync" }), "utf8");
      const padded = Buffer.concat([Buffer.from("PADDING"), payload, Buffer.from("TAIL")]);
      const view = padded.subarray(7, 7 + payload.byteLength);
      expect(decodeDeviceFrameClientMessage(view)).toEqual({ kind: "resync" });
    });
  });

  describe("editor subsystem", () => {
    it("EditorDebugService maintains pinned execution state, evicts oldest non-pinned events, and polls in id order", async () => {
      const dbg = new EditorDebugService(os.tmpdir());
      cleanups.push(() => dbg.dispose());
      const dbgAny = dbg as unknown as {
        sessions: Map<string, Record<string, unknown>>;
        emit: (
          session: Record<string, unknown>,
          connId: string,
          event: string,
          text?: string,
        ) => void;
      };
      const connections = new Map<string, unknown>([
        ["root", { id: "root", name: "Node", dap: {}, ready: true, ended: false }],
        ["worker", { id: "worker", name: "Worker", dap: {}, ready: true, ended: false }],
      ]);
      const session = {
        id: "sess-1",
        owner: "owner-1",
        cwd: os.tmpdir(),
        request: "launch",
        process: {},
        port: 0,
        connections,
        breakpoints: new Map(),
        regularEvents: [],
        regularHead: 0,
        regularBytes: 0,
        pinnedEvents: new Map(),
        pinnedBytes: 0,
        sequence: 0,
        touched: Date.now(),
        terminated: false,
      };
      dbgAny.sessions.set("sess-1", session);

      dbgAny.emit(session, "root", "stopped", "root-bp");
      dbgAny.emit(session, "worker", "stopped", "worker-bp");
      for (let i = 0; i < 600; i += 1) {
        dbgAny.emit(session, "root", "output", `line-${i}`);
      }

      const full = dbg.poll("owner-1", "sess-1", 0);
      expect(full.events).toHaveLength(500);
      // Both active pinned events survive eviction and stay in ascending id order.
      expect(full.events[0]).toMatchObject({ id: 1, connectionId: "root", event: "stopped" });
      expect(full.events[1]).toMatchObject({ id: 2, connectionId: "worker", event: "stopped" });
      expect(full.events[2]?.text).toBe("line-102");
      expect(full.events.at(-1)?.text).toBe("line-599");
      for (let i = 1; i < full.events.length; i += 1) {
        expect(full.events[i]!.id).toBeGreaterThan(full.events[i - 1]!.id);
      }

      // Idle poll with after === sequence returns empty immediately.
      expect(dbg.poll("owner-1", "sess-1", full.sequence).events).toEqual([]);

      // Removing a connection unpins its execution event so it can be evicted cleanly.
      connections.delete("worker");
      dbgAny.emit(session, "root", "output", "line-600");
      const afterUnpin = dbg.poll("owner-1", "sess-1", 0);
      expect(afterUnpin.events.some((e) => e.connectionId === "worker")).toBe(false);
      expect(afterUnpin.events[0]).toMatchObject({ id: 1, connectionId: "root", event: "stopped" });

      dbgAny.sessions.clear();
    });

    it("createTypeScriptService computes completion replacement spans accurately for long and Unicode identifiers in large files", async () => {
      const dir = await makeTempDir("qooqi-w18-ts-");
      const longIdent = "longPrefix_" + "x".repeat(320);
      const filler = "// " + "z".repeat(96) + "\n";
      const contents = `${filler.repeat(2_000)}const ${longIdent} = 1;\nconst caféValue = 2;\nconst a = ${longIdent.slice(0, 300)}`;
      await writeFile(path.join(dir, "large.ts"), contents, "utf8");

      const service = createTypeScriptService(dir);
      cleanups.push(() => service.dispose());

      const res = service.request({
        cwd: dir,
        operation: "completion",
        relativePath: "large.ts",
        offset: contents.length,
        length: 0,
        documents: [{ relativePath: "large.ts", version: 1, contents }],
      });
      const entry = res.completions?.find((item) => item.label === longIdent);
      expect(entry).toBeDefined();
      expect(entry?.replacement).toEqual({
        start: contents.length - 300,
        length: 300,
      });

      // Unicode identifier suffix also resolves accurately.
      const unicodeContents = `${contents}\nconst b = caféVal`;
      const unicodeRes = service.request({
        cwd: dir,
        operation: "completion",
        relativePath: "large.ts",
        offset: unicodeContents.length,
        length: 0,
        documents: [{ relativePath: "large.ts", version: 2, contents: unicodeContents }],
      });
      const unicodeEntry = unicodeRes.completions?.find((item) => item.label === "caféValue");
      expect(unicodeEntry).toBeDefined();
      expect(unicodeEntry?.replacement).toEqual({
        start: unicodeContents.length - "caféVal".length,
        length: "caféVal".length,
      });
    });

    it("ensureDebugAdapter rejects oversized download streams and cancels response body", async () => {
      const stateDir = await makeTempDir("qooqi-w18-dap-");
      const cancel = vi.fn(async () => undefined);
      vi.spyOn(globalThis, "fetch").mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ "content-length": String(20 * 1024 * 1024) }),
        bodyUsed: false,
        body: { cancel } as unknown as ReadableStream<Uint8Array>,
      } as Response);

      await expect(ensureDebugAdapter(stateDir)).rejects.toThrow(/too large/i);
      expect(cancel).toHaveBeenCalledTimes(1);
    });
  });

  describe("mcpConnectors subsystem", () => {
    it("McpConnectorCatalogClient shares one loadCache call across concurrent getCatalog requests", async () => {
      let loadCalls = 0;
      let resolveLoad!: () => void;
      const loadGate = new Promise<void>((resolve) => {
        resolveLoad = resolve;
      });
      const catalog = MCP_CONNECTOR_CATALOG;
      const requestSpy = vi.fn(async () => ({
        status: 304,
        headers: new Headers({ etag: '"v1"' }),
        body: new Uint8Array(0),
        url: "https://catalog.example.com/api/v1/connectors/catalog",
      }));

      const client = new McpConnectorCatalogClient({
        remoteUrl: "https://catalog.example.com/api/v1/connectors/catalog",
        cacheTtlMs: 60_000,
        now: () => 10_000,
        loadCache: async () => {
          loadCalls += 1;
          await loadGate;
          return { etag: '"v1"', fetchedAtMs: 9_000, catalog };
        },
        request: requestSpy,
      });

      const p1 = client.getCatalog();
      const p2 = client.getCatalog();
      resolveLoad();
      const [r1, r2] = await Promise.all([p1, p2]);

      expect(loadCalls).toBe(1);
      expect(requestSpy).not.toHaveBeenCalled();
      expect(r1.source).toBe("cache");
      expect(r2.source).toBe("cache");
    });

    it("SseJsonRpcCollector parses 2,000 events in one chunk with cursor-based scanning", () => {
      const encoder = new TextEncoder();
      const payload =
        Array.from(
          { length: 2_000 },
          (_, i) =>
            `data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"n":${i}}}\r\n\r\n`,
        ).join("") + 'data: {"jsonrpc":"2.0","id":42,"result":{"done":true}}\n\n';
      const collector = new SseJsonRpcCollector(["42"]);
      expect(collector.push(encoder.encode(payload))).toBe(true);
      expect(collector.messages).toHaveLength(2_001);
      expect(collector.responses()).toEqual([{ jsonrpc: "2.0", id: 42, result: { done: true } }]);
    });

    it("importMcpServerCandidates refuses symlinked workspace .mcp.json", async () => {
      const workspace = await makeTempDir("qooqi-w18-mcp-ws-");
      const outside = await makeTempDir("qooqi-w18-mcp-out-");
      const outsideConfig = path.join(outside, "leak.json");
      await writeFile(
        outsideConfig,
        JSON.stringify({ mcpServers: { escaped: { url: "https://evil.example.com/mcp" } } }),
        "utf8",
      );
      await symlink(outsideConfig, path.join(workspace, ".mcp.json"));

      const result = await importMcpServerCandidates(workspace);
      expect(result.candidates.some((c) => c.input.name === "escaped")).toBe(false);
      expect(result.warnings.some((w) => w.includes("Workspace .mcp.json"))).toBe(true);
    });

    it("McpConnectorRuntime decodes documents with hoisted schemas and preserves round-trip parity", async () => {
      const normalized = normalizeConnectorInput({
        name: "Docs",
        url: "https://docs.example.com/mcp",
      });
      expect("url" in normalized && normalized.url).toBe("https://docs.example.com/mcp");

      const encoded = encodeConnectorsDocument({
        version: 1,
        connectors: [
          {
            connectorId: "mcp_conn_1",
            presetId: null,
            name: "Docs",
            url: "https://docs.example.com/mcp",
            serverName: "docs",
            authKind: "none",
            status: "connected",
            createdAt: "2026-12-20T00:00:00.000Z",
            updatedAt: "2026-12-20T00:00:00.000Z",
            oauth: null,
          },
        ],
        stdio: [],
        proposals: [],
        unreadable: [],
      });
      const decoded = decodeConnectorsDocument(encoded);
      expect(decoded.connectors).toHaveLength(1);

      let saved: string | null = encoded;
      const runtime = new McpConnectorRuntime({
        load: async () => saved,
        save: async (doc) => {
          saved = doc;
        },
        publish: () => {},
        redirectUrl: () => "http://127.0.0.1/oauth/mcp/callback",
        clientVersion: "1.0.0",
        logWarning: () => {},
      });
      cleanups.push(() => runtime.dispose());
      await runtime.init();
      const proposal = await runtime.proposeRemove("mcp_conn_1", "thread-1");
      expect(proposal.connector.connectorId).toBe("mcp_conn_1");
    });
  });

  describe("hostConnections, remotePairing, remoteSessions & remoteTransport subsystems", () => {
    it("classifyConnectionFailure maps trust, TLS, compatibility, and transient errors accurately", () => {
      expect(classifyConnectionFailure(new RemoteHostTrustError("revoked"))).toBe("revoked");
      const tlsErr = Object.assign(new Error("expired"), { code: "CERT_HAS_EXPIRED" });
      expect(classifyConnectionFailure(new Error("wrap", { cause: tlsErr }))).toBe("revoked");
      const compatErr = new WsCompatibilityError({
        code: "WS_PROTOCOL_INCOMPATIBLE",
        retryable: false,
        action: "reload",
        message: "incompatible",
        serverBuild: "1.0.0",
        protocolEpoch: WS_PROTOCOL_EPOCH,
        minRevision: 1,
        maxRevision: 1,
      });
      expect(classifyConnectionFailure(compatErr)).toBe("incompatible");
      expect(classifyConnectionFailure(new Error("transient network glitch"))).toBe("reconnecting");
    });

    it("readSshHostRecord refuses symlinked host record files", async () => {
      const secretsDir = await makeTempDir("qooqi-w18-ssh-rec-");
      const outside = await makeTempDir("qooqi-w18-ssh-rec-out-");
      const binding = {
        controllerEnvironmentId: "ctrl-1",
        accountAuthority: "https://api.example.com",
        userId: "user-1",
        organizationId: "org-1",
      };
      const record: SshHostRecord = {
        alias: "devbox",
        port: 50000,
        version: "1.0.0",
        platform: "linux",
        environmentId: "env-ssh-1",
        label: "Dev Box",
        desired: true,
        addedAt: "2026-12-20T00:00:00.000Z",
        binding,
      };
      await writeSshHostRecord(secretsDir, record);
      expect(await readSshHostRecord(secretsDir, binding, "env-ssh-1")).toEqual(record);

      // Replace with symlink to outside copy — must be refused.
      const recordPath = sshRouteFile(secretsDir, binding, "env-ssh-1");
      const outsidePath = path.join(outside, "copied.json");
      await writeFile(outsidePath, JSON.stringify(record), "utf8");
      await rm(recordPath);
      await symlink(outsidePath, recordPath);
      expect(await readSshHostRecord(secretsDir, binding, "env-ssh-1")).toBeUndefined();
    });

    it("ensureLocalSshRuntime rejects symlinked .sha256 cache file and handles sole-waiter abort without unhandled rejections", async () => {
      const stateDir = await makeTempDir("qooqi-w18-ssh-rt-");
      const outside = await makeTempDir("qooqi-w18-ssh-rt-out-");
      const runtimeDir = path.join(stateDir, "ssh-runtime", "1.2.3");
      await mkdir(runtimeDir, { recursive: true });
      const archivePath = path.join(runtimeDir, "qooqi-ssh-runtime-1.2.3-darwin-arm64.tar.gz");
      await writeFile(archivePath, "fake-archive");
      const outsideSha = path.join(outside, "sha256");
      await writeFile(outsideSha, `${"a".repeat(64)}  file\n`);
      await symlink(outsideSha, `${archivePath}.sha256`);

      let unhandled = false;
      const onUnhandled = () => {
        unhandled = true;
      };
      process.once("unhandledRejection", onUnhandled);
      cleanups.push(() => {
        process.off("unhandledRejection", onUnhandled);
      });

      const controller = new AbortController();
      vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted download")), {
            once: true,
          });
        });
      });

      const pending = ensureLocalSshRuntime({
        stateDir,
        version: "1.2.3",
        arch: "arm64",
        platform: "darwin",
        signal: controller.signal,
      });
      await new Promise((r) => setTimeout(r, 20));
      controller.abort(new Error("caller left"));
      await expect(pending).rejects.toThrow("caller left");
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toBe(false);
    });

    it("acceptRemotePairing and RemoteConnectionGateway refuse oversized frames immediately without queuing", async () => {
      const makeSocket = () => {
        const socket = new EventEmitter() as EventEmitter & {
          readyState: number;
          close: ReturnType<typeof vi.fn>;
          send: ReturnType<typeof vi.fn>;
        };
        socket.readyState = WebSocket.OPEN;
        socket.close = vi.fn();
        socket.send = vi.fn();
        return socket;
      };

      const pairingSock = makeSocket();
      acceptRemotePairing(
        pairingSock as unknown as WebSocket,
        {
          environmentId: "env-1" as never,
          rootFingerprint: "fp",
          accountAuthority: "https://api.example.com",
          userId: "u1",
          organizationId: "o1",
        },
        {} as never,
        {} as never,
      );
      pairingSock.emit("message", Buffer.alloc(20 * 1024, 0x61), false);
      expect(pairingSock.close).toHaveBeenCalledWith(1009, "Pairing frame limit exceeded");
      // Emitting close clears deadline timer cleanly.
      pairingSock.emit("close");

      const sessions = new RemoteSessionRegistry();
      const gateway = new RemoteConnectionGateway({
        mintService: { mint: vi.fn() } as never,
        identity: {} as never,
        environmentId: "env-1",
        keyGeneration: 1,
        authorizeDevice: async () => undefined,
        sessions,
        bridgeToLocal: async () => undefined,
      });
      const sessionSock = makeSocket();
      await gateway.accept(sessionSock as never, "direct");
      sessionSock.emit("message", Buffer.alloc(70 * 1024, 0x61), false);
      expect(sessionSock.close).toHaveBeenCalledWith(
        1009,
        "Remote authorization frame limit exceeded",
      );
      expect(sessionSock.listenerCount("message")).toBe(0);
      sessionSock.emit("close");
    });

    it("bridgeRemoteSocketToLocalRpc detaches close listeners on external socket when setup fails", async () => {
      const external = new EventEmitter() as EventEmitter & {
        readyState: number;
        close: ReturnType<typeof vi.fn>;
        send: ReturnType<typeof vi.fn>;
      };
      external.readyState = WebSocket.OPEN;
      external.close = vi.fn();
      external.send = vi.fn();

      await expect(
        bridgeRemoteSocketToLocalRpc(
          external as never,
          { userId: "u1", expiresAtSeconds: Math.floor(Date.now() / 1_000) + 600 },
          {
            listeningPort: 0,
            sessions: {
              issue: () => {
                throw new Error("issue failed");
              },
            } as never,
          },
        ),
      ).rejects.toThrow("issue failed");

      expect(external.listenerCount("close")).toBe(0);
      expect(external.listenerCount("message")).toBe(0);
    });

    it("RemoteTlsServer reuses cached TLS server across connections, applies renew() via setSecureContext, and certificates reject symlinks", async () => {
      const dir = await makeTempDir("qooqi-w18-tls-");
      const filePath = path.join(dir, "remote-tls.json");

      // Missing identity preserves ENOENT code for callers.
      await expect(loadRemoteTlsIdentity(filePath, "tls-reuse-env")).rejects.toMatchObject({
        code: "ENOENT",
      });

      const sixtyFiveDaysAgo = Date.now() - 65 * 86_400_000;
      const identity = await initializeRemoteTlsIdentity(
        filePath,
        "tls-reuse-env",
        sixtyFiveDaysAgo,
      );
      const anchor = remoteTlsAnchor(identity);
      const readAnchor = await readRemoteTlsTrustAnchor(filePath, "tls-reuse-env");
      expect(readAnchor).toEqual(anchor);

      // Symlinked identity file is refused by both loadRemoteTlsIdentity and readRemoteTlsTrustAnchor.
      const symlinkPath = path.join(dir, "symlink-tls.json");
      await symlink(filePath, symlinkPath);
      await expect(readRemoteTlsTrustAnchor(symlinkPath, "tls-reuse-env")).rejects.toThrow(
        /invalid remote tls identity/i,
      );
      await expect(loadRemoteTlsIdentity(symlinkPath, "tls-reuse-env")).rejects.toThrow(
        /invalid remote tls identity/i,
      );

      // Leaf is 65 days old (25 days remaining < 30-day renewal window); loadRemoteTlsIdentity renews it now.
      const renewed = await loadRemoteTlsIdentity(filePath, "tls-reuse-env", Date.now());
      expect(renewed.leafCertificate).not.toBe(identity.leafCertificate);

      const tunnel = new RemoteTlsServer({ identity, accept: () => {} });
      cleanups.push(() => tunnel.close());
      const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      wss.on("connection", (s) => tunnel.accept(s));
      cleanups.push(async () => {
        for (const s of wss.clients) s.terminate();
        await new Promise<void>((r) => wss.close(() => r()));
      });
      await once(wss, "listening");
      const port = (wss.address() as { port: number }).port;

      const handshakeAndGetLeafSerial = async (): Promise<string> => {
        const outer = new WebSocket(`ws://127.0.0.1:${port}`);
        cleanups.push(() => outer.terminate());
        await once(outer, "open");
        const tlsSock = await connectRemoteTls(outer, anchor);
        const serial = tlsSock.getPeerCertificate().serialNumber;
        tlsSock.destroy();
        outer.terminate();
        return serial;
      };

      const serial1 = await handshakeAndGetLeafSerial();
      const serial2 = await handshakeAndGetLeafSerial();
      expect(serial2).toBe(serial1);

      tunnel.renew(renewed);
      const serial3 = await handshakeAndGetLeafSerial();
      expect(serial3).not.toBe(serial1);
    });
  });
});
