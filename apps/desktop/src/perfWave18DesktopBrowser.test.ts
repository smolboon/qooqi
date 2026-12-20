import * as ChildProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as Net from "node:net";
import { endianness, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import * as Vm from "node:vm";

import { ThreadId, type BrowserCssSelector } from "@qooqi/contracts";
import { QOOQI_DEVELOPMENT_BUNDLE_ID } from "@qooqi/shared/desktopIdentity";
import type { WebContents } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  headerListener: null as
    | null
    | ((
        details: { requestHeaders: Record<string, string> },
        callback: (result: { requestHeaders: Record<string, string> }) => void,
      ) => void),
  onBeforeSendHeaders: vi.fn(),
  onHeadersReceived: vi.fn(),
  protocolHandle: vi.fn(),
  protocolUnhandle: vi.fn(),
  sessionOn: vi.fn(),
  sessionRemoveListener: vi.fn(),
  rendererWebContentsById: new Map<number, unknown>(),
  runBetterwright: vi.fn(),
}));

vi.mock("electron", async () => {
  const { EventEmitter: EE } = await import("node:events");
  const sessionObj = {
    setUserAgent: vi.fn(),
    webRequest: {
      onBeforeSendHeaders: mocks.onBeforeSendHeaders,
      onHeadersReceived: mocks.onHeadersReceived,
    },
    protocol: {
      handle: mocks.protocolHandle,
      unhandle: mocks.protocolUnhandle,
    },
    on: mocks.sessionOn,
    removeListener: mocks.sessionRemoveListener,
  };
  return {
    app: {
      getName: () => "Qooqi",
      getPreferredSystemLanguages: () => ["en-US", "it-IT"],
      userAgentFallback:
        "Mozilla/5.0 AppleWebKit/537.36 Chrome/140.0.0.0 Electron/40.0.0 Safari/537.36 Qooqi/0.5.5",
      getPath: () => "/tmp/qooqi-w18-test",
    },
    BrowserWindow: vi.fn(),
    clipboard: { writeImage: vi.fn(), writeText: vi.fn() },
    contextBridge: { executeInMainWorld: vi.fn() },
    ipcRenderer: { sendSync: vi.fn(() => false), send: vi.fn(), on: vi.fn() },
    nativeImage: { createFromBuffer: vi.fn() },
    nativeTheme: Object.assign(new EE(), { shouldUseDarkColors: false }),
    net: { fetch: vi.fn() },
    session: { fromPartition: () => sessionObj },
    webContents: { fromId: (id: number) => mocks.rendererWebContentsById.get(id) ?? null },
    WebContentsView: vi.fn(),
  };
});

vi.mock("./browserAutomation/betterwrightRuntime", () => ({
  runBetterwright: mocks.runBetterwright,
}));

import { DesktopAppSnapManager, isPathInsideDirectory } from "./appSnapManager";
import { BrowserAnnotationCoordinator } from "./browserAnnotations/coordinator";
import { parseAnnotationGuestMessage } from "./browserAnnotations/protocol";
import { BrowserDiagnosticsStore } from "./browserAutomation/browserDiagnostics";
import { BrowserVault } from "./browserAutomation/browserVault";
import { DesktopBrowserAutomationHost } from "./browserAutomation/desktopBrowserAutomationHost";
import {
  configureWorkspaceUploadForTests,
  uploadBrowserFiles,
} from "./browserAutomation/workspaceUpload";
import { DesktopBrowserManager, type BrowserAutomationVisibleRuntime } from "./browserManager";
import { BrowserSessionPolicy } from "./browserSessionPolicy";
import { BrowserHostPipeServer } from "./browserUsePipeServer";
import { installWebMcpBridgeInMainWorld } from "./browserWebMcp/guestBridge";
import { LocalHtmlPreviewRegistry } from "./localHtmlPreviewProtocol";
import {
  applyCoverRedaction,
  detectScreenTargets,
  findBestScreenTargetAtPoint,
  type RgbaColor,
  type ScreenRgbaBitmap,
} from "./screenTargets";

const tempDirs: string[] = [];
const managers: DesktopBrowserManager[] = [];
const appSnapManagers: DesktopAppSnapManager[] = [];
const vaults: BrowserVault[] = [];
const pipeServers: BrowserHostPipeServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeCanvas(width: number, height: number, bg: RgbaColor): ScreenRgbaBitmap {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.byteLength; i += 4) {
    rgba[i] = bg[0];
    rgba[i + 1] = bg[1];
    rgba[i + 2] = bg[2];
    rgba[i + 3] = bg[3];
  }
  return { width, height, rgba };
}

function fillRect(
  bitmap: ScreenRgbaBitmap,
  x: number,
  y: number,
  width: number,
  height: number,
  color: RgbaColor,
): void {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(bitmap.width, Math.ceil(x + width));
  const y1 = Math.min(bitmap.height, Math.ceil(y + height));
  for (let py = y0; py < y1; py += 1) {
    const row = py * bitmap.width * 4;
    for (let px = x0; px < x1; px += 1) {
      const off = row + px * 4;
      bitmap.rgba[off] = color[0];
      bitmap.rgba[off + 1] = color[1];
      bitmap.rgba[off + 2] = color[2];
      bitmap.rgba[off + 3] = color[3];
    }
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.headerListener = null;
  mocks.rendererWebContentsById.clear();
  mocks.onBeforeSendHeaders.mockImplementation((listener) => {
    mocks.headerListener = listener;
  });
  mocks.runBetterwright.mockResolvedValue({});
});

afterEach(async () => {
  for (const server of pipeServers.splice(0)) await server.dispose();
  for (const vault of vaults.splice(0)) vault.dispose();
  for (const snap of appSnapManagers.splice(0)) snap.dispose();
  for (const mgr of managers.splice(0)) mgr.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Wave 18 screenTargets detection & 32-bit redaction", () => {
  it("preserves exact detection and hit-testing on native-scale and downsampled bitmaps", () => {
    const native = makeCanvas(640, 420, [16, 18, 24, 255]);
    fillRect(native, 40, 20, 560, 380, [42, 46, 56, 255]);
    fillRect(native, 80, 60, 140, 40, [37, 99, 235, 255]);
    const targets = detectScreenTargets(native);
    expect(findBestScreenTargetAtPoint(targets, 150, 80)?.kind).toBe("control");
    expect(findBestScreenTargetAtPoint(targets, 480, 340)?.kind).toBe("panel");

    const hd = makeCanvas(1920, 1080, [15, 17, 22, 255]);
    fillRect(hd, 24, 24, 300, 1032, [34, 38, 48, 255]);
    fillRect(hd, 356, 24, 1540, 1032, [28, 32, 42, 255]);
    fillRect(hd, 420, 80, 180, 48, [59, 130, 246, 255]);
    const hdTargets = detectScreenTargets(hd);
    expect(findBestScreenTargetAtPoint(hdTargets, 510, 104)?.kind).toBe("control");
    expect(findBestScreenTargetAtPoint(hdTargets, 160, 500)?.kind).toBe("panel");
  });

  it("writes asymmetric RGBA fill colors bit-accurately via native-endian 32-bit fill", () => {
    const bitmap = makeCanvas(64, 48, [10, 20, 30, 255]);
    const original = new Uint8Array(bitmap.rgba);
    const fillColor: RgbaColor = [17, 51, 102, 204];
    const redacted = applyCoverRedaction(
      bitmap,
      [{ x: 10, y: 8, width: 20, height: 12 }],
      fillColor,
    );

    expect(bitmap.rgba).toEqual(original);
    for (let y = 0; y < bitmap.height; y += 1) {
      for (let x = 0; x < bitmap.width; x += 1) {
        const off = (y * bitmap.width + x) * 4;
        const expected = x >= 10 && x < 30 && y >= 8 && y < 20 ? fillColor : [10, 20, 30, 255];
        expect([
          redacted.rgba[off],
          redacted.rgba[off + 1],
          redacted.rgba[off + 2],
          redacted.rgba[off + 3],
        ]).toEqual(expected);
      }
    }
  });
});

describe("Wave 18 BrowserDiagnosticsStore ring buffer & UTF-8 bounds", () => {
  it("wraps around O(1) ring buffer accurately, preserves query grouping, and truncates UTF-8 cleanly", async () => {
    const events = new EventEmitter();
    const webContents = {
      isDestroyed: () => false,
      once: vi.fn(),
      removeListener: vi.fn(),
      debugger: {
        isAttached: () => true,
        attach: vi.fn(),
        sendCommand: vi.fn(async () => ({})),
        on: events.on.bind(events),
        removeListener: events.removeListener.bind(events),
      },
    } as unknown as WebContents;
    const runtime: BrowserAutomationVisibleRuntime = {
      threadId: ThreadId.makeUnsafe("thread-w18-diag"),
      tabId: "tab-w18-diag",
      webContents,
    };

    const store = new BrowserDiagnosticsStore();
    await store.observe(runtime);

    for (let i = 0; i < 2_500; i += 1) {
      events.emit("message", {}, "Runtime.consoleAPICalled", {
        type: "log",
        args: [{ value: `msg\u0000-${i}` }],
      });
      events.emit("message", {}, "Network.requestWillBeSent", {
        requestId: `r-${i}`,
        request: {
          url: `https://u:p@api.example.test/v1?a=1&b=2&a=3#frag-${i}`,
          method: "GET",
        },
      });
    }

    // Multi-byte UTF-8 boundary check with 4-byte emoji + huge arg list short-circuit.
    const emojiArgs = Array.from({ length: 1_500 }, () => ({ value: "🚀🔥" }));
    events.emit("message", {}, "Runtime.consoleAPICalled", {
      type: "warn",
      args: emojiArgs,
    });

    const consoleOut = await store.read(runtime, {
      includeConsole: true,
      includeNetwork: false,
      limit: 3,
    });
    expect(consoleOut.droppedCount).toBe(4_001);
    expect(consoleOut.truncated).toBe(true);
    expect(consoleOut.entries).toHaveLength(3);
    expect(consoleOut.entries[0]).toMatchObject({ kind: "console", text: "msg -2498" });
    expect(consoleOut.entries[1]).toMatchObject({ kind: "console", text: "msg -2499" });
    const emojiEntry = consoleOut.entries[2]!;
    expect(emojiEntry.kind).toBe("console");
    if (emojiEntry.kind === "console") {
      expect(Buffer.byteLength(emojiEntry.text, "utf8")).toBeLessThanOrEqual(4_096);
      expect(emojiEntry.text).not.toContain("\ufffd");
    }

    const netOut = await store.read(runtime, {
      includeConsole: false,
      includeNetwork: true,
      limit: 1,
    });
    expect(netOut.entries[0]).toMatchObject({
      kind: "network",
      requestId: "r-2499",
      url: "https://api.example.test/v1?a=%5BREDACTED%5D&a=%5BREDACTED%5D&b=%5BREDACTED%5D",
    });
    store.dispose(runtime);
  });
});

describe("Wave 18 annotation protocol DoS defense & coordinator bounds", () => {
  it("rejects oversized whitespace/control nullable fields immediately without scanning", () => {
    const base = {
      version: 1,
      kind: "committed",
      documentToken: "doc-1",
      sessionId: "sess-1",
      annotation: {
        id: "ann-1",
        source: { url: "https://example.test/page", pageTitle: "Title" },
        selector: "#btn",
        tagName: "button",
        role: "button",
        name: "Save",
        text: "Save",
        fingerprint: "fnv1a64:0123456789abcdef",
        comment: " ".repeat(200_000),
        capturedAt: "2026-07-23T10:00:00.000Z",
      },
    };
    const startedAt = performance.now();
    for (let i = 0; i < 50; i += 1) {
      expect(parseAnnotationGuestMessage(base)).toBeNull();
    }
    expect(performance.now() - startedAt).toBeLessThan(100);

    // Valid short whitespace-only comment still normalizes to null.
    const validBlank = parseAnnotationGuestMessage({
      ...base,
      annotation: { ...base.annotation, comment: " \t\n " },
    });
    expect(validBlank?.kind).toBe("committed");
    if (validBlank?.kind === "committed") {
      expect(validBlank.annotation.comment).toBeNull();
    }
  });

  it("caps stored marker projections across high tab churn", () => {
    const coordinator = new BrowserAnnotationCoordinator({
      resolveVisibleRuntime: () => {
        throw new Error("unused");
      },
      resolveRuntimeByWebContentsId: () => null,
      markHumanControl: vi.fn(),
    });
    const threadId = ThreadId.makeUnsafe("thread-proj-cap");
    for (let i = 0; i < 600; i += 1) {
      coordinator.syncMarkers({
        threadId,
        tabId: `tab-${i}`,
        version: 1,
        markers: [],
      });
    }
    const internal = coordinator as unknown as { projectionsByRuntimeKey: Map<string, unknown> };
    expect(internal.projectionsByRuntimeKey.size).toBeLessThanOrEqual(512);
    expect(internal.projectionsByRuntimeKey.has(`${threadId}:tab-599`)).toBe(true);
    expect(internal.projectionsByRuntimeKey.has(`${threadId}:tab-0`)).toBe(false);
    coordinator.dispose();
  });
});

describe("Wave 18 BrowserSessionPolicy & DesktopBrowserManager teardown", () => {
  it("detaches onBeforeSendHeaders on BrowserSessionPolicy.dispose()", () => {
    const policy = new BrowserSessionPolicy();
    policy.ensureConfigured();
    expect(mocks.onBeforeSendHeaders).toHaveBeenCalledWith(expect.any(Function));
    policy.dispose();
    expect(mocks.onBeforeSendHeaders).toHaveBeenLastCalledWith(null);
    expect(mocks.onHeadersReceived).toHaveBeenLastCalledWith(null);
  });

  it("runs all runtime disposers even if a destroyed WebContents throws during removeListener", () => {
    const onRuntimeRelease = vi.fn();
    const manager = new DesktopBrowserManager({
      onRuntimeReady: () => onRuntimeRelease,
    });
    managers.push(manager);

    const threadId = ThreadId.makeUnsafe("thread-teardown");
    const state = manager.open({ threadId });
    const tabId = state.activeTabId!;

    let destroyed = false;
    const guest = Object.assign(new EventEmitter(), {
      id: 901,
      isDestroyed: () => destroyed,
      getType: () => "webview",
      hostWebContents: { id: 1 },
      session: undefined,
      getURL: () => "https://example.test",
      getTitle: () => "Test",
      isLoading: () => false,
      canGoBack: () => false,
      canGoForward: () => false,
      getZoomFactor: () => 1,
      setZoomFactor: vi.fn(),
      setUserAgent: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      debugger: { isAttached: () => false, detach: vi.fn() },
    });
    const origRemove = guest.removeListener.bind(guest);
    guest.removeListener = ((event: string | symbol, listener: (...args: unknown[]) => void) => {
      if (destroyed) throw new TypeError("Object has been destroyed");
      return origRemove(event, listener);
    }) as typeof guest.removeListener;

    const internal = manager as unknown as {
      runtimes: Map<string, unknown>;
      configureRuntimeWebContents: (runtime: unknown) => void;
    };
    const runtime = {
      key: `${threadId}:${tabId}`,
      threadId,
      tabId,
      webContents: guest,
      view: null,
      ownsWebContents: false,
      listenerDisposers: [] as Array<() => void>,
    };
    internal.configureRuntimeWebContents(runtime);
    internal.runtimes.set(runtime.key, runtime);
    // Add an extra disposer at the end to verify disposers AFTER a throwing one still execute.
    const trailingDisposer = vi.fn();
    runtime.listenerDisposers.push(trailingDisposer);

    destroyed = true;
    expect(() => manager.close({ threadId })).not.toThrow();
    expect(onRuntimeRelease).toHaveBeenCalledOnce();
    expect(trailingDisposer).toHaveBeenCalledOnce();
  });

  it("clears previewThreadIds when closing a thread browser", async () => {
    const manager = new DesktopBrowserManager();
    managers.push(manager);
    const threadId = ThreadId.makeUnsafe("thread-preview-clean");
    const opened = manager.open({ threadId });
    manager.setPanelBounds({
      threadId,
      bounds: { x: 0, y: 0, width: 640, height: 480 },
      surface: "renderer",
      preview: true,
    });
    const internal = manager as unknown as { previewThreadIds: Set<ThreadId> };
    expect(internal.previewThreadIds.has(threadId)).toBe(true);
    manager.close({ threadId });
    expect(internal.previewThreadIds.has(threadId)).toBe(false);
    await expect(
      manager.capturePreview({ threadId, tabId: opened.activeTabId! }),
    ).resolves.toBeNull();
  });
});

describe("Wave 18 DesktopAppSnapManager timers, dispose, symlinks & bounded stdout", () => {
  function createFakeChild() {
    const child = new EventEmitter() as ChildProcess.ChildProcessWithoutNullStreams & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: ReturnType<typeof vi.fn>;
    };
    Object.assign(child, {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true),
    });
    return child;
  }

  it("kills in-flight permission and releaseHeldInput helpers and clears timers on dispose", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const children: Array<ReturnType<typeof createFakeChild>> = [];
    const manager = new DesktopAppSnapManager({
      platform: "darwin",
      helperPath: process.execPath,
      captureDirectory: makeTempDir("qooqi-w18-snap-"),
      excludedBundleId: QOOQI_DEVELOPMENT_BUNDLE_ID,
      spawn: vi.fn(() => {
        const c = createFakeChild();
        children.push(c);
        return c;
      }) as unknown as typeof ChildProcess.spawn,
      onState: vi.fn(),
      onCaptured: vi.fn(),
      onError: vi.fn(),
    });
    appSnapManagers.push(manager);

    const releasePromise = manager.releaseHeldInput();
    await new Promise((resolve) => setImmediate(resolve));
    expect(children).toHaveLength(1);
    // Stream error on dead helper pipes must not crash the process.
    expect(() => children[0]!.stdout.emit("error", new Error("EPIPE"))).not.toThrow();
    expect(() => children[0]!.stderr.emit("error", new Error("EPIPE"))).not.toThrow();

    manager.dispose();
    await expect(releasePromise).resolves.toBe(false);
    expect(children[0]!.kill).toHaveBeenCalledWith("SIGTERM");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects cross-root paths and intermediate symlink directories inside captureDirectory", async () => {
    expect(isPathInsideDirectory("/tmp/a", "/tmp/a/../b/file.png")).toBe(false);
    expect(isPathInsideDirectory("/tmp/a", "/tmp/a")).toBe(false);
    expect(isPathInsideDirectory("/tmp/a", "/tmp/a/file.png")).toBe(true);

    const root = makeTempDir("qooqi-w18-snap-sym-");
    const captureDir = join(root, "captures");
    const outsideDir = join(root, "outside");
    mkdirSync(captureDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const outsidePng = join(outsideDir, "secret.png");
    writeFileSync(outsidePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]));
    symlinkSync(outsideDir, join(captureDir, "escape-dir"));

    const watchChild = createFakeChild();
    const permChild = createFakeChild();
    let spawnCount = 0;
    const onError = vi.fn();
    const onCaptured = vi.fn();
    const manager = new DesktopAppSnapManager({
      platform: "darwin",
      helperPath: process.execPath,
      captureDirectory: captureDir,
      excludedBundleId: QOOQI_DEVELOPMENT_BUNDLE_ID,
      spawn: vi.fn(() => {
        spawnCount += 1;
        return spawnCount === 1 ? permChild : watchChild;
      }) as unknown as typeof ChildProcess.spawn,
      onState: vi.fn(),
      onCaptured,
      onError,
    });
    appSnapManagers.push(manager);

    const enablePromise = manager.setEnabled(true);
    await new Promise((resolve) => setImmediate(resolve));
    permChild.stdout.end(
      `${JSON.stringify({ type: "permissions", inputMonitoring: "granted", screenRecording: "granted" })}\n`,
    );
    permChild.stderr.end();
    permChild.emit("close", 0, null);
    await enablePromise;

    watchChild.stdout.write(
      `${JSON.stringify({
        type: "captured",
        id: "cap-escape",
        path: join(captureDir, "escape-dir", "secret.png"),
        name: "secret.png",
      })}\n`,
    );
    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ code: "capture-read-failed" }),
        true,
      );
    });
    expect(onCaptured).not.toHaveBeenCalled();
  });
});

describe("Wave 18 WebMCP serialized guestBridge, BrowserVault, LocalHtmlPreview & PipeServer", () => {
  it("runs serialized WebMCP bridge in isolated realm with O(N) declarative forms & depth guard", async () => {
    class FakeHTMLElement {
      hidden = false;
      focused = false;
      focus() {
        this.focused = true;
      }
    }
    class FakeInput extends FakeHTMLElement {
      disabled = false;
      required = false;
      checked = false;
      labels: unknown[] = [];
      events: string[] = [];
      constructor(
        public name: string,
        public type: string,
        public value: string,
      ) {
        super();
      }
      getAttribute() {
        return null;
      }
      dispatchEvent(event: Event) {
        this.events.push(event.type);
        return true;
      }
    }
    class FakeSelect extends FakeHTMLElement {
      disabled = false;
      required = false;
      labels: unknown[] = [];
      events: string[] = [];
      options: Array<{ value: string; textContent: string; selected: boolean }>;
      constructor(
        public name: string,
        public multiple: boolean,
        optionCount: number,
      ) {
        super();
        this.options = Array.from({ length: optionCount }, (_, i) => ({
          value: `v-${i}`,
          textContent: `Label ${i}`,
          selected: false,
        }));
      }
      getAttribute() {
        return null;
      }
      dispatchEvent(event: Event) {
        this.events.push(event.type);
        return true;
      }
    }
    class FakeTextArea extends FakeHTMLElement {
      disabled = false;
      required = false;
      value = "";
      name = "notes";
      labels: unknown[] = [];
      getAttribute() {
        return null;
      }
      dispatchEvent() {
        return true;
      }
    }

    const radioA = new FakeInput("plan", "radio", "pro");
    const radioB = new FakeInput("plan", "radio", "team");
    const multi = new FakeSelect("tags", true, 4);
    const single = new FakeSelect("region", false, 2);
    const hiddenIgnored = new FakeInput("csrf", "hidden", "tok");
    const fakeForm = {
      isConnected: true,
      elements: [radioA, radioB, multi, single, hiddenIgnored],
      getAttribute: (key: string) =>
        key === "toolname"
          ? "configurePlan"
          : key === "tooldescription"
            ? "Configure\u0000plan\u0007settings"
            : null,
      hasAttribute: () => false,
      scrollIntoView: () => {},
    };
    const fakeDocument = Object.assign(new EventTarget(), {
      documentElement: new EventTarget(),
      permissionsPolicy: { features: () => ["tools"], allowsFeature: () => true },
      querySelectorAll: () => [fakeForm],
    });
    const sandbox: Record<string, unknown> = {
      document: fakeDocument,
      navigator: {},
      location: { origin: "https://forms.example" },
      isSecureContext: true,
      HTMLInputElement: FakeInput,
      HTMLSelectElement: FakeSelect,
      HTMLTextAreaElement: FakeTextArea,
      HTMLElement: FakeHTMLElement,
      HTMLFormElement: { prototype: { submit: () => undefined } },
      MutationObserver: class {
        observe() {}
      },
      EventTarget,
      Event,
      CustomEvent,
      TextEncoder,
      DOMException,
      AbortController,
      crypto: globalThis.crypto,
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;

    Vm.runInNewContext(`(${installWebMcpBridgeInMainWorld.toString()})(false)`, sandbox);

    const bridge = sandbox.__qooqiWebMcpBridgeV1 as {
      list: () => Promise<{
        tools: Array<{
          index: number;
          signature: string;
          name: string;
          description: string;
          inputSchema: Record<string, unknown>;
        }>;
      }>;
      invoke: (index: number, signature: string, inputJson: string, id: string) => Promise<unknown>;
    };
    const listed = await bridge.list();
    expect(listed.tools).toHaveLength(1);
    expect(listed.tools[0]).toMatchObject({
      name: "configurePlan",
      description: "Configure plan settings",
      inputSchema: {
        type: "object",
        properties: {
          plan: { type: "string", enum: ["pro", "team"] },
          tags: { type: "array", items: { type: "string", enum: ["v-0", "v-1", "v-2", "v-3"] } },
          region: {
            type: "string",
            enum: ["v-0", "v-1"],
            anyOf: [
              { type: "string", const: "v-0", title: "Label 0" },
              { type: "string", const: "v-1", title: "Label 1" },
            ],
          },
        },
      },
    });
    expect(
      (listed.tools[0]!.inputSchema.properties as Record<string, unknown>).csrf,
    ).toBeUndefined();

    const invoked = await bridge.invoke(
      0,
      listed.tools[0]!.signature,
      JSON.stringify({ plan: "team", tags: ["v-1", "v-3"] }),
      "inv-1",
    );
    expect(invoked).toMatchObject({ status: "completed" });
    expect(radioA.checked).toBe(false);
    expect(radioB.checked).toBe(true);
    expect(multi.options.map((o) => o.selected)).toEqual([false, true, false, true]);

    // Deeply nested schema (> 20 levels) is rejected cleanly by short-circuiting jsonDepth.
    const mc = (
      fakeDocument as unknown as {
        modelContext: { registerTool: (tool: unknown) => Promise<void> };
      }
    ).modelContext;
    let deep: Record<string, unknown> = { type: "string" };
    for (let d = 0; d < 25; d += 1) deep = { type: "object", properties: { child: deep } };
    await expect(
      mc.registerTool({
        name: "tooDeep",
        description: "Too deep",
        inputSchema: deep,
        execute: async () => null,
      }),
    ).rejects.toMatchObject({
      name: "TypeError",
      message: "Invalid WebMCP tool definition",
    });
  });

  it("refuses symlinked preferences.json in BrowserVault and clears maps on AutomationHost dispose", async () => {
    const dir = makeTempDir("qooqi-w18-vault-");
    const realPrefs = join(dir, "real-prefs.json");
    writeFileSync(
      realPrefs,
      JSON.stringify({
        settings: { agentUse: true, offerSave: false, autosave: false },
        sources: [],
      }),
    );
    const home = join(dir, "vault-home");
    mkdirSync(home, { recursive: true });
    symlinkSync(realPrefs, join(home, "preferences.json"));

    const vault = new BrowserVault(home);
    vaults.push(vault);
    await expect(vault.snapshot()).rejects.toThrow(/Browser vault settings could not be read/i);

    const browserManager = new DesktopBrowserManager();
    managers.push(browserManager);
    const host = new DesktopBrowserAutomationHost(browserManager);
    await host.executeTool({
      sessionId: "sess-dispose",
      provider: "codex",
      threadId: ThreadId.makeUnsafe("thread-host-dispose"),
      name: "browser_status",
      arguments: { idempotencyKey: "idem-1" },
    });
    const hostInternal = host as unknown as {
      affinities: Map<string, unknown>;
      idempotency: Map<string, unknown>;
    };
    expect(hostInternal.affinities.size).toBe(1);
    expect(hostInternal.idempotency.size).toBe(1);
    await host.dispose();
    expect(hostInternal.affinities.size).toBe(0);
    expect(hostInternal.idempotency.size).toBe(0);
  });

  it("bounds LocalHtmlPreviewRegistry grants with LRU eviction", () => {
    let counter = 0;
    const registry = new LocalHtmlPreviewRegistry(() => `tok${String(counter++).padStart(4, "0")}`);
    const firstUrl = registry.toRuntimeUrl("file:///tmp/preview-0/index.html");
    for (let i = 1; i <= 260; i += 1) {
      registry.toRuntimeUrl(`file:///tmp/preview-${i}/index.html`);
    }
    const latestUrl = registry.toRuntimeUrl("file:///tmp/preview-260/index.html");
    // Oldest evicted, latest retained.
    expect(registry.toDisplayUrl(firstUrl)).toBe(firstUrl);
    expect(registry.toDisplayUrl(latestUrl)).toBe("file:///tmp/preview-260/index.html");
  });

  it("detaches did-navigate lifecycle listener on workspaceUpload WebContents destruction", async () => {
    const base = makeTempDir("qooqi-w18-upload-");
    const workspaceRoot = join(base, "ws");
    mkdirSync(workspaceRoot, { recursive: true });
    writeFileSync(join(workspaceRoot, "sample.txt"), "ok");
    const lifecycle = new EventEmitter();
    const webContents = Object.assign(lifecycle, {
      id: 77,
      isDestroyed: () => false,
      debugger: { isAttached: () => true, attach: vi.fn(), sendCommand: vi.fn(async () => ({})) },
    }) as unknown as WebContents;
    configureWorkspaceUploadForTests(webContents, { userDataRoot: join(base, "ud") });

    await uploadBrowserFiles(
      {
        threadId: ThreadId.makeUnsafe("thread-up"),
        tabId: "tab-up",
        webContents,
      },
      {
        target: { selector: 'input[type="file"]' as BrowserCssSelector },
        paths: ["sample.txt"],
      },
      workspaceRoot,
    );
    expect(lifecycle.listenerCount("did-navigate")).toBe(1);
    lifecycle.emit("destroyed");
    expect(lifecycle.listenerCount("did-navigate")).toBe(0);
  });

  it("round-trips a large response frame over BrowserHostPipeServer using single-buffer encodeFrame", async () => {
    const dir = makeTempDir("qooqi-w18-pipe-");
    const pipePath = join(dir, "host.sock");
    const capability = "a".repeat(48);
    const largePayload = "x".repeat(512 * 1024);
    const manager = new DesktopBrowserManager();
    managers.push(manager);
    const server = new BrowserHostPipeServer(manager, {
      pipePath,
      capability,
      automationHost: {
        executeTool: async () => ({ blob: largePayload }),
      },
    });
    pipeServers.push(server);
    await server.start();

    const response = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const socket = Net.createConnection(pipePath);
      const isLe = endianness() === "LE";
      const send = (msg: unknown) => {
        const body = Buffer.from(JSON.stringify(msg), "utf8");
        const hdr = Buffer.allocUnsafe(4);
        if (isLe) hdr.writeUInt32LE(body.length, 0);
        else hdr.writeUInt32BE(body.length, 0);
        socket.write(Buffer.concat([hdr, body]));
      };
      const chunks: Buffer[] = [];
      let expected = -1;
      let step = 0;
      socket.on("error", reject);
      socket.on("connect", () => {
        send({
          jsonrpc: "2.0",
          id: 1,
          method: "getInfo",
          params: { session_id: "s1", capability },
        });
      });
      socket.on("data", (chunk) => {
        chunks.push(chunk);
        const buf = Buffer.concat(chunks);
        if (buf.length < 4) return;
        expected = isLe ? buf.readUInt32LE(0) : buf.readUInt32BE(0);
        if (buf.length < 4 + expected) return;
        const parsed = JSON.parse(buf.subarray(4, 4 + expected).toString("utf8")) as Record<
          string,
          unknown
        >;
        chunks.length = 0;
        if (buf.length > 4 + expected) chunks.push(buf.subarray(4 + expected));
        step += 1;
        if (step === 1) {
          send({
            jsonrpc: "2.0",
            id: 2,
            method: "executeTool",
            params: {
              session_id: "s1",
              provider: "codex",
              thread_id: "thread-pipe",
              name: "browser_status",
              arguments: {},
            },
          });
        } else {
          socket.destroy();
          resolve(parsed);
        }
      });
    });

    expect(response).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: { blob: largePayload },
    });
  });
});
