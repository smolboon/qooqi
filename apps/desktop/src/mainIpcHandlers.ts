import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";

import type {
  DesktopAudioInputDevice,
  DesktopAudioLevelStatus,
  DesktopUpdateActionResult,
  DesktopUpdateState,
  DesktopWindowMaterial,
  DesktopWindowState,
} from "@qooqi/contracts";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  type FileFilter,
  ipcMain,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  shell,
} from "electron";

import { parseAttentionBadgeCount } from "./appBadge";
import { APP_SNAP_SETTINGS_PANE_URLS, registerAppSnapIpcHandlers } from "./appSnapIpc";
import { BrowserCookieImport } from "./browserAutomation/browserCookieImport";
import { registerBrowserIpcHandlers } from "./browserIpc";
import { registerBrowserVaultIpc } from "./browserVaultIpc";
import { showDesktopConfirmDialog } from "./confirmDialog";
import { buildContextMenuTemplate } from "./contextMenuTemplate";
import {
  isSelectableDesktopAppIcon,
  type SelectableDesktopAppIcon,
  shouldUpdateDesktopAppIcon,
} from "./desktopAppIcon";
import {
  type resolveDesktopCustomTitleBarState,
  writeCustomTitleBarPreference,
} from "./desktopCustomTitleBar";
import { applyDesktopLanguagePreference } from "./desktopPreferences";
import {
  acknowledgeQooqiStorageSnapshot,
  readQooqiStorageSnapshot,
  resolveQooqiStorageSnapshotPath,
} from "./desktopStorageMigration";
import { normalizeDesktopWsUrl, resolveDesktopWsUrlFromEnv } from "./desktopWsBridge";
import { createExclusiveApplyQueue } from "./exclusiveApplyQueue";
import { setDesktopLanguagePreference } from "./i18n";
import {
  createContextMenuIconWireCache,
  createNotificationIconWireCache,
  type DesktopNotificationWireInput,
} from "./ipcWireCodec";
import type { KeepAwakeController } from "./keepAwake";
import {
  type DesktopRuntimeState,
  formatErrorMessage,
  getSafeExternalUrl,
  getSafeTheme,
  IPC,
} from "./mainRuntimeState";
import type { NotchIslandController } from "./notchIsland";
import { readNotificationIconDataUrl } from "./notificationIcon";
import { attachProductAnalyticsIpc } from "./productAnalyticsIpc";
import type { QuickChatController } from "./quickChatShortcut";
import { registerSafariAccessIpc } from "./safariAccessIpc";
import { parseQuitConfirmationReference } from "./runningChatsQuitGuard";
import { showInFileManager } from "./showInFileManager";
import { registerDesktopVoiceTranscriptionHandler } from "./voiceTranscription";
import { parseDesktopWindowMaterial } from "./windowMaterial";

const MAX_CLIPBOARD_IMAGE_DATA_URL_LENGTH = 16 * 1024 * 1024;
const CONTEXT_MENU_ICON_MAX_DATA_URL_LENGTH = 64_000;
const CONTEXT_MENU_ICON_MAX_BYTES = 48_000;
const NOTIFICATION_ICON_MAX_BYTES = Math.floor((512 * 1024 * 3) / 4);
// NSMenu sizes to its widest title and Electron has no minimum width; trailing em spaces pad macOS context menus.
const MAC_CONTEXT_MENU_LABEL_TRAILING_PADDING = "\u2003\u2003";

export interface MainIpcHandlersDeps {
  readonly isMainRendererIpc: (event: IpcMainEvent | IpcMainInvokeEvent) => boolean;
  readonly setMenuShortcuts: (rawShortcuts: unknown) => void;
  readonly setAttentionBadgeCount: (count: number) => void;
  readonly getQuickChatController: () => QuickChatController;
  readonly disposeQuickChatController: () => void;
  readonly configureApplicationMenu: () => void;
  readonly applyWindowMaterial: (window: BrowserWindow, input: DesktopWindowMaterial) => boolean;
  readonly readDesktopAppIcon: () => SelectableDesktopAppIcon;
  readonly persistDesktopAppIcon: (icon: SelectableDesktopAppIcon) => void;
  readonly applyDesktopAppIcon: (
    icon: SelectableDesktopAppIcon,
    window: BrowserWindow | null,
    options?: { reregisterTaskbarButton?: boolean; flushShellIconCache?: boolean },
  ) => Promise<void>;
  readonly readWindowControlState: (window: BrowserWindow) => Promise<DesktopWindowState>;
  readonly getDesktopCustomTitleBarState: () => Promise<
    ReturnType<typeof resolveDesktopCustomTitleBarState>
  >;
  readonly getKeepAwakeController: () => KeepAwakeController;
  readonly getNotchIslandController: () => NotchIslandController;
  readonly publishNotchIslandSnapshot: (sender: Electron.WebContents, rawSnapshot: unknown) => void;
  readonly publishNotchIslandChat: (rawChat: unknown) => void;
  readonly setMiniChatCompactState: (rawCompact: unknown) => void;
  readonly setMiniChatCompactHeightState: (rawHeight: unknown) => void;
  readonly openThreadFromDesktop: (threadId: string, options?: { stealAppFocus?: boolean }) => void;
  readonly requestGracefulAppQuit: (reason: string) => void;
  readonly setCuaCursorStyle: (rawStyle: unknown) => Promise<void>;
  readonly subscribeComputerPreview: (sender: Electron.WebContents) => void;
  readonly unsubscribeComputerPreview: (senderId: number) => void;
  readonly setAudioLevelSource: (
    sender: Electron.WebContents,
    rawSource: unknown,
    rawMicrophoneId: unknown,
  ) => Promise<DesktopAudioLevelStatus>;
  readonly listAudioMicrophones: () => Promise<DesktopAudioInputDevice[]>;
  readonly ensureAutoUpdaterConfigured: () => Promise<void>;
  readonly getUpdateState: () => DesktopUpdateState;
  readonly checkForUpdates: (reason: string) => Promise<void>;
  readonly downloadAvailableUpdate: () => Promise<{ accepted: boolean; completed: boolean }>;
  readonly installDownloadedUpdate: (
    source?: "desktop" | "backend",
  ) => Promise<{ accepted: boolean; completed: boolean }>;
  readonly showDesktopNotification: (input: {
    title: string;
    body?: string;
    silent?: boolean;
    suppressWhenForeground?: boolean;
    threadId?: string;
    iconDataUrl?: string;
    iconImage?: Electron.NativeImage;
  }) => boolean;
  readonly startBrowserPerformanceLogging: () => void;
  readonly waitForBrowserHostIdle: () => Promise<void>;
}

function isSaveFileInput(input: unknown): input is {
  defaultFilename: string;
  contents: string;
  filters?: FileFilter[];
} {
  if (!input || typeof input !== "object") {
    return false;
  }
  const record = input as Record<string, unknown>;
  if (typeof record.defaultFilename !== "string" || record.defaultFilename.trim().length === 0) {
    return false;
  }
  if (typeof record.contents !== "string") {
    return false;
  }
  if (record.filters === undefined) {
    return true;
  }
  if (!Array.isArray(record.filters)) {
    return false;
  }
  return record.filters.every((filter) => {
    if (!filter || typeof filter !== "object") return false;
    const filterRecord = filter as Record<string, unknown>;
    return (
      typeof filterRecord.name === "string" &&
      Array.isArray(filterRecord.extensions) &&
      filterRecord.extensions.every((extension) => typeof extension === "string")
    );
  });
}

export function createMainIpcHandlers(runtime: DesktopRuntimeState, deps: MainIpcHandlersDeps) {
  const { config } = runtime;
  let destructiveMenuIconCache: Electron.NativeImage | null | undefined;
  const contextMenuIconCachesBySender = new Map<
    number,
    ReturnType<typeof createContextMenuIconWireCache<Electron.NativeImage>>
  >();
  const notificationIconCachesBySender = new Map<
    number,
    ReturnType<typeof createNotificationIconWireCache<Electron.NativeImage>>
  >();

  function getDestructiveMenuIcon(): Electron.NativeImage | undefined {
    if (process.platform !== "darwin") return undefined;
    if (destructiveMenuIconCache !== undefined) {
      return destructiveMenuIconCache ?? undefined;
    }
    try {
      const icon = nativeImage.createFromNamedImage("trash").resize({
        width: 14,
        height: 14,
      });
      if (icon.isEmpty()) {
        destructiveMenuIconCache = null;
        return undefined;
      }
      icon.setTemplateImage(true);
      destructiveMenuIconCache = icon;
      return icon;
    } catch {
      destructiveMenuIconCache = null;
      return undefined;
    }
  }

  function getContextMenuIconCacheForSender(sender: Electron.WebContents) {
    const existing = contextMenuIconCachesBySender.get(sender.id);
    if (existing) return existing;
    const created = createContextMenuIconWireCache<Electron.NativeImage>((pngBytes) => {
      if (process.platform !== "darwin" || pngBytes.byteLength > CONTEXT_MENU_ICON_MAX_BYTES) {
        return undefined;
      }
      const icon = nativeImage.createFromBuffer(Buffer.from(pngBytes), { scaleFactor: 2 });
      if (icon.isEmpty()) return undefined;
      icon.setTemplateImage(true);
      return icon;
    });
    contextMenuIconCachesBySender.set(sender.id, created);
    sender.once("destroyed", () => {
      created.clear();
      contextMenuIconCachesBySender.delete(sender.id);
    });
    return created;
  }

  function getNotificationIconCacheForSender(sender: Electron.WebContents) {
    const existing = notificationIconCachesBySender.get(sender.id);
    if (existing) return existing;
    const created = createNotificationIconWireCache<Electron.NativeImage>((pngBytes) => {
      const icon = nativeImage.createFromBuffer(Buffer.from(pngBytes));
      return icon.isEmpty() ? undefined : icon;
    }, NOTIFICATION_ICON_MAX_BYTES);
    notificationIconCachesBySender.set(sender.id, created);
    sender.once("destroyed", () => {
      created.clear();
      notificationIconCachesBySender.delete(sender.id);
    });
    return created;
  }

  function resolveContextMenuIcon(
    sender: Electron.WebContents,
    item: {
      readonly iconCacheKey?: unknown;
      readonly iconPngBytes?: unknown;
      readonly iconDataUrl?: unknown;
    },
  ): Electron.NativeImage | undefined {
    if (process.platform !== "darwin") return undefined;
    if (
      typeof item.iconDataUrl === "string" &&
      item.iconDataUrl.length > CONTEXT_MENU_ICON_MAX_DATA_URL_LENGTH
    ) {
      return undefined;
    }
    return getContextMenuIconCacheForSender(sender).resolve(item);
  }

  function registerIpcHandlers(waitForBrowserSessionReady?: () => Promise<void>): void {
    const storageSnapshotPath = resolveQooqiStorageSnapshotPath(app.getPath("userData"));

    attachProductAnalyticsIpc(
      config.productAnalytics,
      () => runtime.mainWindow?.webContents ?? null,
    );

    ipcMain.removeAllListeners(IPC.betaDiagnostics.enabled);
    ipcMain.on(IPC.betaDiagnostics.enabled, (event: IpcMainEvent) => {
      event.returnValue = Boolean(
        config.betaDiagnostics?.isCollecting() && deps.isMainRendererIpc(event),
      );
    });

    ipcMain.removeAllListeners(IPC.browser.webMcpCompatibilityPolicy);
    ipcMain.on(IPC.browser.webMcpCompatibilityPolicy, (event: IpcMainEvent) => {
      event.returnValue = config.browserManager.isWebMcpCompatibilityAllowed(event.sender.id);
    });

    ipcMain.removeAllListeners(IPC.storageMigration.read);
    ipcMain.on(IPC.storageMigration.read, (event: IpcMainEvent) => {
      event.returnValue = readQooqiStorageSnapshot(storageSnapshotPath);
    });

    ipcMain.removeHandler(IPC.storageMigration.acknowledge);
    ipcMain.handle(IPC.storageMigration.acknowledge, async () => {
      await acknowledgeQooqiStorageSnapshot(storageSnapshotPath);
    });

    ipcMain.removeAllListeners(IPC.wsUrl);
    ipcMain.on(IPC.wsUrl, (event: IpcMainEvent) => {
      event.returnValue =
        normalizeDesktopWsUrl(runtime.backendWsUrl) ?? resolveDesktopWsUrlFromEnv(process.env);
    });

    ipcMain.removeHandler(IPC.backendReady);
    ipcMain.handle(IPC.backendReady, async () => {
      await runtime.backendInitialWindowOpenInFlight;
    });

    ipcMain.removeAllListeners(IPC.zoomFactor);
    ipcMain.on(IPC.zoomFactor, (event: IpcMainEvent) => {
      event.returnValue = event.sender.getZoomFactor();
    });

    ipcMain.removeAllListeners(IPC.windowTranslucency);
    ipcMain.on(IPC.windowTranslucency, (event: IpcMainEvent) => {
      event.returnValue = config.desktopWindowTranslucency;
    });

    ipcMain.removeHandler(IPC.pickFolder);
    ipcMain.handle(IPC.pickFolder, async () => {
      const owner = BrowserWindow.getFocusedWindow() ?? runtime.mainWindow;
      const result = owner
        ? await dialog.showOpenDialog(owner, {
            properties: ["openDirectory", "createDirectory"],
          })
        : await dialog.showOpenDialog({
            properties: ["openDirectory", "createDirectory"],
          });
      if (result.canceled) return null;
      return result.filePaths[0] ?? null;
    });

    ipcMain.removeHandler(IPC.saveFile);
    ipcMain.handle(IPC.saveFile, async (_event, input: unknown) => {
      if (!isSaveFileInput(input)) {
        throw new Error("Invalid save file input.");
      }

      const owner = BrowserWindow.getFocusedWindow() ?? runtime.mainWindow;
      const options = {
        defaultPath: input.defaultFilename,
        ...(input.filters ? { filters: input.filters } : {}),
      };
      const result = owner
        ? await dialog.showSaveDialog(owner, options)
        : await dialog.showSaveDialog(options);

      if (result.canceled || !result.filePath) {
        return null;
      }

      await FS.promises.writeFile(result.filePath, input.contents, "utf8");
      return result.filePath;
    });

    ipcMain.removeHandler(IPC.confirm);
    ipcMain.handle(IPC.confirm, async (_event, message: unknown) => {
      if (typeof message !== "string") {
        return false;
      }

      const owner = BrowserWindow.getFocusedWindow() ?? runtime.mainWindow;
      return showDesktopConfirmDialog(message, owner);
    });

    ipcMain.removeAllListeners(IPC.quitConfirmationResponse);
    ipcMain.on(IPC.quitConfirmationResponse, (event, payload: unknown) => {
      if (!deps.isMainRendererIpc(event)) return;
      runtime.runningChatsQuitGuard.receiveResponse(payload);
    });

    ipcMain.removeHandler(IPC.quitConfirmationBegin);
    ipcMain.handle(IPC.quitConfirmationBegin, (event, payload: unknown) => {
      if (!deps.isMainRendererIpc(event)) return false;
      const reference = parseQuitConfirmationReference(payload);
      if (!reference) return false;
      return runtime.runningChatsQuitGuard.beginCommit(reference.requestId);
    });

    ipcMain.removeHandler(IPC.setMenuShortcuts);
    ipcMain.handle(IPC.setMenuShortcuts, (_event, rawShortcuts: unknown) => {
      deps.setMenuShortcuts(rawShortcuts);
    });

    ipcMain.removeAllListeners(IPC.setAttentionBadgeCount);
    ipcMain.on(IPC.setAttentionBadgeCount, (event: IpcMainEvent, rawCount: unknown) => {
      if (
        event.sender !== runtime.mainWindow?.webContents ||
        event.senderFrame !== event.sender.mainFrame
      ) {
        return;
      }
      deps.setAttentionBadgeCount(parseAttentionBadgeCount(rawCount));
    });

    // Only the main window reports shortcuts.
    ipcMain.removeHandler(IPC.quickChat.setShortcuts);
    ipcMain.handle(IPC.quickChat.setShortcuts, (event, rawShortcuts: unknown) => {
      const controller = deps.getQuickChatController();
      if (event.sender !== runtime.mainWindow?.webContents) return controller.state;
      return controller.setShortcuts(rawShortcuts);
    });
    app.once("will-quit", () => deps.disposeQuickChatController());

    ipcMain.removeAllListeners(IPC.getSystemLanguages);
    ipcMain.on(IPC.getSystemLanguages, (event: IpcMainEvent) => {
      event.returnValue =
        event.sender === runtime.mainWindow?.webContents &&
        event.senderFrame === event.sender.mainFrame
          ? app.getPreferredSystemLanguages()
          : [];
    });
    ipcMain.removeHandler(IPC.setLanguagePreference);
    ipcMain.handle(IPC.setLanguagePreference, (event, rawPreference: unknown) => {
      applyDesktopLanguagePreference(rawPreference, {
        isTrustedSender:
          event.sender === runtime.mainWindow?.webContents &&
          event.senderFrame === event.sender.mainFrame,
        preferencePath: config.desktopLanguagePreferencePath,
        onPreference: (language) => {
          setDesktopLanguagePreference(language);
          if (app.isReady()) deps.configureApplicationMenu();
        },
      });
    });

    ipcMain.removeHandler(IPC.setTheme);
    ipcMain.handle(IPC.setTheme, async (_event, rawTheme: unknown) => {
      const theme = getSafeTheme(rawTheme);
      if (!theme) {
        return;
      }

      nativeTheme.themeSource = theme;
    });

    ipcMain.removeHandler(IPC.setWindowMaterial);
    ipcMain.handle(IPC.setWindowMaterial, (event, rawInput: unknown) => {
      const input = parseDesktopWindowMaterial(rawInput);
      const window = BrowserWindow.fromWebContents(event.sender);
      if (process.platform !== "darwin" || !input || !window) return false;
      return deps.applyWindowMaterial(window, input);
    });

    ipcMain.removeHandler(IPC.getAppIcon);
    ipcMain.handle(IPC.getAppIcon, () => deps.readDesktopAppIcon());

    ipcMain.removeHandler(IPC.setAppIcon);
    const enqueueDesktopAppIconApply = createExclusiveApplyQueue(
      async (icon: SelectableDesktopAppIcon) => {
        const shouldPersist = shouldUpdateDesktopAppIcon(deps.readDesktopAppIcon(), icon);
        if (shouldPersist) deps.persistDesktopAppIcon(icon);
        if (!shouldPersist && process.platform !== "win32" && process.platform !== "darwin") return;
        await deps.applyDesktopAppIcon(icon, runtime.mainWindow, { flushShellIconCache: true });
      },
    );
    ipcMain.handle(IPC.setAppIcon, async (_event, rawIcon: unknown) => {
      if (!isSelectableDesktopAppIcon(rawIcon)) return;
      await enqueueDesktopAppIconApply(rawIcon);
    });

    ipcMain.removeHandler(IPC.contextMenu);
    ipcMain.handle(
      IPC.contextMenu,
      async (event, items: unknown, position?: { x: number; y: number }) => {
        const popupPosition =
          position &&
          Number.isFinite(position.x) &&
          Number.isFinite(position.y) &&
          position.x >= 0 &&
          position.y >= 0
            ? {
                x: Math.floor(position.x),
                y: Math.floor(position.y),
              }
            : null;

        const window = BrowserWindow.getFocusedWindow() ?? runtime.mainWindow;
        if (!window) return null;

        return new Promise<string | null>((resolve) => {
          const template = buildContextMenuTemplate(items, {
            platform: process.platform,
            decorateLabel: (label) =>
              process.platform === "darwin"
                ? `${label}${MAC_CONTEXT_MENU_LABEL_TRAILING_PADDING}`
                : label,
            resolveIcon: (item) =>
              resolveContextMenuIcon(
                event.sender,
                item as {
                  readonly iconCacheKey?: unknown;
                  readonly iconPngBytes?: unknown;
                  readonly iconDataUrl?: unknown;
                },
              ) ?? (item.destructive === true ? getDestructiveMenuIcon() : undefined),
            onSelect: resolve,
          });
          if (template.length === 0) {
            resolve(null);
            return;
          }

          const menu = Menu.buildFromTemplate(template);
          menu.popup({
            window,
            ...popupPosition,
            callback: () => resolve(null),
          });
        });
      },
    );

    registerSafariAccessIpc(ipcMain, {
      platform: process.platform,
      systemVersion: process.getSystemVersion(),
      execPath: process.execPath,
      appName: app.getName(),
      isTrustedRenderer: (id) => config.browserManager.isTrustedRenderer(id),
      openExternal: (url) => shell.openExternal(url),
      showItemInFolder: (path) => shell.showItemInFolder(path),
      homeDir: OS.homedir(),
    });

    ipcMain.removeHandler(IPC.openExternal);
    ipcMain.handle(IPC.openExternal, async (_event, rawUrl: unknown) => {
      const externalUrl = getSafeExternalUrl(rawUrl);
      if (!externalUrl) {
        return false;
      }

      try {
        await shell.openExternal(externalUrl);
        return true;
      } catch {
        return false;
      }
    });

    ipcMain.removeHandler(IPC.clipboardWriteImage);
    ipcMain.handle(IPC.clipboardWriteImage, async (_event, rawPayload: unknown) => {
      let image: Electron.NativeImage;
      if (rawPayload instanceof Uint8Array) {
        if (
          rawPayload.byteLength === 0 ||
          rawPayload.byteLength > MAX_CLIPBOARD_IMAGE_DATA_URL_LENGTH
        ) {
          return false;
        }
        image = nativeImage.createFromBuffer(Buffer.from(rawPayload));
      } else if (typeof rawPayload === "string") {
        if (rawPayload.length > MAX_CLIPBOARD_IMAGE_DATA_URL_LENGTH) {
          return false;
        }
        const dataUrl = rawPayload.trim();
        if (!dataUrl.startsWith("data:image/png;base64,")) {
          return false;
        }
        image = nativeImage.createFromDataURL(dataUrl);
      } else {
        return false;
      }

      if (image.isEmpty()) {
        return false;
      }

      clipboard.writeImage(image);
      return true;
    });

    ipcMain.removeHandler(IPC.showInFolder);
    ipcMain.handle(IPC.showInFolder, async (_event, rawPath: unknown) => {
      if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
        throw new Error("Missing folder path.");
      }
      const resolvedPath = Path.resolve(rawPath);

      let stats: FS.Stats;
      try {
        stats = await FS.promises.stat(resolvedPath);
      } catch {
        throw new Error(`Folder not found: ${resolvedPath}`);
      }

      await showInFileManager(resolvedPath, stats.isDirectory(), process.platform, shell);
    });

    ipcMain.removeHandler(IPC.windowMinimize);
    ipcMain.handle(IPC.windowMinimize, async (event) => {
      const window = BrowserWindow.fromWebContents(event.sender) ?? runtime.mainWindow;
      if (await config.hyprlandWindowControls?.minimize()) return;
      window?.minimize();
    });

    ipcMain.removeHandler(IPC.windowToggleMaximize);
    ipcMain.handle(IPC.windowToggleMaximize, async (event) => {
      const window = BrowserWindow.fromWebContents(event.sender) ?? runtime.mainWindow;
      if (!window) {
        return { isMaximized: false, isFullscreen: false };
      }
      const handledByHyprland = await config.hyprlandWindowControls?.toggleMaximize();
      if (!handledByHyprland) {
        if (window.isMaximized()) {
          window.unmaximize();
        } else {
          window.maximize();
        }
      }
      const state = await deps.readWindowControlState(window);
      window.webContents.send(IPC.windowState, state);
      return state;
    });

    ipcMain.removeHandler(IPC.windowClose);
    ipcMain.handle(IPC.windowClose, async (event) => {
      const window = BrowserWindow.fromWebContents(event.sender) ?? runtime.mainWindow;
      window?.close();
    });

    ipcMain.removeHandler(IPC.windowGetState);
    ipcMain.handle(IPC.windowGetState, async (event) => {
      const window = BrowserWindow.fromWebContents(event.sender) ?? runtime.mainWindow;
      return window
        ? deps.readWindowControlState(window)
        : { isMaximized: false, isFullscreen: false };
    });

    ipcMain.removeHandler(IPC.customTitleBarGetState);
    ipcMain.handle(IPC.customTitleBarGetState, async () => deps.getDesktopCustomTitleBarState());

    ipcMain.removeHandler(IPC.customTitleBarSetPreference);
    ipcMain.handle(IPC.customTitleBarSetPreference, async (_event, rawEnabled: unknown) => {
      if (typeof rawEnabled !== "boolean") {
        return deps.getDesktopCustomTitleBarState();
      }
      const state = await deps.getDesktopCustomTitleBarState();
      if (!state.supported) {
        return state;
      }
      writeCustomTitleBarPreference(config.desktopCustomTitleBarPath, {
        enabled: rawEnabled,
        roundedCorners: state.roundedCornersPreference,
      });
      return deps.getDesktopCustomTitleBarState();
    });

    ipcMain.removeHandler(IPC.customTitleBarSetRoundedCorners);
    ipcMain.handle(IPC.customTitleBarSetRoundedCorners, async (_event, rawEnabled: unknown) => {
      const state = await deps.getDesktopCustomTitleBarState();
      if (typeof rawEnabled !== "boolean" || !state.supported) {
        return state;
      }
      writeCustomTitleBarPreference(config.desktopCustomTitleBarPath, {
        enabled: state.preference,
        roundedCorners: rawEnabled,
      });
      return deps.getDesktopCustomTitleBarState();
    });

    ipcMain.removeHandler(IPC.keepAwake.getState);
    ipcMain.handle(IPC.keepAwake.getState, async () => deps.getKeepAwakeController().getState());

    ipcMain.removeHandler(IPC.keepAwake.setEnabled);
    ipcMain.handle(IPC.keepAwake.setEnabled, async (_event, rawEnabled: unknown) =>
      typeof rawEnabled === "boolean"
        ? deps.getKeepAwakeController().setEnabled(rawEnabled)
        : deps.getKeepAwakeController().getState(),
    );

    // The controller is the gate: it answers `supported: false` off macOS and on Stable.
    ipcMain.removeHandler(IPC.notchIsland.getState);
    ipcMain.handle(IPC.notchIsland.getState, async () =>
      deps.getNotchIslandController().getState(),
    );

    // Only the main window's top frame may say what the island shows; when that page
    // goes away the island empties instead of showing stale chats.
    ipcMain.removeAllListeners(IPC.notchIsland.publishSnapshot);
    ipcMain.on(IPC.notchIsland.publishSnapshot, (event: IpcMainEvent, rawSnapshot: unknown) => {
      if (
        event.sender !== runtime.mainWindow?.webContents ||
        event.senderFrame !== event.sender.mainFrame
      ) {
        return;
      }
      deps.publishNotchIslandSnapshot(event.sender, rawSnapshot);
    });

    // The transcript of the chat the island has open, from the same page as the snapshot.
    ipcMain.removeAllListeners(IPC.notchIsland.publishChat);
    ipcMain.on(IPC.notchIsland.publishChat, (event: IpcMainEvent, rawChat: unknown) => {
      if (
        event.sender !== runtime.mainWindow?.webContents ||
        event.senderFrame !== event.sender.mainFrame
      ) {
        return;
      }
      deps.publishNotchIslandChat(rawChat);
    });

    // The page draws the mini chat, so it knows when a new chat got its first message:
    // the window then grows from the composer to the full chat, where it is.
    ipcMain.removeAllListeners(IPC.miniChat.setCompact);
    ipcMain.on(IPC.miniChat.setCompact, (event: IpcMainEvent, rawCompact: unknown) => {
      if (
        event.sender !== runtime.mainWindow?.webContents ||
        event.senderFrame !== event.sender.mainFrame
      ) {
        return;
      }
      deps.setMiniChatCompactState(rawCompact);
    });

    // A compact mini chat is as tall as its composer, which the page measures.
    ipcMain.removeAllListeners(IPC.miniChat.setCompactHeight);
    ipcMain.on(IPC.miniChat.setCompactHeight, (event: IpcMainEvent, rawHeight: unknown) => {
      if (
        event.sender !== runtime.mainWindow?.webContents ||
        event.senderFrame !== event.sender.mainFrame
      ) {
        return;
      }
      deps.setMiniChatCompactHeightState(rawHeight);
    });

    // The mini chat's "Dock in notch": the island opens that chat itself.
    ipcMain.removeAllListeners(IPC.miniChat.dockChat);
    ipcMain.on(IPC.miniChat.dockChat, (event: IpcMainEvent, rawThreadId: unknown) => {
      if (
        event.sender !== runtime.mainWindow?.webContents ||
        event.senderFrame !== event.sender.mainFrame
      ) {
        return;
      }
      if (typeof rawThreadId !== "string" || rawThreadId.length === 0 || rawThreadId.length > 256) {
        return;
      }
      deps.getNotchIslandController().openChat(rawThreadId);
    });

    // The mini chat's "Open in app": the same path as a click on the island's row.
    ipcMain.removeAllListeners(IPC.miniChat.openThreadInApp);
    ipcMain.on(IPC.miniChat.openThreadInApp, (event: IpcMainEvent, rawThreadId: unknown) => {
      if (
        event.sender !== runtime.mainWindow?.webContents ||
        event.senderFrame !== event.sender.mainFrame
      ) {
        return;
      }
      if (typeof rawThreadId !== "string" || rawThreadId.length === 0 || rawThreadId.length > 256) {
        return;
      }
      deps.openThreadFromDesktop(rawThreadId, { stealAppFocus: true });
    });

    ipcMain.removeHandler(IPC.notchIsland.setEnabled);
    ipcMain.handle(IPC.notchIsland.setEnabled, async (_event, rawEnabled: unknown) =>
      typeof rawEnabled === "boolean"
        ? deps.getNotchIslandController().setEnabled(rawEnabled)
        : deps.getNotchIslandController().getState(),
    );

    // Qooqi Pro access, as the main window's app reads it from the account. Only that
    // page may grant it, the same page that publishes what the island shows.
    ipcMain.removeHandler(IPC.notchIsland.setEntitled);
    ipcMain.handle(IPC.notchIsland.setEntitled, async (event, rawEntitled: unknown) => {
      if (
        typeof rawEntitled !== "boolean" ||
        event.sender !== runtime.mainWindow?.webContents ||
        event.senderFrame !== event.sender.mainFrame
      ) {
        return deps.getNotchIslandController().getState();
      }
      return deps.getNotchIslandController().setEntitled(rawEntitled);
    });

    ipcMain.removeHandler(IPC.keepAwake.setRemoteAccessAllowed);
    ipcMain.handle(IPC.keepAwake.setRemoteAccessAllowed, async (_event, rawAllowed: unknown) =>
      typeof rawAllowed === "boolean"
        ? deps.getKeepAwakeController().setRemoteAccessAllowed(rawAllowed)
        : deps.getKeepAwakeController().getState(),
    );

    ipcMain.removeHandler(IPC.customTitleBarRelaunch);
    ipcMain.handle(IPC.customTitleBarRelaunch, async () => {
      app.relaunch();
      deps.requestGracefulAppQuit("custom-title-bar-relaunch");
    });

    ipcMain.removeHandler(IPC.computerSetCursorStyle);
    ipcMain.handle(IPC.computerSetCursorStyle, async (_event, rawStyle: unknown) => {
      await deps.setCuaCursorStyle(rawStyle);
    });

    ipcMain.removeAllListeners(IPC.computerPreviewSubscribe);
    ipcMain.on(IPC.computerPreviewSubscribe, (event: IpcMainEvent) => {
      deps.subscribeComputerPreview(event.sender);
    });
    ipcMain.removeAllListeners(IPC.computerPreviewUnsubscribe);
    ipcMain.on(IPC.computerPreviewUnsubscribe, (event: IpcMainEvent) => {
      deps.unsubscribeComputerPreview(event.sender.id);
    });

    ipcMain.removeHandler(IPC.audioLevel.setSource);
    ipcMain.handle(
      IPC.audioLevel.setSource,
      async (event, rawSource: unknown, rawMicrophoneId: unknown) =>
        deps.setAudioLevelSource(event.sender, rawSource, rawMicrophoneId),
    );

    ipcMain.removeHandler(IPC.audioLevel.listMicrophones);
    ipcMain.handle(IPC.audioLevel.listMicrophones, async () => deps.listAudioMicrophones());

    ipcMain.removeHandler(IPC.updateGetState);
    ipcMain.handle(IPC.updateGetState, async () => {
      await deps.ensureAutoUpdaterConfigured().catch((error: unknown) => {
        console.warn(`[desktop-updater] Updater setup failed: ${formatErrorMessage(error)}`);
      });
      return deps.getUpdateState();
    });

    ipcMain.removeHandler(IPC.updateCheck);
    ipcMain.handle(IPC.updateCheck, async () => {
      await deps.checkForUpdates("renderer");
      return deps.getUpdateState();
    });

    ipcMain.removeHandler(IPC.updateDownload);
    ipcMain.handle(IPC.updateDownload, async () => {
      const result = await deps.downloadAvailableUpdate();
      return {
        accepted: result.accepted,
        completed: result.completed,
        state: deps.getUpdateState(),
      } satisfies DesktopUpdateActionResult;
    });

    ipcMain.removeHandler(IPC.updateInstall);
    ipcMain.handle(IPC.updateInstall, async () => {
      if (runtime.isQuitting) {
        return {
          accepted: false,
          completed: false,
          state: deps.getUpdateState(),
        } satisfies DesktopUpdateActionResult;
      }
      const result = await deps.installDownloadedUpdate();
      return {
        accepted: result.accepted,
        completed: result.completed,
        state: deps.getUpdateState(),
      } satisfies DesktopUpdateActionResult;
    });

    ipcMain.removeHandler(IPC.notificationsIsSupported);
    ipcMain.handle(IPC.notificationsIsSupported, async () => Notification.isSupported());

    ipcMain.removeHandler(IPC.notificationsShow);
    ipcMain.handle(
      IPC.notificationsShow,
      async (event, input: DesktopNotificationWireInput | null | undefined) => {
        const iconImage = getNotificationIconCacheForSender(event.sender).resolve(input);
        const iconDataUrl = iconImage ? null : readNotificationIconDataUrl(input?.icon);
        return deps.showDesktopNotification({
          title: typeof input?.title === "string" ? input.title : "",
          body: typeof input?.body === "string" ? input.body : "",
          silent: input?.silent === true,
          suppressWhenForeground: input?.suppressWhenForeground === true,
          ...(typeof input?.threadId === "string" ? { threadId: input.threadId } : {}),
          ...(iconImage ? { iconImage } : iconDataUrl ? { iconDataUrl } : {}),
        });
      },
    );
    if (runtime.appSnapManager) {
      registerAppSnapIpcHandlers(ipcMain, runtime.appSnapManager, {
        openPermissionSettingsPane: (pane) => {
          const paneUrl = APP_SNAP_SETTINGS_PANE_URLS[pane];
          if (!paneUrl) return Promise.resolve(false);
          return shell
            .openExternal(paneUrl)
            .then(() => true)
            .catch(() => false);
        },
        restartApp: () => {
          app.relaunch();
          deps.requestGracefulAppQuit("appsnap-permission-relaunch");
        },
      });
    }
    registerDesktopVoiceTranscriptionHandler();
    deps.startBrowserPerformanceLogging();
    registerBrowserIpcHandlers(
      ipcMain,
      config.browserManager,
      waitForBrowserSessionReady ? { waitForBrowserSessionReady } : {},
    );
    registerBrowserVaultIpc(
      ipcMain,
      config.browserManager,
      config.browserVault,
      () => {
        runtime.mainWindow?.webContents.send(IPC.browser.vault.changed);
      },
      new BrowserCookieImport(
        Path.join(config.baseDir, "browser-engine"),
        config.browserManager,
        async () => {
          await deps.waitForBrowserHostIdle();
        },
        async (domains) => {
          if (!runtime.browserSessionRestore) {
            throw new Error("Browser session restoration is unavailable.");
          }
          try {
            await runtime.browserSessionRestore.rememberImport(domains);
          } catch (error) {
            const allowed = [
              "Secure browser session storage is unavailable.",
              "Browser session metadata could not be read.",
              "Browser session metadata is unsupported.",
              "Secure browser session persistence failed.",
            ];
            console.warn(
              "[Qooqi browser]",
              error instanceof Error && allowed.includes(error.message)
                ? error.message
                : "Browser session checkpoint failed.",
            );
            throw new Error("Browser session checkpoint failed.", { cause: error });
          }
        },
      ),
    );
  }

  return {
    registerIpcHandlers,
  };
}
