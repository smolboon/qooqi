import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import {
  verifyDesktopPreloadBundle,
  verifyDesktopPreloadSource,
} from "./verify-desktop-preload-ipc";

const MINIMAL_VALID_PRELOAD = `
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("desktopBridge", {
  getWsUrl: () => ipcRenderer.sendSync("desktop:get-ws-url"),
  pickFolder: () => ipcRenderer.invoke("desktop:pick-folder"),
  onState: (listener) => {
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on("desktop:window-state", wrapped);
    return () => ipcRenderer.removeListener("desktop:window-state", wrapped);
  },
  windowTranslucency: "native",
});
`;

const MINIMAL_OPTIONS = {
  requiredBridgeKeys: ["getWsUrl", "pickFolder", "onState"],
  runFeatureBootPass: false,
} as const;

describe("verifyDesktopPreloadSource", () => {
  it("accepts a clean preload exposing functions over allowlisted IPC channels", () => {
    const result = verifyDesktopPreloadSource(MINIMAL_VALID_PRELOAD, "preload.js", MINIMAL_OPTIONS);

    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.exposedGlobals).toEqual(["desktopBridge"]);
    expect(result.methodPaths).toEqual(["getWsUrl", "onState", "pickFolder"]);
    expect(result.channels).toEqual([
      "desktop:get-ws-url",
      "desktop:pick-folder",
      "desktop:window-state",
    ]);
  });

  it("supplies structured synthetic args to wire-encoded and browser cache bridge methods", () => {
    const wireEncoded = `
      const { contextBridge, ipcRenderer } = require("electron");
      contextBridge.exposeInMainWorld("desktopBridge", {
        getWsUrl: () => ipcRenderer.sendSync("desktop:get-ws-url"),
        pickFolder: () => ipcRenderer.invoke("desktop:pick-folder"),
        onState: () => () => undefined,
        showContextMenu: (items) => ipcRenderer.invoke("desktop:context-menu", items.map((i) => i.id)),
        clipboard: {
          writeImagePngDataUrl: (dataUrl) => ipcRenderer.invoke("desktop:clipboard-write-image", dataUrl.trim()),
        },
        notifications: {
          show: (input) => ipcRenderer.invoke("desktop:notifications-show", input.icon),
        },
        server: {
          transcribeVoice: (input) => ipcRenderer.invoke("desktop:transcribe-voice", input.audioBase64.trim()),
        },
        browser: {
          close: (input) => ipcRenderer.invoke("desktop:browser-close", input.threadId),
          forgetThread: (input) => ipcRenderer.invoke("desktop:browser-forget-thread", input.threadId),
          hide: (input) => ipcRenderer.invoke("desktop:browser-hide", input.threadId),
          closeTab: (input) => ipcRenderer.invoke("desktop:browser-close-tab", input.threadId + ":" + input.tabId),
          capturePreview: (input) => ipcRenderer.invoke("desktop:browser-capture-preview", input.threadId + ":" + input.tabId),
        },
      });
    `;

    const result = verifyDesktopPreloadSource(wireEncoded, "preload.js", MINIMAL_OPTIONS);

    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.channels).toEqual([
      "desktop:browser-capture-preview",
      "desktop:browser-close",
      "desktop:browser-close-tab",
      "desktop:browser-forget-thread",
      "desktop:browser-hide",
      "desktop:clipboard-write-image",
      "desktop:context-menu",
      "desktop:get-ws-url",
      "desktop:notifications-show",
      "desktop:pick-folder",
      "desktop:transcribe-voice",
    ]);
  });

  it("rejects leaking raw ipcRenderer even under a benign property name", () => {
    const leaky = `
      const { contextBridge, ipcRenderer } = require("electron");
      contextBridge.exposeInMainWorld("desktopBridge", {
        getWsUrl: () => ipcRenderer.sendSync("desktop:get-ws-url"),
        pickFolder: () => ipcRenderer.invoke("desktop:pick-folder"),
        onState: () => () => undefined,
        nested: { helper: ipcRenderer },
      });
    `;

    const result = verifyDesktopPreloadSource(leaky, "preload.js", MINIMAL_OPTIONS);

    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.includes("leaks a raw Electron/Node object"))).toBe(
      true,
    );
  });

  it("rejects leaking process, Buffer, or require onto the exposed bridge", () => {
    const leaky = `
      const { contextBridge, ipcRenderer } = require("electron");
      contextBridge.exposeInMainWorld("desktopBridge", {
        getWsUrl: () => ipcRenderer.sendSync("desktop:get-ws-url"),
        pickFolder: () => ipcRenderer.invoke("desktop:pick-folder"),
        onState: () => () => undefined,
        leakedProc: process,
        leakedBufCtor: Buffer,
        leakedBufInstance: Buffer.from("secret"),
        leakedReq: require,
      });
    `;

    const result = verifyDesktopPreloadSource(leaky, "preload.js", MINIMAL_OPTIONS);

    expect(result.ok).toBe(false);
    expect(result.violations.length).toBeGreaterThanOrEqual(4);
    expect(result.violations.every((v) => v.includes("raw Electron/Node object"))).toBe(true);
  });

  it("rejects non-function scalar leaks except allowlisted metadata", () => {
    const nonFunctionLeak = `
      const { contextBridge, ipcRenderer } = require("electron");
      contextBridge.exposeInMainWorld("desktopBridge", {
        getWsUrl: () => ipcRenderer.sendSync("desktop:get-ws-url"),
        pickFolder: () => ipcRenderer.invoke("desktop:pick-folder"),
        onState: () => () => undefined,
        authToken: "secret-token",
      });
    `;

    const result = verifyDesktopPreloadSource(nonFunctionLeak, "preload.js", MINIMAL_OPTIONS);

    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.includes('leaf "authToken" must be a function'))).toBe(
      true,
    );
  });

  it("rejects disallowed IPC channels and removeAllListeners", () => {
    const badChannels = `
      const { contextBridge, ipcRenderer } = require("electron");
      contextBridge.exposeInMainWorld("desktopBridge", {
        getWsUrl: () => ipcRenderer.sendSync("desktop:get-ws-url"),
        pickFolder: () => ipcRenderer.invoke("shell:exec-arbitrary"),
        onState: () => () => ipcRenderer.removeAllListeners("desktop:window-state"),
      });
    `;

    const result = verifyDesktopPreloadSource(badChannels, "preload.js", MINIMAL_OPTIONS);

    expect(result.ok).toBe(false);
    expect(
      result.violations.some((v) => v.includes('disallowed channel "shell:exec-arbitrary"')),
    ).toBe(true);
    expect(result.violations.some((v) => v.includes("removeAllListeners"))).toBe(true);
  });

  it("rejects forbidden non-electron require() calls", () => {
    const usesFs = `
      const fs = require("node:fs");
      const { contextBridge } = require("electron");
      contextBridge.exposeInMainWorld("desktopBridge", {
        getWsUrl: () => fs.readFileSync("/etc/passwd", "utf8"),
      });
    `;

    const result = verifyDesktopPreloadSource(usesFs, "preload.js", MINIMAL_OPTIONS);

    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.includes('forbidden require("node:fs")'))).toBe(true);
  });

  it("rejects exposing unexpected globals or omitting desktopBridge", () => {
    const wrongGlobal = `
      const { contextBridge, ipcRenderer } = require("electron");
      contextBridge.exposeInMainWorld("evilBridge", {
        run: () => ipcRenderer.invoke("desktop:pick-folder"),
      });
    `;

    const result = verifyDesktopPreloadSource(wrongGlobal, "preload.js", MINIMAL_OPTIONS);

    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.includes('Unexpected global "evilBridge"'))).toBe(true);
    expect(result.violations.some((v) => v.includes('exposeInMainWorld("desktopBridge"'))).toBe(
      true,
    );
  });

  it("handles missing and empty bundle files cleanly", () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "qooqi-preload-verify-"));
    try {
      const missing = verifyDesktopPreloadBundle(path.join(scratch, "missing.js"));
      expect(missing.ok).toBe(false);
      expect(missing.violations[0]).toContain("not found");

      const emptyFile = path.join(scratch, "empty.js");
      fs.writeFileSync(emptyFile, "   \n", "utf8");
      const empty = verifyDesktopPreloadBundle(emptyFile);
      expect(empty.ok).toBe(false);
      expect(empty.violations[0]).toContain("empty");

      const validFile = path.join(scratch, "preload.js");
      fs.writeFileSync(validFile, MINIMAL_VALID_PRELOAD, "utf8");
      const valid = verifyDesktopPreloadBundle(validFile, MINIMAL_OPTIONS);
      expect(valid.ok).toBe(true);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});
