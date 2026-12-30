import type * as ChildProcess from "node:child_process";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";

import type { DesktopTheme } from "@qooqi/contracts";
import type { QooqiDesktopFlavor, QooqiDesktopIdentity } from "@qooqi/shared/desktopIdentity";
import { app, shell } from "electron";

import type { DesktopAppSnapManager } from "./appSnapManager";
import { resolveBackendCompileCacheDir } from "./backendCompileCache";
import { resolveBackendNodeArgs } from "./backendNodeOptions";
import type { BetaDiagnostics, BetaDiagnosticsEventName } from "./betaDiagnostics";
import type { BrowserSessionRestore } from "./browserAutomation/browserSessionRestore";
import type { BrowserVault } from "./browserAutomation/browserVault";
import type { BrowserVaultCapture } from "./browserAutomation/browserVaultCapture";
import type { DesktopBrowserManager } from "./browserManager";
import type { BundleSignature } from "./bundleSwapDetection";
import { isBrokenPipeError } from "./desktopProcessErrors";
import { DESKTOP_IPC_CHANNELS } from "./ipcChannels";
import type { ProductAnalytics } from "./productAnalytics";
import type { resolveDesktopRuntimeInfo } from "./runtimeArch";
import type { createElectronSafeStorageKeyStore } from "./safeStorageKeyStore";
import type { makeRunningChatsQuitGuard } from "./runningChatsQuitGuard";
import type { resolveHyprlandWindowControls } from "./hyprlandWindowControls";
import type { syncShellEnvironment } from "./syncShellEnvironment";
import type { DesktopWindowTranslucency } from "@qooqi/contracts";

export const IPC = DESKTOP_IPC_CHANNELS;
export const BACKEND_MAX_OLD_SPACE_ENV_KEYS = ["QOOQI_BACKEND_MAX_OLD_SPACE_MB"] as const;

export interface BundleIdentity {
  readonly path: string;
  readonly signature: BundleSignature | null;
}

export interface DesktopRuntimeConfig {
  readonly requestedSourceBuildMarker: string | undefined;
  readonly packagedDesktopFlavor: unknown;
  readonly qooqiCommitHash: unknown;
  readonly isSourceDesktopBuild: boolean;
  readonly isDevelopment: boolean;
  readonly desktopFlavor: QooqiDesktopFlavor;
  readonly desktopIdentity: QooqiDesktopIdentity;
  readonly baseDir: string;
  readonly stateDir: string;
  readonly desktopWindowStatePath: string;
  readonly desktopAppIconPath: string;
  readonly desktopCustomTitleBarPath: string;
  readonly agentCursorPreferencePath: string;
  readonly keepAwakePreferencePath: string;
  readonly notchIslandPreferencePath: string;
  readonly desktopScheme: string;
  readonly rootDir: string;
  readonly appDisplayName: string;
  readonly appUserModelId: string;
  readonly logDir: string;
  readonly desktopLogFileName: string;
  readonly backendLogFileName: string;
  readonly appRunId: string;
  readonly desktopBackendShutdownToken: string;
  readonly desktopBrowserHostCapability: string;
  readonly desktopBrowserHostCapabilityFd: number;
  readonly userDataPath: string;
  readonly desktopLanguagePreferencePath: string;
  readonly hasSingleInstanceLock: boolean;
  readonly shellEnvironmentSync: ReturnType<typeof syncShellEnvironment>;
  readonly startupBundleIdentity: BundleIdentity | null;
  readonly desktopRuntimeInfo: ReturnType<typeof resolveDesktopRuntimeInfo>;
  readonly desktopWindowTranslucency: DesktopWindowTranslucency | null;
  readonly annotationGuestPreload: string;
  readonly stableAccountUrl: string;
  readonly stableAccountIssuer: string;
  readonly embeddedWindowsUpdaterPublisher: string;
  readonly productAnalytics: ProductAnalytics;
  readonly betaDiagnostics: BetaDiagnostics | null;
  readonly trackBetaDiagnostics: (
    event: BetaDiagnosticsEventName,
    payload: Parameters<BetaDiagnostics["track"]>[1],
  ) => void;
  readonly browserOsKeyStore: ReturnType<typeof createElectronSafeStorageKeyStore>;
  readonly browserVault: BrowserVault;
  readonly browserVaultCapture: BrowserVaultCapture;
  readonly browserManager: DesktopBrowserManager;
  readonly hyprlandWindowControls: ReturnType<typeof resolveHyprlandWindowControls>;
}

export interface DesktopRuntimeState {
  readonly config: DesktopRuntimeConfig;
  mainWindow: Electron.BrowserWindow | null;
  cancelPendingMainWindowHide: (() => void) | null;
  backendProcess: ChildProcess.ChildProcess | null;
  backendPort: number;
  backendAuthToken: string;
  backendHttpUrl: string;
  backendWsUrl: string;
  desktopWindowIpcReady: boolean;
  backendInitialWindowOpenInFlight: Promise<void> | null;
  isQuitting: boolean;
  desktopShutdownPromise: Promise<void> | null;
  desktopShutdownComplete: boolean;
  desktopStartupBlockedForDatabaseRestore: boolean;
  readonly runningChatsQuitGuard: ReturnType<typeof makeRunningChatsQuitGuard>;
  browserSessionRestore: BrowserSessionRestore | undefined;
  appSnapManager: DesktopAppSnapManager | null;
  desktopShellSetupStarted: boolean;
}

export function createDesktopRuntimeState(input: {
  readonly config: DesktopRuntimeConfig;
  readonly runningChatsQuitGuard: ReturnType<typeof makeRunningChatsQuitGuard>;
}): DesktopRuntimeState {
  return {
    config: input.config,
    mainWindow: null,
    cancelPendingMainWindowHide: null,
    backendProcess: null,
    backendPort: 0,
    backendAuthToken: "",
    backendHttpUrl: "",
    backendWsUrl: "",
    desktopWindowIpcReady: false,
    backendInitialWindowOpenInFlight: null,
    isQuitting: false,
    desktopShutdownPromise: null,
    desktopShutdownComplete: false,
    desktopStartupBlockedForDatabaseRestore: false,
    runningChatsQuitGuard: input.runningChatsQuitGuard,
    browserSessionRestore: undefined,
    appSnapManager: null,
    desktopShellSetupStarted: false,
  };
}

export function logTimestamp(): string {
  return new Date().toISOString();
}

export function logScope(appRunId: string, scope: string): string {
  return `${scope} run=${appRunId}`;
}

export function sanitizeLogValue(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function safeConsoleError(...args: Parameters<typeof console.error>): void {
  try {
    console.error(...args);
  } catch (error: unknown) {
    if (!isBrokenPipeError(error)) {
      throw error;
    }
  }
}

export function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export function getSafeExternalUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    return null;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return null;
  }

  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    return null;
  }

  return parsedUrl.toString();
}

export function getSafeTheme(rawTheme: unknown): DesktopTheme | null {
  if (rawTheme === "light" || rawTheme === "dark" || rawTheme === "system") {
    return rawTheme;
  }

  return null;
}

export function resolveAppRoot(rootDir: string): string {
  if (!app.isPackaged) {
    return rootDir;
  }
  return app.getAppPath();
}

export function resolveAppSnapHelperPath(): string {
  if (app.isPackaged) {
    return Path.resolve(process.resourcesPath, "..", "Helpers", "qooqi-appsnap-helper");
  }
  return Path.resolve(__dirname, "..", ".electron-runtime", "appsnap", "qooqi-appsnap-helper");
}

export function resolveBackendEntry(rootDir: string): string {
  return Path.join(resolveAppRoot(rootDir), "apps/server/dist/index.mjs");
}

export function resolveBackendCwd(rootDir: string): string {
  if (!app.isPackaged) {
    return resolveAppRoot(rootDir);
  }
  return OS.homedir();
}

export function backendCompileCacheDir(stateDir: string): string {
  return resolveBackendCompileCacheDir(stateDir, app.getVersion());
}

export function backendNodeArgs(): string[] {
  const configuredMaxOldSpaceMb =
    BACKEND_MAX_OLD_SPACE_ENV_KEYS.map((key) => process.env[key]).find(
      (value) => value !== undefined && value.trim().length > 0,
    ) ?? null;
  return resolveBackendNodeArgs({
    configuredMaxOldSpaceMb,
    existingNodeOptions: process.env.NODE_OPTIONS,
    totalMemoryBytes: OS.totalmem(),
  });
}

export async function openDesktopLogDirectory(logDir: string): Promise<void> {
  try {
    await FS.promises.mkdir(logDir, { recursive: true });
    const errorMessage = await shell.openPath(logDir);
    if (errorMessage.trim().length > 0) {
      throw new Error(errorMessage);
    }
  } catch (error) {
    safeConsoleError(`[desktop] failed to open log directory: ${formatErrorMessage(error)}`);
  }
}
