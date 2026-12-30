import * as ChildProcess from "node:child_process";
import * as FS from "node:fs";
import * as Path from "node:path";

import type { DesktopWindowButtonLayout, DesktopWindowState } from "@qooqi/contracts";
import { DESKTOP_MINI_CHAT_WINDOW_NAME } from "@qooqi/contracts";
import {
  isBetaFeatureEnabled,
  MATES_BETA_FEATURE,
  NOTCH_ISLAND_BETA_FEATURE,
} from "@qooqi/shared/betaFeatures";
import { getMacTrafficLightPosition } from "@qooqi/shared/desktopChrome";
import { isQuickChatAvailable } from "@qooqi/shared/quickChat";
import {
  app,
  BrowserWindow,
  type BrowserWindowConstructorOptions,
  dialog,
  globalShortcut,
  Menu,
  type MenuItemConstructorOptions,
  nativeImage,
  nativeTheme,
  Notification,
  powerMonitor,
  powerSaveBlocker,
  screen,
  session,
  shell,
  systemPreferences,
} from "electron";

import { resolveAppBadgeCount } from "./appBadge";
import {
  APP_SNAP_SETTINGS_PANE_URLS,
  sendAppSnapCaptured,
  sendAppSnapError,
  sendAppSnapPermissionGuideState,
  sendAppSnapState,
} from "./appSnapIpc";
import { DesktopAppSnapManager } from "./appSnapManager";
import { attachBetaRendererDiagnostics } from "./betaRendererDiagnostics";
import { hardenBrowserAnnotationWebviewPreferences } from "./browserAnnotations/webviewSecurity";
import { BROWSER_SESSION_PARTITION } from "./browserManager";
import { isClipboardWritePermission } from "./clipboardPermissions";
import {
  readCustomTitleBarSettings,
  resolveDesktopCustomTitleBarState,
  resolveDesktopTitleBarFrameOptions,
} from "./desktopCustomTitleBar";
import { resolveQooqiStorageSnapshotPath } from "./desktopStorageMigration";
import { t, translateNativeMenuRoles } from "./i18n";
import {
  createKeepAwakeController,
  type KeepAwakeController,
  readKeepAwakePreference,
  writeKeepAwakePreference,
} from "./keepAwake";
import { readLinuxWindowButtonLayout } from "./linuxWindowButtonLayout";
import {
  type DesktopRuntimeState,
  formatErrorMessage,
  getSafeExternalUrl,
  IPC,
  openDesktopLogDirectory,
  resolveAppSnapHelperPath,
  safeConsoleError,
} from "./mainRuntimeState";
import { isTrustedMediaPermissionRequest } from "./mediaPermissions";
import {
  attachMiniChatWindow,
  MINI_CHAT_COMPACT_SIZE,
  resolveMiniChatWindowOptions,
  setMiniChatCompact,
  setMiniChatCompactHeight,
} from "./miniChatWindow";
import {
  createNotchIslandController,
  type NotchIslandController,
  NotchIslandHost,
  readNotchIslandPreference,
  writeNotchIslandPreference,
} from "./notchIsland";
import {
  EMPTY_NOTCH_ISLAND_SNAPSHOT,
  sanitizeNotchIslandChat,
  sanitizeNotchIslandSnapshot,
} from "./notchIslandSnapshot";
import { createDesktopNotificationRetainer } from "./notificationRetention";
import { QuickChatController, quickChatWindowBounds } from "./quickChatShortcut";
import {
  RENDERER_MAX_AUTOMATIC_RELOADS,
  RendererCrashPolicy,
  type RendererCrashResponse,
} from "./rendererCrashRecovery";
import { attachAppSubframeNavigationGuard } from "./subframeNavigationGuard";
import { shouldDeferDesktopWindowClose, shouldHideMainWindowOnClose } from "./backendShutdown";
import {
  createWindowMaterialApplier,
  MAC_WINDOW_VIBRANCY,
  type WindowMaterialAddon,
} from "./windowMaterial";
import {
  readDesktopWindowState,
  resolveVisibleWindowBounds,
  writeDesktopWindowState,
} from "./windowState";
import { attachWindowSwipeForwarding } from "./windowSwipe";

const HYPRLAND_STATE_REFRESH_DELAY_MS = 150;

function isMainWindowForeground(window: BrowserWindow | null): boolean {
  if (!window || window.isDestroyed()) {
    return false;
  }
  return window.isVisible() && !window.isMinimized() && window.isFocused();
}

function canSendAppSnapEvent(window: BrowserWindow | null): window is BrowserWindow {
  return Boolean(
    window &&
    !window.isDestroyed() &&
    !window.webContents.isDestroyed() &&
    !window.webContents.isLoadingMainFrame(),
  );
}

export interface WindowManagerDeps {
  readonly writeDesktopLogHeader: (message: string) => void;
  readonly getIconOption: () => { icon: string } | Record<string, never>;
  readonly applyPersistedDesktopAppIcon: (
    window?: BrowserWindow | null,
    options?: { reregisterTaskbarButton?: boolean; flushShellIconCache?: boolean },
  ) => Promise<void>;
  readonly resolveNotificationIconPath: () => string | null;
  readonly isMacUpdateShuttingDown: () => boolean;
  readonly isUpdaterQuitAndInstallInFlight: () => boolean;
  readonly isUpdaterInstallPreparing: () => boolean;
  readonly setUpdaterWindowToRestore: (window: BrowserWindow) => void;
  readonly emitUpdateState: () => void;
  readonly attachDesktopZoomFactorSync: (window: BrowserWindow) => void;
  readonly attachDesktopPhysicalZoomShortcuts: (window: BrowserWindow) => void;
  readonly confirmRunningChatsThenQuit: (reason: string) => Promise<void>;
  readonly repeatPendingQuitQuestion: () => void;
  readonly requestGracefulAppQuit: (reason: string) => void;
}

export function createWindowManager(runtime: DesktopRuntimeState, deps: WindowManagerDeps) {
  const { config } = runtime;

  let customTitleBarActive = false;
  let roundedCornersActive = true;
  let windowButtonLayoutRead: Promise<DesktopWindowButtonLayout | null> | null = null;
  let windowMaterialAddon: WindowMaterialAddon | null | undefined;
  const rendererCrashPolicy = new RendererCrashPolicy();
  let rendererCrashDialogInFlight: Promise<void> | null = null;
  let unreadBackgroundNotificationCount = 0;
  let attentionBadgeCount = 0;
  const desktopNotificationRetainer = createDesktopNotificationRetainer<Notification>();
  let keepAwakeController: KeepAwakeController | undefined;
  let notchIslandController: NotchIslandController | undefined;
  const notchIslandSnapshotSenders = new WeakSet<Electron.WebContents>();
  /** The notch island's mini chat window, while one is open. */
  let miniChatWindow: BrowserWindow | null = null;
  let quickChatController: QuickChatController | null = null;
  /** Where the next mini chat opens compact; read once when the page opens the window. */
  let pendingQuickChatBounds: Electron.Rectangle | null = null;
  /** Whether the open mini chat is compact: a new chat with no message yet. */
  let miniChatCompact = false;

  async function readWindowControlState(window: BrowserWindow): Promise<DesktopWindowState> {
    const hyprlandIsMaximized = await config.hyprlandWindowControls?.readIsMaximized();
    return {
      isMaximized: hyprlandIsMaximized ?? window.isMaximized(),
      isFullscreen: window.isFullScreen(),
    };
  }

  function emitDesktopWindowState(window: BrowserWindow | null = runtime.mainWindow): void {
    if (!window || window.isDestroyed()) return;
    void readWindowControlState(window).then((state) => {
      if (!window.isDestroyed()) window.webContents.send(IPC.windowState, state);
    });
  }

  function loadWindowMaterialAddon(): WindowMaterialAddon | null {
    if (windowMaterialAddon !== undefined) return windowMaterialAddon;
    const addonPath = app.isPackaged
      ? Path.resolve(process.resourcesPath, "..", "Frameworks", "qooqi-window-material.node")
      : Path.resolve(
          __dirname,
          "..",
          ".electron-runtime",
          "window-material",
          "qooqi-window-material.node",
        );
    try {
      const addonModule: { exports: Partial<WindowMaterialAddon> } = { exports: {} };
      process.dlopen(addonModule, addonPath);
      const { setBackgroundBlurRadius, readScreenLocked } = addonModule.exports;
      if (typeof setBackgroundBlurRadius !== "function") {
        throw new Error("setBackgroundBlurRadius export is missing");
      }
      windowMaterialAddon = {
        setBackgroundBlurRadius,
        ...(typeof readScreenLocked === "function" ? { readScreenLocked } : {}),
      };
    } catch (error) {
      console.warn(
        `[desktop] Window blur addon unavailable, keeping vibrancy: ${formatErrorMessage(error)}`,
      );
      windowMaterialAddon = null;
    }
    return windowMaterialAddon;
  }

  const applyWindowMaterial = createWindowMaterialApplier(loadWindowMaterialAddon);

  function resolveAppSnapAppBundlePath(): string {
    let directory = Path.dirname(app.getPath("exe"));
    while (directory !== Path.dirname(directory)) {
      if (directory.endsWith(".app")) return directory;
      directory = Path.dirname(directory);
    }
    return app.getPath("exe");
  }

  function syncUnreadNotificationBadge(): void {
    app.setBadgeCount(resolveAppBadgeCount(unreadBackgroundNotificationCount, attentionBadgeCount));
  }

  function incrementUnreadNotificationBadge(): void {
    unreadBackgroundNotificationCount = Math.min(unreadBackgroundNotificationCount + 1, 99);
    syncUnreadNotificationBadge();
  }

  function clearUnreadNotificationBadge(): void {
    if (unreadBackgroundNotificationCount === 0) {
      return;
    }
    unreadBackgroundNotificationCount = 0;
    syncUnreadNotificationBadge();
  }

  function setAttentionBadgeCount(rawCount: unknown): void {
    if (!isBetaFeatureEnabled(MATES_BETA_FEATURE, config.desktopFlavor)) return;
    const next = typeof rawCount === "number" ? rawCount : 0;
    if (next === attentionBadgeCount) return;
    attentionBadgeCount = next;
    syncUnreadNotificationBadge();
  }

  function focusMainWindow(options: { stealAppFocus?: boolean } = {}): void {
    if (runtime.isQuitting || deps.isMacUpdateShuttingDown()) return;
    if (!runtime.mainWindow || runtime.mainWindow.isDestroyed()) {
      runtime.mainWindow = null;
      return;
    }
    if (runtime.mainWindow.isMinimized()) {
      runtime.mainWindow.restore();
    }
    runtime.cancelPendingMainWindowHide?.();
    if (!runtime.mainWindow.isVisible()) {
      runtime.mainWindow.show();
    }
    if (process.platform === "darwin" && options.stealAppFocus === true) {
      // BrowserWindow.focus() alone does not activate an app while another macOS
      // application owns focus. Only AppSnap, the notch island and the mini chat are
      // explicit global user gestures; notification clicks and ordinary activation keep
      // their existing focus policy.
      app.show();
      app.focus({ steal: true });
    }
    runtime.mainWindow.focus();
  }

  /** Brings the window forward and opens a chat (notification and notch island clicks). */
  function openThreadFromDesktop(
    threadId: string,
    options: { stealAppFocus?: boolean } = {},
  ): void {
    focusMainWindow(options);
    if (!runtime.mainWindow) {
      return;
    }
    if (threadId.length > 0) {
      runtime.mainWindow.webContents.send(IPC.menuAction, `notification-open-thread:${threadId}`);
    }
  }

  // Show a native OS notification and refocus the app window when the alert is clicked.
  function showDesktopNotification(input: {
    title: string;
    body?: string;
    silent?: boolean;
    suppressWhenForeground?: boolean;
    threadId?: string;
    iconDataUrl?: string;
    iconImage?: Electron.NativeImage;
  }): boolean {
    const title = typeof input.title === "string" ? input.title.trim() : "";
    const body = typeof input.body === "string" ? input.body.trim() : "";
    const threadId = typeof input.threadId === "string" ? input.threadId.trim() : "";
    if (title.length === 0 || !Notification.isSupported()) {
      return false;
    }
    if (input.suppressWhenForeground === true && isMainWindowForeground(runtime.mainWindow)) {
      return false;
    }

    // macOS always draws the app icon; a sender's picture becomes the image attachment there and replaces the icon on Windows/Linux.
    const senderIcon =
      input.iconImage ??
      (input.iconDataUrl ? nativeImage.createFromDataURL(input.iconDataUrl) : null);
    const icon =
      senderIcon && !senderIcon.isEmpty() ? senderIcon : deps.resolveNotificationIconPath();
    const notification = new Notification({
      title,
      body,
      silent: input.silent === true,
      ...(icon ? { icon } : {}),
    });
    if (!isMainWindowForeground(runtime.mainWindow)) {
      incrementUnreadNotificationBadge();
    }

    notification.on("click", () => {
      if (runtime.isQuitting || deps.isMacUpdateShuttingDown()) return;
      clearUnreadNotificationBadge();
      openThreadFromDesktop(threadId);
    });

    desktopNotificationRetainer.retain(notification);
    notification.show();
    return true;
  }

  /** Brings the main window to the front, opening it first when it was closed. */
  function ensureFocusedMainWindow(): BrowserWindow | null {
    if (runtime.mainWindow?.isDestroyed()) {
      runtime.mainWindow = null;
    }
    if (
      !runtime.mainWindow &&
      runtime.desktopWindowIpcReady &&
      runtime.backendPort > 0 &&
      !runtime.isQuitting
    ) {
      runtime.mainWindow = createWindow();
    }
    if (!runtime.mainWindow || runtime.mainWindow.isDestroyed()) return null;
    focusMainWindow({ stealAppFocus: true });
    return runtime.mainWindow;
  }

  function sendAppSnapEvent(
    window: BrowserWindow | null,
    send: (webContents: BrowserWindow["webContents"]) => void,
  ): boolean {
    if (!canSendAppSnapEvent(window)) return false;
    send(window.webContents);
    return true;
  }

  function initializeDesktopAppSnap(): void {
    if (runtime.appSnapManager) return;
    runtime.appSnapManager = new DesktopAppSnapManager({
      platform: process.platform,
      helperPath: resolveAppSnapHelperPath(),
      captureDirectory: Path.join(app.getPath("userData"), "appsnap", "tmp"),
      excludedBundleId: config.appUserModelId,
      appDisplayName: config.appDisplayName,
      appBundlePath: resolveAppSnapAppBundlePath(),
      shortcutRegistry: globalShortcut,
      openSettingsPane: (pane) => {
        const paneUrl = APP_SNAP_SETTINGS_PANE_URLS[pane];
        if (paneUrl) void shell.openExternal(paneUrl).catch(() => undefined);
      },
      closeSettingsApp: () => {
        try {
          const child = ChildProcess.execFile("/usr/bin/osascript", [
            "-e",
            'tell application "System Settings" to quit',
            "-e",
            'tell application "System Preferences" to quit',
          ]);
          child.on("error", () => undefined);
        } catch {}
      },
      onState: (state) => {
        sendAppSnapEvent(runtime.mainWindow, (webContents) => sendAppSnapState(webContents, state));
      },
      onPermissionGuideState: (state) => {
        sendAppSnapEvent(runtime.mainWindow, (webContents) =>
          sendAppSnapPermissionGuideState(webContents, state),
        );
      },
      onCaptured: (capture) => {
        const window = ensureFocusedMainWindow();
        if (sendAppSnapEvent(window, (webContents) => sendAppSnapCaptured(webContents, capture))) {
          return;
        }
        if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.once("did-finish-load", () => {
            sendAppSnapEvent(window, (webContents) => sendAppSnapCaptured(webContents, capture));
          });
        }
      },
      onError: (error, focusApp) => {
        const window = focusApp ? ensureFocusedMainWindow() : runtime.mainWindow;
        if (!sendAppSnapEvent(window, (webContents) => sendAppSnapError(webContents, error))) {
          showDesktopNotification({
            title:
              error.code === "pending-capture-overflow"
                ? t("desktop:appSnapDiscarded")
                : t("desktop:appSnapFailed"),
            body: error.message,
          });
        }
      },
    });
  }

  // Windows and other Linux sessions have no window blur; transparency there bleeds backdrop-filter and blurs on fractional DPI.
  function getWindowMaterialOptions(): BrowserWindowConstructorOptions {
    if (config.desktopWindowTranslucency === "compositor") {
      return { transparent: true, backgroundColor: "#00000000" };
    }
    if (process.platform !== "darwin") {
      return { backgroundColor: nativeTheme.shouldUseDarkColors ? "#181818" : "#ffffff" };
    }
    return {
      vibrancy: MAC_WINDOW_VIBRANCY,
      // "followWindow" lets macOS drop vibrancy to inactive when backgrounded so WindowServer stops recompositing; "active" never did.
      visualEffectState: "followWindow",
      backgroundColor: "#00000000",
    };
  }

  function readWindowButtonLayoutOnce(): Promise<DesktopWindowButtonLayout | null> {
    windowButtonLayoutRead ??= readLinuxWindowButtonLayout({
      platform: process.platform,
      env: process.env,
    });
    return windowButtonLayoutRead;
  }

  function getTitleBarOptions(): BrowserWindowConstructorOptions {
    if (process.platform === "darwin") {
      return {
        titleBarStyle: "hiddenInset",
        trafficLightPosition: getMacTrafficLightPosition(),
      };
    }
    const { enabled: preference, roundedCorners } = readCustomTitleBarSettings(
      config.desktopCustomTitleBarPath,
    );
    const frameOptions = resolveDesktopTitleBarFrameOptions({
      platform: process.platform,
      preference,
      roundedCorners,
    });
    customTitleBarActive = "frame" in frameOptions && frameOptions.frame === false;
    roundedCornersActive = roundedCorners;
    if (customTitleBarActive) void readWindowButtonLayoutOnce();
    return frameOptions;
  }

  async function getDesktopCustomTitleBarState() {
    const saved = readCustomTitleBarSettings(config.desktopCustomTitleBarPath);
    return resolveDesktopCustomTitleBarState({
      platform: process.platform,
      preference: saved.enabled,
      active: customTitleBarActive,
      roundedCornersPreference: saved.roundedCorners,
      roundedCornersActive,
      windowButtonLayout: customTitleBarActive ? await readWindowButtonLayoutOnce() : null,
    });
  }

  /** Created on first use after `app` is ready, which `powerMonitor` requires. */
  function getKeepAwakeController(): KeepAwakeController {
    keepAwakeController ??= createKeepAwakeController({
      monitor: powerMonitor,
      blocker: powerSaveBlocker,
      load: () => readKeepAwakePreference(config.keepAwakePreferencePath),
      save: (preference) => writeKeepAwakePreference(config.keepAwakePreferencePath, preference),
      onError: (error) => safeConsoleError("[desktop] keep-awake preference write failed", error),
    });
    return keepAwakeController;
  }

  /** Created on first use after `app` is ready; only macOS ever starts the helper. */
  function getNotchIslandController(): NotchIslandController {
    notchIslandController ??= createNotchIslandController({
      supported:
        process.platform === "darwin" &&
        isBetaFeatureEnabled(NOTCH_ISLAND_BETA_FEATURE, config.desktopFlavor),
      host: new NotchIslandHost({
        helperPath: resolveAppSnapHelperPath(),
        labels: () => ({
          empty: t("desktop:notchIsland_empty"),
          openApp: t("desktop:notchIsland_openApp", { app: config.appDisplayName }),
          needYou: t("desktop:notchIsland_needYou"),
          working: t("desktop:notchIsland_working"),
          approval: t("desktop:notchIsland_approval"),
          input: t("desktop:notchIsland_input"),
          plan: t("desktop:notchIsland_plan"),
          stateWorking: t("desktop:notchIsland_stateWorking"),
          completed: t("desktop:notchIsland_completed"),
          stateFailed: t("desktop:notchIsland_stateFailed"),
          review: t("desktop:notchIsland_review"),
          needsYouTitle: t("desktop:notchIsland_needsYouTitle"),
          readyForReview: t("desktop:notchIsland_readyForReview"),
          chats: t("desktop:notchIsland_chats"),
          reply: t("desktop:notchIsland_reply"),
          steer: t("desktop:notchIsland_steer"),
          allow: t("desktop:notchIsland_allow"),
          deny: t("desktop:notchIsland_deny"),
          popOut: t("desktop:notchIsland_popOut"),
          loadingChat: t("desktop:notchIsland_loadingChat"),
          send: t("desktop:notchIsland_send"),
          stop: t("desktop:notchIsland_stop"),
        }),
        // Replies and answers typed in the island are carried out by the app's own page.
        onChatCommand: (command) => {
          if (!runtime.mainWindow || runtime.mainWindow.isDestroyed()) return;
          runtime.mainWindow.webContents.send(IPC.notchIsland.chatCommand, command);
          // "Pop out": the island lets go of the chat and the mini chat window takes it.
          if (command.type === "popout") openThreadInMiniChat(command.threadId);
        },
        // A click on the island is an explicit gesture in another process, so
        // Qooqi has to take focus itself, as it does for AppSnap.
        onOpenThread: (threadId) => openThreadFromDesktop(threadId, { stealAppFocus: true }),
        onOpenApp: () => focusMainWindow({ stealAppFocus: true }),
        onError: (message) => safeConsoleError(`[desktop] Notch island: ${message}`),
      }),
      load: () => readNotchIslandPreference(config.notchIslandPreferencePath),
      save: (preference) =>
        writeNotchIslandPreference(config.notchIslandPreferencePath, preference),
      onError: (error) => safeConsoleError("[desktop] notch island preference write failed", error),
    });
    return notchIslandController;
  }

  function publishNotchIslandSnapshot(sender: Electron.WebContents, rawSnapshot: unknown): void {
    const snapshot = sanitizeNotchIslandSnapshot(rawSnapshot);
    if (!snapshot) return;
    if (!notchIslandSnapshotSenders.has(sender)) {
      notchIslandSnapshotSenders.add(sender);
      const clear = () => {
        sender.off("destroyed", clear);
        sender.off("did-navigate", clear);
        notchIslandSnapshotSenders.delete(sender);
        notchIslandController?.setSnapshot(EMPTY_NOTCH_ISLAND_SNAPSHOT);
        // A reloaded page reads the account again before the island returns.
        notchIslandController?.setEntitled(false);
      };
      sender.once("destroyed", clear);
      sender.once("did-navigate", clear);
    }
    getNotchIslandController().setSnapshot(snapshot);
  }

  function publishNotchIslandChat(rawChat: unknown): void {
    const chat = sanitizeNotchIslandChat(rawChat);
    if (chat) getNotchIslandController().setChat(chat);
  }

  /**
   * What every window showing the app's own page needs: the editing context menu, links
   * opening in the default browser, subframe navigation kept inside the app, and the
   * app's name as the title.
   */
  function attachAppPageHandlers(
    window: BrowserWindow,
    /** A window the page itself may open, as its options; everything else is refused. */
    allowWindow?: (details: {
      readonly url: string;
      readonly frameName: string;
    }) => BrowserWindowConstructorOptions | null,
  ): void {
    window.webContents.on("context-menu", (event, params) => {
      event.preventDefault();

      const menuTemplate: MenuItemConstructorOptions[] = [];

      if (params.misspelledWord) {
        for (const suggestion of params.dictionarySuggestions.slice(0, 5)) {
          menuTemplate.push({
            label: suggestion,
            click: () => window.webContents.replaceMisspelling(suggestion),
          });
        }
        if (params.dictionarySuggestions.length === 0) {
          menuTemplate.push({ label: t("desktop:noSuggestions"), enabled: false });
        }
        menuTemplate.push({ type: "separator" });
      }

      if (params.mediaType === "image") {
        menuTemplate.push({
          label: t("desktop:copyImage"),
          click: () => window.webContents.copyImageAt(params.x, params.y),
        });
        menuTemplate.push({ type: "separator" });
      }

      menuTemplate.push(
        { role: "cut", enabled: params.editFlags.canCut },
        { role: "copy", enabled: params.editFlags.canCopy },
        { role: "paste", enabled: params.editFlags.canPaste },
        { role: "selectAll", enabled: params.editFlags.canSelectAll },
      );

      const menu = Menu.buildFromTemplate(menuTemplate);
      translateNativeMenuRoles(menu, config.appDisplayName);
      menu.popup({ window });
    });

    window.webContents.setWindowOpenHandler(({ url, frameName }) => {
      const allowed = allowWindow?.({ url, frameName });
      if (allowed) return { action: "allow", overrideBrowserWindowOptions: allowed };
      const externalUrl = getSafeExternalUrl(url);
      if (externalUrl) {
        void shell.openExternal(externalUrl);
      }
      return { action: "deny" };
    });
    attachAppSubframeNavigationGuard(window.webContents);

    window.on("page-title-updated", (event) => {
      event.preventDefault();
      window.setTitle(config.appDisplayName);
    });
  }

  /**
   * Windows that show the app itself. The mini chat has no page of its own to receive menu
   * commands: while it is focused, commands go to the app window behind it.
   */
  function isAppWindow(window: BrowserWindow): boolean {
    return window !== miniChatWindow;
  }

  function appWindows(): BrowserWindow[] {
    return BrowserWindow.getAllWindows().filter(isAppWindow);
  }

  /**
   * The mini chat needs no plan: it is there wherever the quick chat or the notch island
   * is, which is every macOS desktop. The island itself stays pre-release and requires
   * Qooqi Pro.
   */
  function isMiniChatAvailable(): boolean {
    return (
      process.platform === "darwin" &&
      (getQuickChatController().state.available || getNotchIslandController().getState().supported)
    );
  }

  function liveMiniChatWindow(): BrowserWindow | null {
    return miniChatWindow && !miniChatWindow.isDestroyed() ? miniChatWindow : null;
  }

  /** The main window's page, when it is there to draw the mini chat. */
  function miniChatPage(): Electron.WebContents | null {
    const window = runtime.mainWindow;
    if (
      !isMiniChatAvailable() ||
      !window ||
      window.isDestroyed() ||
      window.webContents.isDestroyed() ||
      window.webContents.isLoadingMainFrame()
    ) {
      return null;
    }
    return window.webContents;
  }

  /**
   * Asks the main window's page to draw this chat in the mini chat window. False when
   * there is no loaded page to draw it, so the caller can open the chat another way.
   */
  function openThreadInMiniChat(threadId: string): boolean {
    const page = miniChatPage();
    if (!page) return false;
    pendingQuickChatBounds = null;
    page.send(IPC.miniChat.open, { kind: "thread", threadId });
    // An open mini chat only swaps its chat; it comes forward where it already is.
    liveMiniChatWindow()?.show();
    return true;
  }

  /**
   * The quick chat shortcut: a new chat in the mini chat window, on the display the pointer
   * is on, drawn by the app's own new-chat composer. Pressed again on that window while the
   * chat is still unsent, it puts the window away. Without a page to draw it, the app
   * comes forward instead.
   */
  function toggleQuickChat(): void {
    const open = liveMiniChatWindow();
    if (open && miniChatCompact && open.isFocused()) {
      open.close();
      return;
    }
    const page = miniChatPage();
    if (!page) {
      ensureFocusedMainWindow();
      return;
    }
    pendingQuickChatBounds = quickChatWindowBounds(
      screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea,
      MINI_CHAT_COMPACT_SIZE,
    );
    page.send(IPC.miniChat.open, { kind: "new" });
    if (open) {
      // Already compact: it stays where the user left it.
      if (miniChatCompact) pendingQuickChatBounds = null;
      open.show();
      open.focus();
    }
  }

  function getQuickChatController(): QuickChatController {
    quickChatController ??= new QuickChatController({
      available: isQuickChatAvailable({
        platform: process.platform,
        flavor: config.desktopFlavor,
      }),
      platform: process.platform,
      shortcutRegistry: globalShortcut,
      onToggle: toggleQuickChat,
      onError: (message) => safeConsoleError(`[desktop] quick chat ${message}`),
    });
    return quickChatController;
  }

  function setMiniChatCompactState(rawCompact: unknown): void {
    const child = liveMiniChatWindow();
    if (!child || typeof rawCompact !== "boolean" || rawCompact === miniChatCompact) return;
    miniChatCompact = rawCompact;
    const at = rawCompact ? pendingQuickChatBounds : null;
    pendingQuickChatBounds = null;
    setMiniChatCompact({
      child,
      compact: rawCompact,
      workArea: screen.getDisplayMatching(at ?? child.getBounds()).workArea,
      animate: !systemPreferences.getAnimationSettings().prefersReducedMotion,
      at,
    });
  }

  function setMiniChatCompactHeightState(rawHeight: unknown): void {
    const child = liveMiniChatWindow();
    if (!child || !miniChatCompact) return;
    if (typeof rawHeight !== "number" || !Number.isFinite(rawHeight) || rawHeight <= 0) return;
    setMiniChatCompactHeight({
      child,
      height: rawHeight,
      workArea: screen.getDisplayMatching(child.getBounds()).workArea,
    });
  }

  // macOS fades the last frame for about 270 ms after hide() returns.
  function hideDesktopWindow(window: BrowserWindow): void {
    if (process.platform === "darwin") {
      window.setOpacity(0);
      // A reopen during the fade can cancel the hide without emitting "show".
      const restore = () => {
        window.removeListener("show", restore);
        if (runtime.cancelPendingMainWindowHide === restore) {
          runtime.cancelPendingMainWindowHide = null;
        }
        if (!window.isDestroyed()) window.setOpacity(1);
      };
      runtime.cancelPendingMainWindowHide = restore;
      window.once("show", restore);
    }
    window.hide();
  }

  function hideDesktopWindowForImmediateQuit(): void {
    const window = runtime.mainWindow;
    if (!window || window.isDestroyed()) {
      return;
    }
    try {
      if (process.platform === "win32") {
        window.setSkipTaskbar(true);
      }
      if (window.isFullScreen()) {
        try {
          window.setFullScreen(false);
        } catch (error: unknown) {
          deps.writeDesktopLogHeader(
            `leave fullscreen for quit failed message=${formatErrorMessage(error)}`,
          );
        }
      }
      runtime.cancelPendingMainWindowHide?.();
      hideDesktopWindow(window);
    } catch (error: unknown) {
      deps.writeDesktopLogHeader(
        `hide window for quit failed message=${formatErrorMessage(error)}`,
      );
    }
  }

  function hideMainWindow(window: BrowserWindow): void {
    runtime.cancelPendingMainWindowHide?.();
    if (!window.isFullScreen()) {
      hideDesktopWindow(window);
      return;
    }
    let hidden = false;
    const hide = (): void => {
      if (hidden) return;
      hidden = true;
      clearTimeout(fallbackTimer);
      window.removeListener("leave-full-screen", hide);
      runtime.cancelPendingMainWindowHide = null;
      if (!window.isDestroyed()) hideDesktopWindow(window);
    };
    const fallbackTimer = setTimeout(hide, 1000).unref();
    window.once("leave-full-screen", hide);
    runtime.cancelPendingMainWindowHide = () => {
      clearTimeout(fallbackTimer);
      window.removeListener("leave-full-screen", hide);
      runtime.cancelPendingMainWindowHide = null;
    };
    window.setFullScreen(false);
  }

  function presentRendererCrashRecovery(
    window: BrowserWindow,
    reason: string,
    response: Extract<RendererCrashResponse, { kind: "prompt" }>,
  ): void {
    if (runtime.isQuitting || rendererCrashDialogInFlight) return;

    const message =
      response.cause === "reload-budget-exhausted"
        ? t("desktop:qooqiSWindowCrashedTimesInARow", { value0: response.crashes })
        : t("desktop:qooqiSWindowStoppedUnexpectedly");
    const detail = [
      t("desktop:theWindowSRendererProcessExited", { reason }),
      response.cause === "reload-budget-exhausted"
        ? t("desktop:qooqiPausedAutomaticReloadsSoARepeatingCrashCan")
        : t("desktop:thisExitReasonRepeatsOnReloadSoQooqiDid"),
      t("desktop:logFile", { value0: Path.join(config.logDir, config.desktopLogFileName) }),
    ].join("\n\n");

    const task = (async () => {
      for (;;) {
        const result = await dialog.showMessageBox({
          type: "error",
          title: t("desktop:qooqiSWindowStopped"),
          message,
          detail,
          buttons: [t("desktop:panel_reload"), t("desktop:openLogs"), t("desktop:quit3")],
          defaultId: 0,
          cancelId: 2,
          noLink: true,
        });

        if (result.response === 1) {
          await openDesktopLogDirectory(config.logDir);
          continue;
        }

        if (result.response === 0) {
          rendererCrashPolicy.reset();
          if (!window.isDestroyed()) {
            window.webContents.reload();
          }
          return;
        }

        deps.requestGracefulAppQuit("renderer crashed");
        return;
      }
    })().finally(() => {
      if (rendererCrashDialogInFlight === task) {
        rendererCrashDialogInFlight = null;
      }
    });
    rendererCrashDialogInFlight = task;
  }

  function attachRendererCrashRecovery(window: BrowserWindow): void {
    let reloadTimer: ReturnType<typeof setTimeout> | null = null;
    const clearReloadTimer = (): void => {
      if (reloadTimer === null) return;
      clearTimeout(reloadTimer);
      reloadTimer = null;
    };

    window.webContents.on("render-process-gone", (_event, details) => {
      const description = `reason=${details.reason} exitCode=${details.exitCode}`;
      deps.writeDesktopLogHeader(`renderer process gone ${description}`);
      safeConsoleError(`[desktop] renderer process gone (${description})`);
      // A renderer that dies hosting the quit ask can never answer it; declining would abandon the quit and show a recovery prompt on a dead UI.
      const quitAskPending = runtime.runningChatsQuitGuard.hasPendingAsk();
      runtime.runningChatsQuitGuard.allowPending();
      if (!runtime.isQuitting && ["crashed", "oom", "abnormal-exit"].includes(details.reason)) {
        config.productAnalytics.track({ event: "app.crash", outcome: "failed" });
        config.productAnalytics.trackReliability({ code: "app.renderer_crashed" });
      }
      if (!runtime.isQuitting && details.reason !== "clean-exit") {
        config.trackBetaDiagnostics("app.renderer-crash", {
          kind: "crash",
          processType: "renderer",
          reason: details.reason,
        });
      }

      const response = rendererCrashPolicy.respondToCrash({
        reason: details.reason,
        quitting: runtime.isQuitting || quitAskPending,
        nowMs: Date.now(),
      });

      switch (response.kind) {
        case "ignore":
          return;
        case "reload":
          deps.writeDesktopLogHeader(
            `renderer reload scheduled attempt=${response.attempt}/${RENDERER_MAX_AUTOMATIC_RELOADS} delayMs=${response.delayMs}`,
          );
          clearReloadTimer();
          reloadTimer = setTimeout(() => {
            reloadTimer = null;
            if (runtime.isQuitting || window.isDestroyed()) return;
            window.webContents.reload();
          }, response.delayMs);
          return;
        case "prompt":
          deps.writeDesktopLogHeader(
            `renderer recovery prompt cause=${response.cause} crashes=${response.crashes}`,
          );
          presentRendererCrashRecovery(window, details.reason, response);
          return;
      }
    });

    window.webContents.on("unresponsive", () => {
      deps.writeDesktopLogHeader("renderer unresponsive");
    });
    window.webContents.on("responsive", () => {
      deps.writeDesktopLogHeader("renderer responsive");
    });

    window.webContents.on("did-start-loading", () => {
      runtime.runningChatsQuitGuard.cancelPending();
    });

    window.on("closed", clearReloadTimer);
  }

  function createWindow(): BrowserWindow {
    const savedWindowState = readDesktopWindowState(config.desktopWindowStatePath);
    const primaryDisplay = screen.getPrimaryDisplay();
    const restoredBounds = savedWindowState
      ? resolveVisibleWindowBounds({
          savedBounds: savedWindowState.bounds,
          displayWorkAreas: [
            primaryDisplay.workArea,
            ...screen
              .getAllDisplays()
              .filter((display) => display.id !== primaryDisplay.id)
              .map((display) => display.workArea),
          ],
          minimumWidth: 840,
          minimumHeight: 620,
        })
      : { width: 1100, height: 780 };
    deps.writeDesktopLogHeader(
      `window translucency=${config.desktopWindowTranslucency ?? "opaque"}`,
    );
    // Never put the backend URL here: it carries the auth token and process arguments are readable by other local processes.
    const rendererIdleMemoryReclamationEnabled =
      process.env.QOOQI_RENDERER_IDLE_MEMORY_RECLAMATION !== "off";
    const preloadBootConfig = Buffer.from(
      JSON.stringify({
        windowTranslucency: config.desktopWindowTranslucency ?? null,
        betaDiagnosticsEnabled: config.betaDiagnostics !== null,
        hasStorageMigrationSnapshot: FS.existsSync(
          resolveQooqiStorageSnapshotPath(app.getPath("userData")),
        ),
        rendererIdleMemoryReclamationEnabled,
      }),
      "utf8",
    ).toString("base64url");
    const mainWindowV8Flags = [
      // By default V8 lets garbage grow to several times the live heap while turns stream.
      "--heap-growing-percent=50",
      ...(rendererIdleMemoryReclamationEnabled ? ["--expose-gc"] : []),
    ];
    // Scope V8 flags and precise heap metrics to the trusted main window via additionalArguments so guest webviews never inherit them.
    const mainWindowAdditionalArguments = [
      `--qooqi-boot-config=${preloadBootConfig}`,
      `--js-flags=${mainWindowV8Flags.join(" ")}`,
      ...(rendererIdleMemoryReclamationEnabled ? ["--enable-precise-memory-info"] : []),
    ];
    const window = new BrowserWindow({
      ...restoredBounds,
      minWidth: 840,
      minHeight: 620,
      show: false,
      autoHideMenuBar: true,
      ...deps.getIconOption(),
      title: config.appDisplayName,
      ...getTitleBarOptions(),
      ...getWindowMaterialOptions(),
      webPreferences: {
        preload: Path.join(__dirname, "preload.js"),
        additionalArguments: mainWindowAdditionalArguments,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: true,
        backgroundThrottling: true,
      },
    });
    config.browserManager.setWindow(window);
    deps.attachDesktopZoomFactorSync(window);
    attachRendererCrashRecovery(window);
    deps.attachDesktopPhysicalZoomShortcuts(window);
    if (config.betaDiagnostics) {
      attachBetaRendererDiagnostics(window.webContents, config.betaDiagnostics);
    }

    window.webContents.on("will-attach-webview", (event, webPreferences, params) => {
      const partition = params.partition;
      if (
        partition === undefined ||
        !hardenBrowserAnnotationWebviewPreferences({
          partition,
          expectedPartition: BROWSER_SESSION_PARTITION,
          preloadPath: config.annotationGuestPreload,
          webPreferences,
        })
      ) {
        event.preventDefault();
      }
    });

    attachAppPageHandlers(window, ({ url, frameName }) => {
      // The mini chat: a blank native window the page draws a chat into.
      return resolveMiniChatWindowOptions({
        url,
        frameName,
        platform: process.platform,
        available: isMiniChatAvailable(),
        alreadyOpen: miniChatWindow !== null,
        openAt: pendingQuickChatBounds,
      });
    });
    window.webContents.on("did-create-window", (child, details) => {
      // Only the mini chat passes the handler above; anything else is closed unseen.
      if (details.frameName !== DESKTOP_MINI_CHAT_WINDOW_NAME || miniChatWindow !== null) {
        child.destroy();
        return;
      }
      miniChatWindow = child;
      miniChatCompact = pendingQuickChatBounds !== null;
      pendingQuickChatBounds = null;
      attachMiniChatWindow({
        opener: window,
        child,
        compact: miniChatCompact,
        onClosed: () => {
          if (miniChatWindow !== child) return;
          miniChatWindow = null;
          miniChatCompact = false;
        },
      });
      // The quick chat is for typing straight away.
      if (miniChatCompact) child.focus();
    });
    window.webContents.on("did-finish-load", () => {
      window.setTitle(config.appDisplayName);
      deps.emitUpdateState();
    });
    window.once("ready-to-show", () => {
      if (deps.isMacUpdateShuttingDown()) {
        deps.setUpdaterWindowToRestore(window);
        return;
      }
      if (!savedWindowState || savedWindowState.isMaximized) {
        window.maximize();
      }
      window.show();
      if (process.platform === "win32") {
        void deps.applyPersistedDesktopAppIcon(window);
      }
      emitDesktopWindowState(window);
    });

    window.on("maximize", () => emitDesktopWindowState(window));
    window.on("unmaximize", () => emitDesktopWindowState(window));
    window.on("enter-full-screen", () => emitDesktopWindowState(window));
    window.on("leave-full-screen", () => emitDesktopWindowState(window));
    // macOS three-finger swipes sideways reach the renderer (Qooqi Infinity's desktops).
    attachWindowSwipeForwarding(window);
    if (config.hyprlandWindowControls) {
      // Hyprland sends no maximize events, but every maximize toggle resizes the window.
      let resizeTimer: ReturnType<typeof setTimeout> | undefined;
      window.on("resize", () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(
          () => emitDesktopWindowState(window),
          HYPRLAND_STATE_REFRESH_DELAY_MS,
        );
      });
    }
    window.on("close", (event) => {
      try {
        writeDesktopWindowState(config.desktopWindowStatePath, {
          version: 1,
          bounds: window.getNormalBounds(),
          isMaximized: window.isMaximized(),
        });
      } catch (error) {
        console.warn(`[desktop] Failed to persist window state: ${formatErrorMessage(error)}`);
      }

      if (
        shouldHideMainWindowOnClose({
          platform: process.platform,
          quitting: runtime.isQuitting,
          shutdownComplete: runtime.desktopShutdownComplete,
          updaterHandoffActive: deps.isUpdaterQuitAndInstallInFlight(),
          updaterInstallPreparing: deps.isUpdaterInstallPreparing(),
        })
      ) {
        event.preventDefault();
        runtime.runningChatsQuitGuard.cancelPending();
        hideMainWindow(window);
        return;
      }

      if (
        shouldDeferDesktopWindowClose({
          platform: process.platform,
          shutdownComplete: runtime.desktopShutdownComplete,
          updaterHandoffActive: deps.isUpdaterQuitAndInstallInFlight(),
        })
      ) {
        event.preventDefault();
        if (runtime.runningChatsQuitGuard.hasPendingAsk()) {
          deps.repeatPendingQuitQuestion();
          return;
        }
        void deps.confirmRunningChatsThenQuit("window-close");
        return;
      }
    });

    if (config.isDevelopment) {
      void window.loadURL(process.env.VITE_DEV_SERVER_URL as string);
      window.webContents.openDevTools({ mode: "detach" });
    } else {
      void window.loadURL(config.desktopIdentity.entryUrl);
    }

    if (process.platform === "linux" || process.platform === "win32") {
      try {
        void deps.applyPersistedDesktopAppIcon(window, { reregisterTaskbarButton: false });
      } catch (error) {
        console.warn(`[desktop] Failed to apply startup app icon: ${formatErrorMessage(error)}`);
      }
    }

    window.on("closed", () => {
      runtime.runningChatsQuitGuard.cancelPending();
      if (runtime.mainWindow === window) {
        runtime.mainWindow = null;
      }
      config.browserManager.setWindow(null);
    });

    return window;
  }

  function configureMediaPermissions(): void {
    const trustedMainRenderer = () => {
      const renderer = runtime.mainWindow?.webContents ?? null;
      return renderer && !renderer.isDestroyed() ? renderer : null;
    };
    const permissionTargets = [
      {
        targetSession: session.defaultSession,
        trustedRequester: trustedMainRenderer,
      },
      {
        // Browser pages are untrusted web origins and must never inherit the microphone grant of Qooqi's voice-composer renderer.
        targetSession: session.fromPartition(BROWSER_SESSION_PARTITION),
        trustedRequester: () => null,
      },
    ];

    for (const { targetSession, trustedRequester } of permissionTargets) {
      if (!targetSession) continue;

      targetSession.setPermissionCheckHandler((webContents, permission, origin, details) => {
        if (isClipboardWritePermission(webContents, permission, details, origin)) return true;
        if (
          permission !== "media" ||
          !isTrustedMediaPermissionRequest(webContents, trustedRequester(), details, origin)
        ) {
          return false;
        }

        return process.platform === "darwin"
          ? systemPreferences.getMediaAccessStatus("microphone") === "granted"
          : true;
      });

      targetSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
        if (isClipboardWritePermission(webContents, permission, details)) {
          callback(true);
          return;
        }
        if (
          permission !== "media" ||
          !isTrustedMediaPermissionRequest(webContents, trustedRequester(), details)
        ) {
          callback(false);
          return;
        }

        if (process.platform === "darwin") {
          const status = systemPreferences.getMediaAccessStatus("microphone");
          if (status === "granted") {
            callback(true);
            return;
          }

          void systemPreferences
            .askForMediaAccess("microphone")
            .then(callback, () => callback(false));
          return;
        }

        callback(true);
      });
    }
  }

  return {
    readWindowControlState,
    getScreenLockedReader: () => loadWindowMaterialAddon()?.readScreenLocked,
    applyWindowMaterial,
    initializeDesktopAppSnap,
    clearUnreadNotificationBadge,
    getAttentionBadgeCount: () => attentionBadgeCount,
    setAttentionBadgeCount,
    focusMainWindow,
    openThreadFromDesktop,
    showDesktopNotification,
    getDesktopCustomTitleBarState,
    getKeepAwakeController,
    disposeKeepAwakeController: () => {
      keepAwakeController?.dispose();
      keepAwakeController = undefined;
    },
    getNotchIslandController,
    disposeNotchIslandController: () => {
      notchIslandController?.dispose();
      notchIslandController = undefined;
    },
    publishNotchIslandSnapshot,
    publishNotchIslandChat,
    getQuickChatController,
    disposeQuickChatController: () => {
      quickChatController?.dispose();
    },
    isAppWindow,
    appWindows,
    setMiniChatCompactState,
    setMiniChatCompactHeightState,
    createWindow,
    configureMediaPermissions,
    hideDesktopWindowForImmediateQuit,
  };
}
