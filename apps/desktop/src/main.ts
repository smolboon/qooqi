import * as Crypto from "node:crypto";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";

import { isKeyboardShortcutsHelpChord } from "@qooqi/shared/browserShortcuts";
import {
  QOOQI_SOURCE_DESKTOP_BUILD_MARKER,
  qooqiDesktopIdentity,
  qooqiSourceDesktopIdentity,
  resolveQooqiDesktopRuntimeFlavor,
} from "@qooqi/shared/desktopIdentity";
import { spawnProcessSync } from "@qooqi/shared/processRuntime";
import { app, safeStorage, session } from "electron";

import { BetaDiagnostics, type BetaDiagnosticsEventName } from "./betaDiagnostics";
import { getBetterwrightNetworkGuard } from "./browserAutomation/betterwrightNetworkGuard";
import { BrowserSessionRestore } from "./browserAutomation/browserSessionRestore";
import { BrowserVault } from "./browserAutomation/browserVault";
import { BrowserVaultCapture } from "./browserAutomation/browserVaultCapture";
import { createCookieSessionBackend } from "./browserAutomation/electronCookieSession";
import { BROWSER_SESSION_PARTITION, DesktopBrowserManager } from "./browserManager";
import { pruneBackendCompileCaches } from "./backendCompileCache";
import { sendBrowserAnnotationEvent, sendBrowserCopyLink, sendBrowserState } from "./browserIpc";
import { configureDesktopElectronNetwork } from "./configureElectronNetwork";
import { sweepOrphanedCuaDriversInBackground } from "./cuaDriverHost";
import { handleDesktopStdioError, isBrokenPipeError } from "./desktopProcessErrors";
import { readDesktopLanguagePreference } from "./desktopPreferences";
import { DESKTOP_UPDATE_IPC_ENV } from "./desktopUpdateControl";
import { normalizeDesktopWsUrl, resolveDesktopWsUrlFromEnv } from "./desktopWsBridge";
import { resolveHyprlandWindowControls } from "./hyprlandWindowControls";
import { initializeDesktopI18n } from "./i18n";
import { configureLinuxGpuMode, createLinuxGpuStartupTracker } from "./linuxGpuMode";
import { configureLinuxPasswordStore } from "./linuxPasswordStore";
import { parseLastLaunchVersion } from "./macIconCacheRefresh";
import { createAppIcons } from "./mainAppIcons";
import { createAppMenu } from "./mainAppMenu";
import { createAutoUpdater } from "./mainAutoUpdater";
import { createBackendLifecycle } from "./mainBackendLifecycle";
import { createCuaAndLogging } from "./mainCuaAndLogging";
import { createMainIpcHandlers } from "./mainIpcHandlers";
import {
  BundleChangedDuringStartupError,
  captureStartupBundleIdentity,
  createProtocolAndBundle,
  normalizeCommitHash,
  registerPrivilegedDesktopSchemes,
  repairBrowserProfileBeforeElectronReady,
  resolveUserDataPath,
} from "./mainProtocolAndBundle";
import {
  backendCompileCacheDir,
  createDesktopRuntimeState,
  formatErrorMessage,
  resolveAppRoot,
  safeConsoleError,
  sanitizeLogValue,
} from "./mainRuntimeState";
import { createWindowManager } from "./mainWindowManager";
import {
  embeddedDesktopMigrationRuntimeSourceDigest,
  inspectDesktopMigrationRuntimeIdentity,
} from "./migrationBundleIdentity";
import { ProductAnalytics } from "./productAnalytics";
import { registerRemoteResourceBroker } from "./remoteResourceBroker";
import { makeRunningChatsQuitGuard } from "./runningChatsQuitGuard";
import { resolveDesktopRuntimeInfo } from "./runtimeArch";
import { createElectronSafeStorageKeyStore } from "./safeStorageKeyStore";
import { sanitizeChildProcessEnv } from "./sanitizeChildEnv";
import { installShutdownSignalHandlers } from "./shutdownSignals";
import { syncShellEnvironment } from "./syncShellEnvironment";
import { parseHyprlandBlurEnabled, resolveDesktopWindowTranslucency } from "./windowMaterial";
import { ensureWindowsShellAppUserModelHelper } from "./windowsShellAppUserModel";

declare const __QOOQI_WINDOWS_UPDATER_PUBLISHER__: string;
declare const __QOOQI_STABLE_ACCOUNT_URL__: string;
declare const __QOOQI_STABLE_ACCOUNT_ISSUER__: string;

const BROWSER_SESSION_RESTORE_TIMEOUT_MS = 5_000;

const requestedSourceBuildMarker = process.env.QOOQI_SOURCE_DESKTOP_BUILD_MARKER;
if (
  requestedSourceBuildMarker !== undefined &&
  requestedSourceBuildMarker !== QOOQI_SOURCE_DESKTOP_BUILD_MARKER
) {
  throw new Error("The source desktop launcher and built main are incompatible. Rebuild Qooqi.");
}

const startupBundleIdentity = captureStartupBundleIdentity();

// Keep this before whenReady(): XDG_CONFIG_HOME and QOOQI_HOME come from this probe and an unhydrated env would relocate the user's profile.
const shellEnvironmentSync = syncShellEnvironment();

const { qooqiDesktopFlavor: packagedDesktopFlavor, qooqiCommitHash } = app.isPackaged
  ? (JSON.parse(FS.readFileSync(Path.join(app.getAppPath(), "package.json"), "utf8")) as {
      qooqiDesktopFlavor?: unknown;
      qooqiCommitHash?: unknown;
    })
  : {};
const isSourceDesktopBuild =
  requestedSourceBuildMarker === QOOQI_SOURCE_DESKTOP_BUILD_MARKER &&
  packagedDesktopFlavor === undefined;
const isDevelopment =
  (!app.isPackaged || isSourceDesktopBuild) && Boolean(process.env.VITE_DEV_SERVER_URL);
const desktopFlavor = resolveQooqiDesktopRuntimeFlavor({
  isPackaged: app.isPackaged,
  isDevelopment,
  packagedFlavor: packagedDesktopFlavor,
  requestedFlavor: process.env.QOOQI_DESKTOP_FLAVOR,
  allowDevelopmentOverride: isSourceDesktopBuild,
});
const desktopIdentity = isSourceDesktopBuild
  ? qooqiSourceDesktopIdentity(qooqiDesktopIdentity(desktopFlavor))
  : qooqiDesktopIdentity(desktopFlavor);
// Remote ignores QOOQI_HOME so a globally exported Stable home cannot make it open and migrate Stable's database.
const BASE_DIR =
  (desktopFlavor === "remote"
    ? process.env.QOOQI_REMOTE_HOME?.trim()
    : process.env.QOOQI_HOME?.trim()) ||
  Path.join(OS.homedir(), desktopIdentity.defaultHomeDirectoryName);
const STATE_DIR = Path.join(BASE_DIR, "userdata");
const DESKTOP_WINDOW_STATE_PATH = Path.join(STATE_DIR, "desktop-window-state.json");
const DESKTOP_APP_ICON_PATH = Path.join(STATE_DIR, "desktop-app-icon");
const DESKTOP_CUSTOM_TITLE_BAR_PATH = Path.join(STATE_DIR, "desktop-custom-title-bar.json");
const AGENT_CURSOR_PREFERENCE_PATH = Path.join(STATE_DIR, "agent-cursor-colors.json");
const KEEP_AWAKE_PREFERENCE_PATH = Path.join(STATE_DIR, "keep-awake.json");
const NOTCH_ISLAND_PREFERENCE_PATH = Path.join(STATE_DIR, "notch-island.json");
const DESKTOP_SCHEME = desktopIdentity.scheme;
const ROOT_DIR = Path.resolve(__dirname, "../../..");
const APP_DISPLAY_NAME = desktopIdentity.displayName;
const APP_USER_MODEL_ID = desktopIdentity.bundleId;
const LOG_DIR = Path.join(STATE_DIR, "logs");
const DESKTOP_LOG_FILE_NAME = "desktop-main.log";
const BACKEND_LOG_FILE_NAME = "server-child.log";
const APP_RUN_ID = Crypto.randomBytes(6).toString("hex");
const PRODUCT_ANALYTICS_STARTUP_AT = performance.now();
const DESKTOP_BACKEND_SHUTDOWN_TOKEN = Crypto.randomBytes(32).toString("hex");
const DESKTOP_BROWSER_HOST_CAPABILITY = Crypto.randomBytes(32).toString("base64url");
const DESKTOP_BROWSER_HOST_CAPABILITY_FD = 3;

// Electron's single-instance lock is scoped via userData on Windows/Linux; set the flavor profile first so flavors never contend.
const userDataPath = resolveUserDataPath({
  packagedDesktopFlavor,
  requestedSourceBuildMarker,
  userDataDirectoryName: desktopIdentity.userDataDirectoryName,
});
app.setPath("userData", userDataPath);
const DESKTOP_LANGUAGE_PREFERENCE_PATH = Path.join(userDataPath, "desktop-language.json");
initializeDesktopI18n(readDesktopLanguagePreference(DESKTOP_LANGUAGE_PREFERENCE_PATH), () =>
  app.isReady()
    ? app.getPreferredSystemLanguages()
    : [new Intl.DateTimeFormat().resolvedOptions().locale],
);
const hasSingleInstanceLock = app.requestSingleInstanceLock();

const productAnalytics = new ProductAnalytics({
  homeDir: BASE_DIR,
  channel: desktopFlavor === "remote" ? "remote" : "stable",
  appVersion: app.getVersion(),
  platform: process.platform,
  defaultEnabled: desktopFlavor === "production" || desktopFlavor === "remote",
});
if (hasSingleInstanceLock) productAnalytics.initialize();

const betaDiagnostics =
  desktopFlavor === "remote"
    ? new BetaDiagnostics({
        homeDir: BASE_DIR,
        flavor: desktopFlavor,
        isEnabled: () => productAnalytics.getState().enabled,
        appVersion: app.getVersion(),
        platform: process.platform,
        arch: process.arch,
        sampleMemory: () => {
          const counters = { mainRssMb: 0, rendererRssMb: 0, gpuRssMb: 0, utilityRssMb: 0 };
          for (const metric of app.getAppMetrics()) {
            const mib = metric.memory.workingSetSize / 1024;
            switch (metric.type) {
              case "Browser":
                counters.mainRssMb += mib;
                break;
              case "Tab":
                counters.rendererRssMb += mib;
                break;
              case "GPU":
                counters.gpuRssMb += mib;
                break;
              case "Utility":
                counters.utilityRssMb += mib;
                break;
            }
          }
          return counters;
        },
      })
    : null;
productAnalytics.onChange((enabled) => {
  if (enabled) betaDiagnostics?.resumeSharing();
  else betaDiagnostics?.discardQueue();
});

const trackBetaDiagnostics = (
  event: BetaDiagnosticsEventName,
  payload: Parameters<BetaDiagnostics["track"]>[1],
): void => {
  betaDiagnostics?.track(event, payload);
};

process.stdout.on("error", handleDesktopStdioError);
process.stderr.on("error", handleDesktopStdioError);

process.on("uncaughtExceptionMonitor", (error: unknown) => {
  if (!isBrokenPipeError(error)) {
    productAnalytics.track({ event: "app.crash", outcome: "failed" });
    productAnalytics.trackReliability({ code: "app.main_unhandled" });
  }
  betaDiagnostics?.trackError("main", error);
});

const annotationGuestPreload = Path.join(__dirname, "guestPreload.js");
const browserOsKeyStore = createElectronSafeStorageKeyStore({
  whenReady: () => app.whenReady(),
  safeStorage,
  platform: process.platform,
});
const browserVault = new BrowserVault(Path.join(BASE_DIR, "browser-vault"), browserOsKeyStore);
const browserVaultCapture = new BrowserVaultCapture(browserVault);

let appMenuRef: ReturnType<typeof createAppMenu> | null = null;
const browserManager = new DesktopBrowserManager({
  onRuntimeReady: (browserRuntime) => browserVaultCapture.register(browserRuntime),
  onHumanControl: (threadId) => browserVaultCapture.noteHumanActivity(threadId),
  annotationPreloadPath: annotationGuestPreload,
  beforeInputEvent: (event, input) => {
    if (
      isKeyboardShortcutsHelpChord(
        {
          type: input.type,
          key: input.key,
          code: input.code,
          meta: input.meta,
          ctrl: input.control,
          shift: input.shift,
          alt: input.alt,
          repeat: input.isAutoRepeat,
        },
        {
          isMac: process.platform === "darwin",
          isWindows: process.platform === "win32",
        },
      )
    ) {
      event.preventDefault();
      appMenuRef?.dispatchMenuAction("show-shortcuts");
      return true;
    }

    const target = appMenuRef?.resolveMenuTargetWindow()?.webContents;
    if (!target || !appMenuRef) return false;
    return (
      appMenuRef.handleDesktopPhysicalZoomShortcut(event, input, target) ||
      appMenuRef.handleDesktopZoomShortcut(event, input, target)
    );
  },
});

const desktopRuntimeInfo = resolveDesktopRuntimeInfo({
  platform: process.platform,
  processArch: process.arch,
  runningUnderArm64Translation: app.runningUnderARM64Translation === true,
});

// `transparent` cannot change after a BrowserWindow is created; on Hyprland ask the compositor once, and keep opaque if unreadable.
const desktopWindowTranslucency = resolveDesktopWindowTranslucency({
  platform: process.platform,
  env: process.env,
  readHyprlandBlurEnabled: () => {
    const result = spawnProcessSync("hyprctl", ["-j", "getoption", "decoration:blur:enabled"], {
      encoding: "utf8",
      env: sanitizeChildProcessEnv(process.env),
      timeout: 500,
    });
    return result.status === 0 ? parseHyprlandBlurEnabled(result.stdout) : null;
  },
});

const hyprlandWindowControls = resolveHyprlandWindowControls({
  platform: process.platform,
  env: process.env,
  pid: process.pid,
});

const runtime = createDesktopRuntimeState({
  config: {
    requestedSourceBuildMarker,
    packagedDesktopFlavor,
    qooqiCommitHash,
    isSourceDesktopBuild,
    isDevelopment,
    desktopFlavor,
    desktopIdentity,
    baseDir: BASE_DIR,
    stateDir: STATE_DIR,
    desktopWindowStatePath: DESKTOP_WINDOW_STATE_PATH,
    desktopAppIconPath: DESKTOP_APP_ICON_PATH,
    desktopCustomTitleBarPath: DESKTOP_CUSTOM_TITLE_BAR_PATH,
    agentCursorPreferencePath: AGENT_CURSOR_PREFERENCE_PATH,
    keepAwakePreferencePath: KEEP_AWAKE_PREFERENCE_PATH,
    notchIslandPreferencePath: NOTCH_ISLAND_PREFERENCE_PATH,
    desktopScheme: DESKTOP_SCHEME,
    rootDir: ROOT_DIR,
    appDisplayName: APP_DISPLAY_NAME,
    appUserModelId: APP_USER_MODEL_ID,
    logDir: LOG_DIR,
    desktopLogFileName: DESKTOP_LOG_FILE_NAME,
    backendLogFileName: BACKEND_LOG_FILE_NAME,
    appRunId: APP_RUN_ID,
    desktopBackendShutdownToken: DESKTOP_BACKEND_SHUTDOWN_TOKEN,
    desktopBrowserHostCapability: DESKTOP_BROWSER_HOST_CAPABILITY,
    desktopBrowserHostCapabilityFd: DESKTOP_BROWSER_HOST_CAPABILITY_FD,
    userDataPath,
    desktopLanguagePreferencePath: DESKTOP_LANGUAGE_PREFERENCE_PATH,
    hasSingleInstanceLock,
    shellEnvironmentSync,
    startupBundleIdentity,
    desktopRuntimeInfo,
    desktopWindowTranslucency,
    annotationGuestPreload,
    stableAccountUrl: __QOOQI_STABLE_ACCOUNT_URL__,
    stableAccountIssuer: __QOOQI_STABLE_ACCOUNT_ISSUER__,
    embeddedWindowsUpdaterPublisher: __QOOQI_WINDOWS_UPDATER_PUBLISHER__,
    productAnalytics,
    betaDiagnostics,
    trackBetaDiagnostics,
    browserOsKeyStore,
    browserVault,
    browserVaultCapture,
    browserManager,
    hyprlandWindowControls,
  },
  runningChatsQuitGuard: makeRunningChatsQuitGuard(),
});

browserManager.subscribe((state) => {
  sendBrowserState(runtime.mainWindow?.webContents, state);
});

browserManager.subscribeCopyLink((event) => {
  sendBrowserCopyLink(runtime.mainWindow?.webContents, event);
});

browserManager.subscribeAnnotationEvents((event) => {
  sendBrowserAnnotationEvent(runtime.mainWindow?.webContents, event);
});

let desktopHttpRuntimePromise: Promise<void> | null = null;
function ensureDesktopHttpRuntime(): Promise<void> {
  desktopHttpRuntimePromise ??= import("./httpRuntime").then(() => undefined);
  return desktopHttpRuntimePromise;
}

const appIcons = createAppIcons(runtime);

const cuaAndLogging = createCuaAndLogging(runtime, {
  readScreenLocked: () => windowManager.getScreenLockedReader(),
  initializeDesktopAppSnap: () => windowManager.initializeDesktopAppSnap(),
  onBeforeDisposePipeServer: () => windowManager.disposeNotchIslandController(),
});

const protocolAndBundle = createProtocolAndBundle(runtime, {
  writeDesktopLogHeader: cuaAndLogging.writeDesktopLogHeader,
  isUpdaterInstallPreparing: () => autoUpdater.isInstallPreparing(),
  requestGracefulAppQuit: (reason) => backendLifecycle.requestGracefulAppQuit(reason),
});

const autoUpdater = createAutoUpdater(runtime, {
  readAppUpdateYml: protocolAndBundle.readAppUpdateYml,
  writeDesktopLogHeader: cuaAndLogging.writeDesktopLogHeader,
  requestGracefulAppQuit: (reason) => backendLifecycle.requestGracefulAppQuit(reason),
  startBackend: () => backendLifecycle.startBackend(),
  stopBackendAndWaitForExit: () => backendLifecycle.stopBackendAndWaitForExit(),
  suspendCuaHost: () => cuaAndLogging.suspendCuaHost(),
  ensureInitialBackendWindowOpen: (baseUrl) =>
    backendLifecycle.ensureInitialBackendWindowOpen(baseUrl),
  hideDesktopWindowForImmediateQuit: () => windowManager.hideDesktopWindowForImmediateQuit(),
  clearUnreadNotificationBadge: () => windowManager.clearUnreadNotificationBadge(),
  getAppWindows: () => windowManager.appWindows(),
  createWindow: () => windowManager.createWindow(),
});

const appMenu = createAppMenu(runtime, {
  isMacUpdateShuttingDown: autoUpdater.isMacUpdateShuttingDown,
  isAppWindow: (window) => windowManager.isAppWindow(window),
  getAppWindows: () => windowManager.appWindows(),
  createWindow: () => windowManager.createWindow(),
  onCheckForUpdates: autoUpdater.handleCheckForUpdatesMenuClick,
});
appMenuRef = appMenu;

const windowManager = createWindowManager(runtime, {
  writeDesktopLogHeader: cuaAndLogging.writeDesktopLogHeader,
  getIconOption: appIcons.getIconOption,
  applyPersistedDesktopAppIcon: appIcons.applyPersistedDesktopAppIcon,
  resolveNotificationIconPath: appIcons.resolveNotificationIconPath,
  isMacUpdateShuttingDown: autoUpdater.isMacUpdateShuttingDown,
  isUpdaterQuitAndInstallInFlight: autoUpdater.isQuitAndInstallInFlight,
  isUpdaterInstallPreparing: autoUpdater.isInstallPreparing,
  setUpdaterWindowToRestore: autoUpdater.setUpdaterWindowToRestore,
  emitUpdateState: autoUpdater.emitUpdateState,
  attachDesktopZoomFactorSync: appMenu.attachDesktopZoomFactorSync,
  attachDesktopPhysicalZoomShortcuts: appMenu.attachDesktopPhysicalZoomShortcuts,
  confirmRunningChatsThenQuit: (reason) => backendLifecycle.confirmRunningChatsThenQuit(reason),
  repeatPendingQuitQuestion: () => backendLifecycle.repeatPendingQuitQuestion(),
  requestGracefulAppQuit: (reason) => backendLifecycle.requestGracefulAppQuit(reason),
});

const backendLifecycle = createBackendLifecycle(runtime, {
  buildBackendSpawnEnv: ({ baseEnv, compileCacheEnv, backendEntry, desktopUpdateIpcEnabled }) => ({
    ...baseEnv,
    ...compileCacheEnv,
    // A file read stuck behind a macOS privacy prompt holds a libuv worker; more workers keep DNS and crypto moving.
    UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE || "16",
    ELECTRON_RUN_AS_NODE: "1",
    QOOQI_SERVER_ENTRY: backendEntry,
    QOOQI_DESKTOP_PARENT_STDIN: "1",
    [DESKTOP_UPDATE_IPC_ENV]: desktopUpdateIpcEnabled,
  }),
  writeDesktopLogHeader: cuaAndLogging.writeDesktopLogHeader,
  writeBackendSessionBoundary: cuaAndLogging.writeBackendSessionBoundary,
  getBackendLogWriter: cuaAndLogging.getBackendLogWriter,
  restoreStdIoCaptureOnShutdown: cuaAndLogging.restoreStdIoCaptureOnShutdown,
  closeLogSinksOnShutdown: cuaAndLogging.closeLogSinksOnShutdown,
  resolveServedStaticRoot: protocolAndBundle.resolveServedStaticRoot,
  hasBrowserHostPipeServer: cuaAndLogging.hasBrowserHostPipeServer,
  getCuaHostEndpoint: cuaAndLogging.getCuaHostEndpoint,
  suspendCuaHost: cuaAndLogging.suspendCuaHost,
  resumeCuaHost: cuaAndLogging.resumeCuaHost,
  disposeBrowserHostPipeServerForShutdown: cuaAndLogging.disposeBrowserHostPipeServerForShutdown,
  startDesktopShellSetup: () => startDesktopShellSetup(),
  ensureAutoUpdaterConfigured: autoUpdater.ensureAutoUpdaterConfigured,
  isUpdaterConfigured: autoUpdater.isUpdaterConfigured,
  getUpdateState: autoUpdater.getUpdateState,
  getUpdaterInstallBlockedReason: autoUpdater.getUpdaterInstallBlockedReason,
  isUpdaterInstallPreparing: autoUpdater.isInstallPreparing,
  checkForUpdates: autoUpdater.checkForUpdates,
  downloadAvailableUpdate: autoUpdater.downloadAvailableUpdate,
  installDownloadedUpdate: autoUpdater.installDownloadedUpdate,
  canInstallUpdateFromRecovery: autoUpdater.canInstallUpdateFromRecovery,
  installLatestUpdateForMigrationRecovery: autoUpdater.installLatestUpdateForMigrationRecovery,
  deferDesktopQuitUntilUpdaterSettles: autoUpdater.deferDesktopQuitUntilUpdaterSettles,
  disposeUpdaterTimersOnShutdown: autoUpdater.disposeTimersOnShutdown,
  getAppWindows: windowManager.appWindows,
  createWindow: windowManager.createWindow,
  focusMainWindow: windowManager.focusMainWindow,
  hideDesktopWindowForImmediateQuit: windowManager.hideDesktopWindowForImmediateQuit,
});

const ipcHandlers = createMainIpcHandlers(runtime, {
  isMainRendererIpc: backendLifecycle.isMainRendererIpc,
  setMenuShortcuts: appMenu.setMenuShortcuts,
  setAttentionBadgeCount: windowManager.setAttentionBadgeCount,
  getQuickChatController: windowManager.getQuickChatController,
  disposeQuickChatController: windowManager.disposeQuickChatController,
  configureApplicationMenu: appMenu.configureApplicationMenu,
  applyWindowMaterial: windowManager.applyWindowMaterial,
  readDesktopAppIcon: appIcons.readDesktopAppIcon,
  persistDesktopAppIcon: appIcons.persistDesktopAppIcon,
  applyDesktopAppIcon: appIcons.applyDesktopAppIcon,
  readWindowControlState: windowManager.readWindowControlState,
  getDesktopCustomTitleBarState: windowManager.getDesktopCustomTitleBarState,
  getKeepAwakeController: windowManager.getKeepAwakeController,
  getNotchIslandController: windowManager.getNotchIslandController,
  publishNotchIslandSnapshot: windowManager.publishNotchIslandSnapshot,
  publishNotchIslandChat: windowManager.publishNotchIslandChat,
  setMiniChatCompactState: windowManager.setMiniChatCompactState,
  setMiniChatCompactHeightState: windowManager.setMiniChatCompactHeightState,
  openThreadFromDesktop: windowManager.openThreadFromDesktop,
  requestGracefulAppQuit: backendLifecycle.requestGracefulAppQuit,
  setCuaCursorStyle: cuaAndLogging.setCuaCursorStyle,
  subscribeComputerPreview: cuaAndLogging.subscribeComputerPreview,
  unsubscribeComputerPreview: cuaAndLogging.unsubscribeComputerPreview,
  setAudioLevelSource: cuaAndLogging.setAudioLevelSource,
  listAudioMicrophones: cuaAndLogging.listAudioMicrophones,
  ensureAutoUpdaterConfigured: autoUpdater.ensureAutoUpdaterConfigured,
  getUpdateState: autoUpdater.getUpdateState,
  checkForUpdates: autoUpdater.checkForUpdates,
  downloadAvailableUpdate: autoUpdater.downloadAvailableUpdate,
  installDownloadedUpdate: autoUpdater.installDownloadedUpdate,
  showDesktopNotification: windowManager.showDesktopNotification,
  startBrowserPerformanceLogging: cuaAndLogging.startBrowserPerformanceLogging,
  waitForBrowserHostIdle: cuaAndLogging.waitForBrowserHostIdle,
});

if (hasSingleInstanceLock) {
  cuaAndLogging.initializePackagedLogging();
}

registerPrivilegedDesktopSchemes(DESKTOP_SCHEME);

function configureAppIdentity(): void {
  app.setName(APP_DISPLAY_NAME);
  if (process.platform === "win32") {
    app.setAppUserModelId(APP_USER_MODEL_ID);
  }
}

function configureAboutPanel(): void {
  const commitHash =
    normalizeCommitHash(process.env.QOOQI_COMMIT_HASH) ?? normalizeCommitHash(qooqiCommitHash);
  app.setAboutPanelOptions({
    applicationName: APP_DISPLAY_NAME,
    applicationVersion: app.getVersion(),
    version: commitHash ?? "unknown",
    copyright: `© ${new Date().getFullYear()} Qooqi`,
  });
}

if (hasSingleInstanceLock) {
  repairBrowserProfileBeforeElectronReady(userDataPath);
}

configureAppIdentity();
configureDesktopElectronNetwork(app.commandLine, app.isReady());
configureLinuxPasswordStore({
  commandLine: app.commandLine,
  isReady: app.isReady(),
  platform: process.platform,
  env: process.env,
  argv: process.argv,
});
configureLinuxGpuMode({
  commandLine: app.commandLine,
  isReady: app.isReady(),
  platform: process.platform,
  userDataDir: userDataPath,
  argv: process.argv,
});
const linuxGpuStartupTracker = createLinuxGpuStartupTracker({
  platform: process.platform,
  userDataDir: userDataPath,
});

const browserEngineFeatures = new Set([
  ...app.commandLine.getSwitchValue("enable-features").split(",").filter(Boolean),
  "WebMCPTesting",
  "DevToolsWebMCPSupport",
]);
app.commandLine.appendSwitch("enable-features", [...browserEngineFeatures].join(","));

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    windowManager.focusMainWindow();
  });
}

let deferredStartupWorkStarted = false;

function scheduleDeferredDesktopStartupWork(): void {
  if (deferredStartupWorkStarted || runtime.isQuitting) return;
  const window = runtime.mainWindow;
  if (!window || window.isDestroyed() || window.isVisible()) {
    setImmediate(startDeferredDesktopStartupWork);
    return;
  }
  const fallback = setTimeout(startDeferredDesktopStartupWork, 1500);
  fallback.unref();
  window.once("ready-to-show", () => {
    clearTimeout(fallback);
    setImmediate(startDeferredDesktopStartupWork);
  });
}

function startDeferredDesktopStartupWork(): void {
  if (deferredStartupWorkStarted || runtime.isQuitting) {
    return;
  }
  deferredStartupWorkStarted = true;

  startDesktopShellSetup();
  windowManager.getKeepAwakeController();
  app.once("will-quit", () => {
    windowManager.disposeKeepAwakeController();
  });
  void pruneBackendCompileCaches(backendCompileCacheDir(STATE_DIR));
  if (process.platform === "darwin" || process.platform === "linux") {
    void sweepOrphanedCuaDriversInBackground();
  }
}

function startDesktopShellSetup(): void {
  if (runtime.desktopShellSetupStarted || runtime.isQuitting) {
    return;
  }
  runtime.desktopShellSetupStarted = true;

  appMenu.configureApplicationMenu();
  configureAboutPanel();
  if (process.platform === "win32") {
    try {
      ensureWindowsShellAppUserModelHelper(Path.join(STATE_DIR, "taskbar-icons"));
    } catch (error) {
      console.warn(
        `[desktop] Failed to prepare Windows shell icon helper: ${formatErrorMessage(error)}`,
      );
    }
  }
  appIcons.syncLinuxAppImageIntegration();
  appIcons.applyInitialMacDockIcon();
  appIcons.registerMacAppearanceIconSync();
  appIcons.refreshMacIconCacheOnVersionChange();
  protocolAndBundle.startBundleSwapWatcher();

  void ensureDesktopHttpRuntime()
    .then(() => {
      if (runtime.isQuitting) return;
      productAnalytics.start();
      productAnalytics.track({ event: "app.open", outcome: "succeeded" });
      if (betaDiagnostics) {
        betaDiagnostics.start();
        const previousLaunchVersion = parseLastLaunchVersion(
          appIcons.readLaunchVersionRecordContents(),
        );
        trackBetaDiagnostics("app.start", {
          kind: "lifecycle",
          osVersion: process.getSystemVersion(),
          locale: app.getLocale(),
        });
        if (previousLaunchVersion !== null && previousLaunchVersion !== app.getVersion()) {
          trackBetaDiagnostics("update.installed", {
            kind: "update",
            outcome: "ok",
            targetVersion: app.getVersion(),
          });
        }
      }
      return autoUpdater.ensureAutoUpdaterConfigured();
    })
    .catch((error) => {
      console.warn(
        `[desktop] Deferred startup initialization warning: ${formatErrorMessage(error)}`,
      );
    });
}

let earlyBackendPreparedPromise: Promise<void> | null = null;
let wireEarlyBrowserToolsReady: ((ready: Promise<void>) => void) | null = null;

function canStartBackendBeforeAppReady(): boolean {
  if (process.platform === "linux" || backendLifecycle.isDesktopMigrationRecoveryPending()) {
    return false;
  }
  try {
    return (
      inspectDesktopMigrationRuntimeIdentity({
        appRoot: resolveAppRoot(ROOT_DIR),
        isPackaged: app.isPackaged,
        embeddedDigest: embeddedDesktopMigrationRuntimeSourceDigest(),
      }) === null
    );
  } catch {
    return false;
  }
}

function startEarlyBackendIfEligible(): void {
  if (!canStartBackendBeforeAppReady()) {
    return;
  }
  const deferredBrowserToolsReady = new Promise<void>((resolve) => {
    wireEarlyBrowserToolsReady = (readyPromise) => {
      readyPromise.then(resolve, () => undefined);
    };
  });
  runtime.backendAuthToken = Crypto.randomBytes(24).toString("hex");
  runtime.desktopStartupBlockedForDatabaseRestore = false;
  earlyBackendPreparedPromise = Promise.all([
    backendLifecycle.reserveBackendEndpoint("early-bootstrap"),
    cuaAndLogging.ensureBrowserHostPipeServer(deferredBrowserToolsReady).catch((error) => {
      console.warn("[Qooqi browser] Failed to start browser host pipe", error);
    }),
    cuaAndLogging.startCuaHost({ deferLifecycle: true }),
  ])
    .then(() => {
      cuaAndLogging.writeDesktopLogHeader("early-bootstrap backend start requested");
      backendLifecycle.startBackend();
    })
    .catch((error) => {
      if (error instanceof BundleChangedDuringStartupError) {
        return;
      }
      throw error;
    });
  earlyBackendPreparedPromise.catch(() => undefined);
}

async function bootstrap(browserNetworkGuardReady: Promise<void>): Promise<void> {
  cuaAndLogging.writeDesktopLogHeader("bootstrap start");
  const earlyBackendStart = earlyBackendPreparedPromise;

  if (earlyBackendStart === null) {
    if (!(await backendLifecycle.requireCurrentDesktopMigrationBundle())) {
      return;
    }

    const migrationRecoveryOutcome = await backendLifecycle.handleDesktopMigrationRecovery();
    if (migrationRecoveryOutcome !== "continue") {
      return;
    }

    runtime.backendAuthToken = Crypto.randomBytes(24).toString("hex");
  }

  runtime.browserSessionRestore = new BrowserSessionRestore(
    Path.join(BASE_DIR, "browser-session-restore"),
    createCookieSessionBackend(BROWSER_SESSION_PARTITION),
    browserOsKeyStore,
  );
  app.once("will-quit", () => runtime.browserSessionRestore?.dispose());
  const browserSessionRestored = backendLifecycle.runBrowserSessionOperation(
    runtime.browserSessionRestore,
    "initialize",
    BROWSER_SESSION_RESTORE_TIMEOUT_MS,
  );
  const browserToolsReady = browserNetworkGuardReady.then(
    () => browserSessionRestored,
    () => new Promise<void>(() => undefined),
  );
  if (wireEarlyBrowserToolsReady) {
    const wire = wireEarlyBrowserToolsReady;
    wireEarlyBrowserToolsReady = null;
    wire(browserToolsReady);
  }

  if (earlyBackendStart !== null) {
    await earlyBackendStart;
    cuaAndLogging.attachDeferredCuaHostLifecycle();
  } else {
    await Promise.all([
      backendLifecycle.reserveBackendEndpoint("bootstrap"),
      cuaAndLogging.ensureBrowserHostPipeServer(browserToolsReady).catch((error) => {
        console.warn("[Qooqi browser] Failed to start browser host pipe", error);
      }),
      cuaAndLogging.startCuaHost(),
    ]);
  }

  if (runtime.isQuitting || runtime.desktopStartupBlockedForDatabaseRestore) return;
  if (!runtime.backendProcess) {
    backendLifecycle.startBackend();
    cuaAndLogging.writeDesktopLogHeader("bootstrap backend start requested");
  }

  windowManager.configureMediaPermissions();
  windowManager.initializeDesktopAppSnap();
  ipcHandlers.registerIpcHandlers(() => browserToolsReady);
  // Start the saved notch island at launch (macOS Beta only; inert elsewhere).
  windowManager.getNotchIslandController();
  const disposeRemoteResources = registerRemoteResourceBroker({
    trustedRenderer: () =>
      runtime.mainWindow && !runtime.mainWindow.isDestroyed()
        ? runtime.mainWindow.webContents
        : null,
    trustedOrigin: () =>
      isDevelopment ? process.env.VITE_DEV_SERVER_URL! : desktopIdentity.entryUrl,
    backendWsUrl: () =>
      normalizeDesktopWsUrl(runtime.backendWsUrl) ?? resolveDesktopWsUrlFromEnv(process.env),
  });
  app.once("will-quit", disposeRemoteResources);
  cuaAndLogging.writeDesktopLogHeader("bootstrap ipc handlers registered");

  runtime.desktopWindowIpcReady = true;
  backendLifecycle.ensureInitialBackendWindowOpen(runtime.backendHttpUrl);
  scheduleDeferredDesktopStartupWork();
}

app.on("before-quit", (event) => {
  cuaAndLogging.writeDesktopLogHeader("before-quit received");
  if (runtime.desktopShutdownComplete) {
    return;
  }

  if (autoUpdater.handleBeforeQuitUpdaterHandoff(event)) {
    return;
  }

  if (runtime.runningChatsQuitGuard.hasPendingAsk()) {
    event.preventDefault();
    backendLifecycle.repeatPendingQuitQuestion();
    return;
  }

  event.preventDefault();
  void backendLifecycle.confirmRunningChatsThenQuit("before-quit");
});

if (hasSingleInstanceLock) {
  startEarlyBackendIfEligible();
  app
    .whenReady()
    .then(async () => {
      const browserNetworkGuardReady = getBetterwrightNetworkGuard(
        session.fromPartition(BROWSER_SESSION_PARTITION),
      ).initialize();
      browserNetworkGuardReady.catch(() => undefined);

      try {
        protocolAndBundle.registerDesktopProtocol();
      } catch (error) {
        if (error instanceof BundleChangedDuringStartupError) {
          protocolAndBundle.restartAfterStartupBundleSwap(error);
          return;
        }
        throw error;
      }

      void bootstrap(browserNetworkGuardReady).catch((error) => {
        backendLifecycle.handleFatalStartupError("bootstrap", error);
      });
      await browserNetworkGuardReady;
      linuxGpuStartupTracker.armCleanStartupTimer();
      app.once("will-quit", () => {
        linuxGpuStartupTracker.dispose();
      });
      cuaAndLogging.writeDesktopLogHeader("app ready");
      productAnalytics.track({
        event: "performance.startup",
        outcome: "succeeded",
        durationMs: Math.min(
          86_400_000,
          Math.round(performance.now() - PRODUCT_ANALYTICS_STARTUP_AT),
        ),
      });

      app.on("browser-window-blur", () => {
        autoUpdater.markDesktopAppBackgrounded();
      });

      if (betaDiagnostics) {
        app.on("child-process-gone", (_event, details) => {
          if (runtime.isQuitting || details.reason === "clean-exit") return;
          trackBetaDiagnostics("app.child-process-crash", {
            kind: "crash",
            processType: details.type,
            reason: details.reason,
          });
        });
      }

      app.on("browser-window-focus", () => {
        autoUpdater.handleDesktopAppForegrounded();
      });

      app.on("activate", () => {
        if (runtime.desktopStartupBlockedForDatabaseRestore || runtime.isQuitting) {
          return;
        }
        autoUpdater.handleDesktopAppForegrounded();
        if (windowManager.appWindows().length === 0) {
          backendLifecycle.ensureInitialBackendWindowOpen(runtime.backendHttpUrl);
          return;
        }
        windowManager.focusMainWindow();
      });
    })
    .catch((error) => {
      backendLifecycle.handleFatalStartupError("whenReady", error);
    });
}

app.on("child-process-gone", (_event, details) => {
  if (details.reason === "clean-exit") return;
  if (!runtime.isQuitting) {
    linuxGpuStartupTracker.recordChildProcessGone(details);
  }
  const attributes = [
    `type=${details.type}`,
    `reason=${details.reason}`,
    `exitCode=${details.exitCode}`,
    ...(details.serviceName ? [`service=${details.serviceName}`] : []),
    ...(details.name ? [`name=${sanitizeLogValue(details.name)}`] : []),
  ].join(" ");
  cuaAndLogging.writeDesktopLogHeader(`child process gone ${attributes}`);
  safeConsoleError(`[desktop] child process gone (${attributes})`);
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

if (process.platform !== "win32") {
  process.on("uncaughtException", (error: unknown) => {
    if (!isBrokenPipeError(error)) {
      throw error;
    }
    if (runtime.desktopShutdownPromise) return;
    cuaAndLogging.writeDesktopLogHeader("EPIPE received");
    backendLifecycle.requestGracefulAppQuit("EPIPE");
  });

  installShutdownSignalHandlers(app.whenReady(), (signal) => {
    if (runtime.desktopShutdownPromise) return;
    cuaAndLogging.writeDesktopLogHeader(`${signal} received`);
    backendLifecycle.requestGracefulAppQuit(signal);
  });
}
