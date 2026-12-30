import { isBetaFeatureEnabled, MATES_BETA_FEATURE } from "@qooqi/shared/betaFeatures";
import { app, BrowserWindow, Menu, type MenuItemConstructorOptions } from "electron";

import { t, translateNativeMenuRoles } from "./i18n";
import { type DesktopRuntimeState, IPC } from "./mainRuntimeState";
import {
  applyDesktopPhysicalZoomAction,
  DEFAULT_DESKTOP_MENU_ACCELERATORS,
  type DesktopMenuAccelerators,
  resolveDesktopMenuAccelerator,
  resolveDesktopPhysicalZoomAction,
  resolveDesktopZoomShortcutAction,
  resolveKeyboardShortcutsMenuAccelerator,
  resolveMatesMenuAccelerator,
  resolveReportedMenuAccelerators,
  sameDesktopMenuAccelerators,
  shouldUseNativeZoomMenuRoles,
} from "./menuShortcuts";

const DESKTOP_MENU_ZOOM_FACTOR_STEP = 1.1;
const DESKTOP_MENU_MIN_ZOOM_FACTOR = 0.25;
const DESKTOP_MENU_MAX_ZOOM_FACTOR = 5;

export function translateAutoUpdateDisabledReason(reason: string): string {
  const keys: Readonly<Record<string, string>> = {
    "Automatic updates are not available because no update feed is configured.":
      "desktop:automaticUpdatesAreNotAvailableBecauseNoUpdateFeed",
    "Automatic updates are only available in packaged production builds.":
      "desktop:automaticUpdatesAreOnlyAvailableInPackagedProductionBuilds",
    "Automatic updates are disabled by the QOOQI_DISABLE_AUTO_UPDATE setting.":
      "desktop:automaticUpdatesAreDisabledByTheQOOQIDISABLEAUTO",
    "Automatic updates on Linux require running the AppImage build.":
      "desktop:automaticUpdatesOnLinuxRequireRunningTheAppImageBuild",
  };
  return keys[reason] ? t(keys[reason]) : reason;
}

export interface AppMenuDeps {
  readonly isMacUpdateShuttingDown: () => boolean;
  readonly isAppWindow: (window: BrowserWindow) => boolean;
  readonly getAppWindows: () => BrowserWindow[];
  readonly createWindow: () => BrowserWindow;
  readonly onCheckForUpdates: () => void;
}

export function createAppMenu(runtime: DesktopRuntimeState, deps: AppMenuDeps) {
  const { config } = runtime;
  let desktopMenuAccelerators: DesktopMenuAccelerators = DEFAULT_DESKTOP_MENU_ACCELERATORS;

  // Menu actions belong to the app window: the mini chat has no page of its own.
  function resolveMenuTargetWindow(): BrowserWindow | null {
    const focused = BrowserWindow.getFocusedWindow();
    const focusedAppWindow = focused && deps.isAppWindow(focused) ? focused : null;
    return focusedAppWindow ?? runtime.mainWindow ?? deps.getAppWindows()[0] ?? null;
  }

  function dispatchMenuAction(action: string): void {
    if (runtime.isQuitting || deps.isMacUpdateShuttingDown()) return;
    const existingWindow = resolveMenuTargetWindow();
    const targetWindow = existingWindow ?? deps.createWindow();
    if (!existingWindow) {
      runtime.mainWindow = targetWindow;
    }

    const send = () => {
      if (targetWindow.isDestroyed() || runtime.isQuitting || deps.isMacUpdateShuttingDown()) {
        return;
      }
      targetWindow.webContents.send(IPC.menuAction, action);
      if (targetWindow === runtime.mainWindow) {
        runtime.cancelPendingMainWindowHide?.();
      }
      if (!targetWindow.isVisible()) {
        targetWindow.show();
      }
      targetWindow.focus();
    };

    if (targetWindow.webContents.isLoadingMainFrame()) {
      targetWindow.webContents.once("did-finish-load", send);
      return;
    }

    send();
  }

  function sendDesktopZoomFactor(webContents: Electron.WebContents): void {
    if (webContents.isDestroyed()) return;
    webContents.send(IPC.zoomFactorChanged, webContents.getZoomFactor());
  }

  function attachDesktopZoomFactorSync(window: BrowserWindow): void {
    const notify = () => sendDesktopZoomFactor(window.webContents);
    window.webContents.on("zoom-changed", notify);
    window.webContents.on("did-finish-load", notify);
  }

  function adjustWebContentsZoom(webContents: Electron.WebContents, multiplier: number): void {
    const nextZoomFactor = Math.min(
      DESKTOP_MENU_MAX_ZOOM_FACTOR,
      Math.max(DESKTOP_MENU_MIN_ZOOM_FACTOR, webContents.getZoomFactor() * multiplier),
    );
    webContents.setZoomFactor(nextZoomFactor);
  }

  function handleDesktopPhysicalZoomShortcut(
    event: Electron.Event,
    input: Electron.Input,
    target: Electron.WebContents,
  ): boolean {
    const action = resolveDesktopPhysicalZoomAction(process.platform, input);
    if (!action || target.isDestroyed()) {
      return false;
    }

    event.preventDefault();
    applyDesktopPhysicalZoomAction(target, action);
    return true;
  }

  function handleDesktopZoomShortcut(
    event: Electron.Event,
    input: Electron.Input,
    target: Electron.WebContents,
  ): boolean {
    const action = resolveDesktopZoomShortcutAction(process.platform, input);
    if (!action || target.isDestroyed()) {
      return false;
    }

    event.preventDefault();
    if (action === "resetZoom") {
      target.setZoomFactor(1);
    } else {
      adjustWebContentsZoom(
        target,
        action === "zoomIn" ? DESKTOP_MENU_ZOOM_FACTOR_STEP : 1 / DESKTOP_MENU_ZOOM_FACTOR_STEP,
      );
    }
    return true;
  }

  function attachDesktopPhysicalZoomShortcuts(window: BrowserWindow): void {
    window.webContents.on("before-input-event", (event, input) => {
      if (handleDesktopPhysicalZoomShortcut(event, input, window.webContents)) return;
      handleDesktopZoomShortcut(event, input, window.webContents);
    });
  }

  function resetWindowZoomFromMenu(): void {
    resolveMenuTargetWindow()?.webContents.setZoomFactor(1);
  }

  function adjustWindowZoomFromMenu(multiplier: number): void {
    const webContents = resolveMenuTargetWindow()?.webContents;
    if (!webContents) return;
    adjustWebContentsZoom(webContents, multiplier);
  }

  function configureApplicationMenu(): void {
    const template: MenuItemConstructorOptions[] = [];
    const keyboardShortcutsAccelerator = resolveKeyboardShortcutsMenuAccelerator(process.platform);
    const acceleratorProps = (
      accelerator: MenuItemConstructorOptions["accelerator"] | null,
    ): Pick<MenuItemConstructorOptions, "accelerator"> => {
      if (!accelerator) return {};
      const resolved = resolveDesktopMenuAccelerator(process.platform, accelerator);
      return resolved ? { accelerator: resolved } : {};
    };
    const zoomMenuItems: MenuItemConstructorOptions[] = shouldUseNativeZoomMenuRoles(
      process.platform,
    )
      ? [
          { role: "resetZoom" },
          { role: "zoomIn", ...acceleratorProps("CmdOrCtrl+=") },
          { role: "zoomIn", ...acceleratorProps("CmdOrCtrl+Plus"), visible: false },
          { role: "zoomOut" },
        ]
      : [
          { label: t("desktop:resetZoom"), click: () => resetWindowZoomFromMenu() },
          {
            label: t("desktop:zoomIn"),
            click: () => adjustWindowZoomFromMenu(DESKTOP_MENU_ZOOM_FACTOR_STEP),
          },
          {
            label: t("desktop:zoomOut"),
            click: () => adjustWindowZoomFromMenu(1 / DESKTOP_MENU_ZOOM_FACTOR_STEP),
          },
        ];

    if (process.platform === "darwin") {
      template.push({
        label: app.name,
        submenu: [
          { role: "about" },
          {
            label: t("desktop:checkForUpdates"),
            click: () => deps.onCheckForUpdates(),
          },
          { type: "separator" },
          {
            label: t("desktop:settings"),
            accelerator: "CmdOrCtrl+,",
            click: () => dispatchMenuAction("open-settings"),
          },
          { type: "separator" },
          { role: "services" },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit" },
        ],
      });
    }

    template.push(
      {
        label: t("desktop:file"),
        submenu: [
          ...(process.platform === "darwin"
            ? []
            : [
                {
                  label: t("desktop:settings"),
                  ...acceleratorProps("CmdOrCtrl+,"),
                  click: () => dispatchMenuAction("open-settings"),
                },
                { type: "separator" as const },
              ]),
          { role: process.platform === "darwin" ? "close" : "quit" },
        ],
      },
      { role: "editMenu" },
      {
        label: t("desktop:diff_view"),
        submenu: [
          {
            label: t("desktop:newTerminalTab"),
            ...acceleratorProps(desktopMenuAccelerators["terminal.new"]),
            click: () => dispatchMenuAction("new-terminal-tab"),
          },
          { type: "separator" },
          {
            label: t("desktop:toggleSidebar"),
            ...acceleratorProps(desktopMenuAccelerators["sidebar.toggle"]),
            click: () => dispatchMenuAction("toggle-sidebar"),
          },
          {
            label: t("desktop:toggleBrowser"),
            ...acceleratorProps(desktopMenuAccelerators["browser.toggle"]),
            click: () => dispatchMenuAction("toggle-browser"),
          },
          { type: "separator" },
          { role: "reload" },
          { role: "forceReload" },
          { role: "toggleDevTools" },
          { type: "separator" },
          ...zoomMenuItems,
          { type: "separator" },
          { role: "togglefullscreen" },
        ],
      },
      ...(isBetaFeatureEnabled(MATES_BETA_FEATURE, config.desktopFlavor)
        ? [
            {
              label: t("desktop:matesMenu"),
              submenu: [
                {
                  label: t("desktop:openMates"),
                  ...acceleratorProps(resolveMatesMenuAccelerator(process.platform) ?? null),
                  click: () => dispatchMenuAction("mates-open"),
                },
                { type: "separator" as const },
                {
                  label: t("desktop:newMate"),
                  click: () => dispatchMenuAction("mates-new-mate"),
                },
                {
                  label: t("desktop:stopAllMates"),
                  click: () => dispatchMenuAction("mates-stop-all"),
                },
              ],
            },
          ]
        : []),
      { role: "windowMenu" },
      {
        role: "help",
        submenu: [
          {
            label: t("desktop:nav_shortcuts"),
            ...(keyboardShortcutsAccelerator ? { accelerator: keyboardShortcutsAccelerator } : {}),
            click: () => dispatchMenuAction("show-shortcuts"),
          },
          { type: "separator" },
          {
            label: t("desktop:checkForUpdates"),
            click: () => deps.onCheckForUpdates(),
          },
        ],
      },
    );

    const applicationMenu = Menu.buildFromTemplate(template);
    translateNativeMenuRoles(applicationMenu, config.appDisplayName);
    Menu.setApplicationMenu(applicationMenu);
  }

  function setMenuShortcuts(rawShortcuts: unknown): void {
    const accelerators = resolveReportedMenuAccelerators(rawShortcuts, process.platform);
    if (!accelerators || sameDesktopMenuAccelerators(accelerators, desktopMenuAccelerators)) return;
    desktopMenuAccelerators = accelerators;
    if (runtime.desktopShellSetupStarted) configureApplicationMenu();
  }

  return {
    resolveMenuTargetWindow,
    dispatchMenuAction,
    attachDesktopZoomFactorSync,
    handleDesktopPhysicalZoomShortcut,
    handleDesktopZoomShortcut,
    attachDesktopPhysicalZoomShortcuts,
    configureApplicationMenu,
    setMenuShortcuts,
  };
}
