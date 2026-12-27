// FILE: verify-desktop-preload-ipc.ts
// Purpose: Evaluates the built Electron preload bundle inside an isolated node:vm context
//          to verify desktopBridge exposure, zero raw Electron/Node leaks, and IPC channel allowlisting.
// Layer: Desktop preload security & contract verification

import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import * as vm from "node:vm";

export const EXPECTED_BRIDGE_GLOBAL = "desktopBridge";

export const ALLOWED_IPC_CHANNEL_PATTERN = /^(?:desktop:[a-z0-9-]+|computerPreview\.frame)$/;

export const DEFAULT_REQUIRED_BRIDGE_KEYS = [
  "getWsUrl",
  "whenBackendReady",
  "pickFolder",
  "openExternal",
  "windowControls",
  "browser",
  "productAnalytics",
  "memoryReclamation",
  "storageMigration",
  "appSnap",
  "notifications",
  "keepAwake",
  "customTitleBar",
  "clipboard",
  "shell",
  "safariAccess",
  "audioLevel",
  "computerPreview",
  "computer",
  "server",
] as const;

const FORBIDDEN_PROPERTY_NAMES = new Set([
  "ipcRenderer",
  "contextBridge",
  "webFrame",
  "webUtils",
  "electron",
  "process",
  "Buffer",
  "require",
  "module",
  "exports",
  "global",
  "globalThis",
]);

const ALLOWED_SCALAR_PATHS: Readonly<Record<string, readonly string[]>> = {
  windowTranslucency: ["native", "compositor"],
};

export interface IpcInvocationRecord {
  readonly api:
    | "invoke"
    | "send"
    | "sendSync"
    | "on"
    | "once"
    | "removeListener"
    | "off"
    | "removeAllListeners";
  readonly channel: unknown;
}

export interface VerifyPreloadOptions {
  readonly expectedBridgeGlobal?: string;
  readonly allowedChannelPattern?: RegExp;
  readonly requiredBridgeKeys?: readonly string[];
  readonly runFeatureBootPass?: boolean;
}

export interface VerifyPreloadResult {
  readonly ok: boolean;
  readonly exposedGlobals: readonly string[];
  readonly methodPaths: readonly string[];
  readonly channels: readonly string[];
  readonly violations: readonly string[];
}

interface PassOutcome {
  readonly exposedGlobals: readonly string[];
  readonly methodPaths: readonly string[];
  readonly channels: readonly string[];
  readonly violations: readonly string[];
}

function encodeBootConfigArg(config: Record<string, unknown>): string {
  const encoded = Buffer.from(JSON.stringify(config), "utf8")
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
  return `--qooqi-boot-config=${encoded}`;
}

const SYNTHETIC_PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgo=";

function createSyntheticArgsForMethod(methodPath: string): readonly unknown[] {
  const leaf = methodPath.split(".").at(-1) ?? methodPath;
  if (methodPath === "replyQuitConfirmation") {
    return [{ requestId: "verify-req-1", phase: "ready" }];
  }
  if (methodPath === "beginQuitConfirmation") {
    return [{ requestId: "verify-req-1" }];
  }
  if (methodPath === "showContextMenu") {
    return [[{ id: "verify-item-1", label: "Verify", iconDataUrl: SYNTHETIC_PNG_DATA_URL }]];
  }
  if (methodPath === "clipboard.writeImagePngDataUrl") {
    return [SYNTHETIC_PNG_DATA_URL];
  }
  if (methodPath === "notifications.show") {
    return [{ title: "Verify", body: "Check", icon: SYNTHETIC_PNG_DATA_URL }];
  }
  if (methodPath === "server.transcribeVoice") {
    return [{ audioBase64: "AAAA", mimeType: "audio/webm" }];
  }
  if (
    methodPath === "browser.close" ||
    methodPath === "browser.forgetThread" ||
    methodPath === "browser.hide"
  ) {
    return [{ threadId: "verify-thread-1" }];
  }
  if (methodPath === "browser.closeTab" || methodPath === "browser.capturePreview") {
    return [{ threadId: "verify-thread-1", tabId: "verify-tab-1" }];
  }
  if (/^on[A-Z]/.test(leaf)) {
    return [() => undefined];
  }
  return [];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) return false;
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return false;
  return true;
}

function executeVerificationPass(
  source: string,
  filename: string,
  argv: readonly string[],
  options: Required<VerifyPreloadOptions>,
): PassOutcome {
  const violations: string[] = [];
  const exposed = new Map<string, unknown>();
  const ipcCalls: IpcInvocationRecord[] = [];
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  const recordIpc = (api: IpcInvocationRecord["api"], channel: unknown): void => {
    ipcCalls.push({ api, channel });
    if (api === "removeAllListeners") {
      violations.push(
        `ipcRenderer.removeAllListeners(${String(channel)}) is forbidden in preload; unregister individual listeners instead.`,
      );
      return;
    }
    if (typeof channel !== "string" || channel.length === 0) {
      violations.push(`ipcRenderer.${api} called with non-string channel: ${String(channel)}`);
      return;
    }
    if (!options.allowedChannelPattern.test(channel)) {
      violations.push(
        `ipcRenderer.${api} invoked disallowed channel "${channel}" (expected ${options.allowedChannelPattern}).`,
      );
    }
  };

  const mockIpcRenderer = {
    invoke: (channel: unknown, ..._args: unknown[]) => {
      recordIpc("invoke", channel);
      return Promise.resolve(undefined);
    },
    send: (channel: unknown, ..._args: unknown[]) => {
      recordIpc("send", channel);
    },
    sendSync: (channel: unknown, ..._args: unknown[]) => {
      recordIpc("sendSync", channel);
      if (channel === "desktop:get-ws-url") return "ws://127.0.0.1:0";
      if (channel === "desktop:window-translucency") return null;
      if (channel === "desktop:beta-diagnostics-enabled") return false;
      if (channel === "desktop:storage-migration-read") return null;
      return null;
    },
    on: (channel: unknown, _listener: unknown) => {
      recordIpc("on", channel);
      return mockIpcRenderer;
    },
    once: (channel: unknown, _listener: unknown) => {
      recordIpc("once", channel);
      return mockIpcRenderer;
    },
    removeListener: (channel: unknown, _listener: unknown) => {
      recordIpc("removeListener", channel);
      return mockIpcRenderer;
    },
    off: (channel: unknown, _listener: unknown) => {
      recordIpc("off", channel);
      return mockIpcRenderer;
    },
    removeAllListeners: (channel: unknown) => {
      recordIpc("removeAllListeners", channel);
      return mockIpcRenderer;
    },
  };

  const mockContextBridge = {
    exposeInMainWorld: (apiKey: unknown, api: unknown) => {
      if (typeof apiKey !== "string" || apiKey.length === 0) {
        violations.push(
          `contextBridge.exposeInMainWorld called with invalid key: ${String(apiKey)}`,
        );
        return;
      }
      if (exposed.has(apiKey)) {
        violations.push(`contextBridge.exposeInMainWorld called more than once for "${apiKey}".`);
      }
      exposed.set(apiKey, api);
    },
  };

  const mockWebFrame = {
    getZoomFactor: () => 1,
    getResourceUsage: () => ({}),
    clearCache: () => undefined,
  };

  const mockWebUtils = {
    getPathForFile: () => "",
  };

  const mockElectron = {
    contextBridge: mockContextBridge,
    ipcRenderer: mockIpcRenderer,
    webFrame: mockWebFrame,
    webUtils: mockWebUtils,
  };

  const mockProcess = {
    argv: [...argv],
    env: {},
    platform: process.platform,
    versions: { node: process.versions.node, electron: "0.0.0-verify" },
  };

  const mockRequire = (specifier: unknown): unknown => {
    if (specifier === "electron") {
      return mockElectron;
    }
    violations.push(`Preload attempted forbidden require("${String(specifier)}").`);
    throw new Error(`Forbidden require("${String(specifier)}") in preload sandbox`);
  };

  const moduleObj: { exports: Record<string, unknown> } = { exports: {} };

  const sandbox: Record<string, unknown> = {
    require: mockRequire,
    module: moduleObj,
    exports: moduleObj.exports,
    __filename: filename,
    __dirname: path.dirname(filename),
    process: mockProcess,
    Buffer,
    atob,
    btoa,
    console: {
      log: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      debug: () => undefined,
    },
    performance,
    setTimeout: (fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      const handle = setTimeout(() => {
        activeTimers.delete(handle);
        fn(...args);
      }, delay);
      activeTimers.add(handle);
      return handle;
    },
    clearTimeout: (handle: ReturnType<typeof setTimeout>) => {
      activeTimers.delete(handle);
      clearTimeout(handle);
    },
    URL,
    Uint8Array,
    ArrayBuffer,
  };

  const context = vm.createContext(sandbox);
  const vmGlobalThis = vm.runInContext("globalThis", context) as unknown;

  const forbiddenValues = new Set<unknown>([
    mockIpcRenderer,
    mockContextBridge,
    mockWebFrame,
    mockWebUtils,
    mockElectron,
    mockProcess,
    mockRequire,
    moduleObj,
    Buffer,
    process,
    vmGlobalThis,
    globalThis,
  ]);

  try {
    const script = new vm.Script(source, { filename });
    script.runInContext(context, { timeout: 5_000 });
  } catch (error) {
    violations.push(
      `Preload script threw during isolated node:vm evaluation: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const exposedGlobals = [...exposed.keys()];
  if (!exposed.has(options.expectedBridgeGlobal)) {
    violations.push(
      `Expected contextBridge.exposeInMainWorld("${options.expectedBridgeGlobal}", ...) to be called, saw: [${exposedGlobals.join(", ")}].`,
    );
  }
  for (const key of exposedGlobals) {
    if (key !== options.expectedBridgeGlobal) {
      violations.push(
        `Unexpected global "${key}" exposed via contextBridge.exposeInMainWorld (only "${options.expectedBridgeGlobal}" is allowed).`,
      );
    }
  }

  const bridge = exposed.get(options.expectedBridgeGlobal);
  const methodPaths: string[] = [];
  const methodsToInvoke: Array<{
    readonly path: string;
    readonly fn: (...args: unknown[]) => unknown;
  }> = [];

  if (bridge !== undefined) {
    if (!isPlainRecord(bridge) || forbiddenValues.has(bridge)) {
      violations.push(
        `Exposed "${options.expectedBridgeGlobal}" must be a plain object and never a raw Electron/Node object.`,
      );
    } else {
      for (const requiredKey of options.requiredBridgeKeys) {
        if (!Object.hasOwn(bridge, requiredKey)) {
          violations.push(
            `Exposed "${options.expectedBridgeGlobal}" is missing required member "${requiredKey}".`,
          );
        }
      }

      const visited = new Set<object>();
      const inspectObject = (obj: Record<string, unknown>, prefix: string): void => {
        if (visited.has(obj)) {
          violations.push(`Circular reference detected in exposed bridge at "${prefix}".`);
          return;
        }
        visited.add(obj);

        const ownKeys = Object.keys(obj);
        if (ownKeys.length === 0) {
          violations.push(`Exposed bridge namespace "${prefix}" has no methods.`);
          return;
        }

        for (const key of ownKeys) {
          const fullPath = prefix ? `${prefix}.${key}` : key;
          if (FORBIDDEN_PROPERTY_NAMES.has(key)) {
            violations.push(`Exposed bridge leaks forbidden property name "${fullPath}".`);
            continue;
          }

          const descriptor = Object.getOwnPropertyDescriptor(obj, key);
          if (descriptor && (descriptor.get || descriptor.set)) {
            violations.push(
              `Exposed bridge property "${fullPath}" must not use a getter/setter accessor.`,
            );
            continue;
          }

          const value = obj[key];
          if (
            forbiddenValues.has(value) ||
            Buffer.isBuffer(value) ||
            (typeof value === "function" && value === Buffer)
          ) {
            violations.push(`Exposed bridge leaks a raw Electron/Node object at "${fullPath}".`);
            continue;
          }

          if (typeof value === "function") {
            methodPaths.push(fullPath);
            methodsToInvoke.push({
              path: fullPath,
              fn: value as (...args: unknown[]) => unknown,
            });
            continue;
          }

          if (isPlainRecord(value)) {
            inspectObject(value, fullPath);
            continue;
          }

          const allowedValues = ALLOWED_SCALAR_PATHS[fullPath];
          if (allowedValues && typeof value === "string" && allowedValues.includes(value)) {
            continue;
          }

          violations.push(
            `Exposed bridge leaf "${fullPath}" must be a function (got ${value === null ? "null" : typeof value}).`,
          );
        }
      };

      inspectObject(bridge, "");
    }
  }

  for (const method of methodsToInvoke) {
    try {
      const result = method.fn(...createSyntheticArgsForMethod(method.path));
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        void Promise.resolve(result).catch(() => undefined);
      }
      if (typeof result === "function") {
        const teardownResult = (result as () => unknown)();
        if (teardownResult && typeof (teardownResult as PromiseLike<unknown>).then === "function") {
          void Promise.resolve(teardownResult).catch(() => undefined);
        }
      }
    } catch (error) {
      violations.push(
        `Invoking exposed bridge method "${method.path}" threw: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  for (const handle of activeTimers) {
    clearTimeout(handle);
  }
  activeTimers.clear();

  const channels = [
    ...new Set(
      ipcCalls
        .map((call) => call.channel)
        .filter((channel): channel is string => typeof channel === "string" && channel.length > 0),
    ),
  ].toSorted();

  return {
    exposedGlobals,
    methodPaths: methodPaths.toSorted(),
    channels,
    violations,
  };
}

export function verifyDesktopPreloadSource(
  source: string,
  filename = "preload.js",
  options: VerifyPreloadOptions = {},
): VerifyPreloadResult {
  const resolvedOptions: Required<VerifyPreloadOptions> = {
    expectedBridgeGlobal: options.expectedBridgeGlobal ?? EXPECTED_BRIDGE_GLOBAL,
    allowedChannelPattern: options.allowedChannelPattern ?? ALLOWED_IPC_CHANNEL_PATTERN,
    requiredBridgeKeys: options.requiredBridgeKeys ?? DEFAULT_REQUIRED_BRIDGE_KEYS,
    runFeatureBootPass: options.runFeatureBootPass ?? true,
  };

  const defaultPass = executeVerificationPass(source, filename, ["electron"], resolvedOptions);
  const allExposed = new Set(defaultPass.exposedGlobals);
  const allMethods = new Set(defaultPass.methodPaths);
  const allChannels = new Set(defaultPass.channels);
  const allViolations = [...defaultPass.violations];

  if (resolvedOptions.runFeatureBootPass) {
    const bootArg = encodeBootConfigArg({
      windowTranslucency: "native",
      betaDiagnosticsEnabled: true,
      hasStorageMigrationSnapshot: true,
      rendererIdleMemoryReclamationEnabled: true,
    });
    const featurePass = executeVerificationPass(
      source,
      filename,
      ["electron", bootArg],
      resolvedOptions,
    );
    for (const key of featurePass.exposedGlobals) allExposed.add(key);
    for (const method of featurePass.methodPaths) allMethods.add(method);
    for (const channel of featurePass.channels) allChannels.add(channel);
    for (const violation of featurePass.violations) {
      if (!allViolations.includes(violation)) {
        allViolations.push(`[feature-boot] ${violation}`);
      }
    }
  }

  if (allChannels.size === 0) {
    allViolations.push("Preload bundle exercised zero IPC channels during verification.");
  }

  return {
    ok: allViolations.length === 0,
    exposedGlobals: [...allExposed].toSorted(),
    methodPaths: [...allMethods].toSorted(),
    channels: [...allChannels].toSorted(),
    violations: allViolations,
  };
}

export function verifyDesktopPreloadBundle(
  bundlePath: string,
  options: VerifyPreloadOptions = {},
): VerifyPreloadResult {
  const resolvedPath = path.resolve(bundlePath);
  if (!fs.existsSync(resolvedPath)) {
    return {
      ok: false,
      exposedGlobals: [],
      methodPaths: [],
      channels: [],
      violations: [`Preload bundle not found at ${resolvedPath}`],
    };
  }
  const source = fs.readFileSync(resolvedPath, "utf8");
  if (source.trim().length === 0) {
    return {
      ok: false,
      exposedGlobals: [],
      methodPaths: [],
      channels: [],
      violations: [`Preload bundle at ${resolvedPath} is empty.`],
    };
  }
  return verifyDesktopPreloadSource(source, resolvedPath, options);
}

function parseCliBundlePath(argv: readonly string[]): string {
  const positional = argv.find((arg) => arg !== "--" && !arg.startsWith("-"));
  return (
    positional ?? path.resolve(import.meta.dirname, "../apps/desktop/dist-electron/preload.js")
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const bundlePath = parseCliBundlePath(process.argv.slice(2));
  const result = verifyDesktopPreloadBundle(bundlePath);
  if (!result.ok) {
    console.error(`Preload IPC verification FAILED for ${bundlePath}:`);
    for (const violation of result.violations) {
      console.error(`  - ${violation}`);
    }
    process.exit(1);
  }
  console.log(
    `Preload IPC verification passed (${bundlePath}): exposed=[${result.exposedGlobals.join(", ")}], methods=${result.methodPaths.length}, channels=${result.channels.length}.`,
  );
}
