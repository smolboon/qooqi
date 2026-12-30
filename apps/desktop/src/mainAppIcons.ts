import * as ChildProcess from "node:child_process";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";

import { app, type BrowserWindow, nativeImage, nativeTheme, shell } from "electron";

import {
  desktopAppIconResourceName,
  MAC_DOCK_ICON_SCALE_FACTOR,
  readDesktopAppIconPreference,
  type SelectableDesktopAppIcon,
  usesMacBundleAppIcon,
  writeDesktopAppIconPreference,
} from "./desktopAppIcon";
import {
  linuxDataHome,
  persistLinuxAppIcon,
  registerLinuxSchemeHandler,
  resolveLinuxDesktopIconName,
  syncLinuxAppImageDesktopEntry,
} from "./linuxAppIcon";
import { persistMacAppIcon } from "./macAppIcon";
import {
  LSREGISTER_PATH,
  parseLastLaunchVersion,
  resolveLaunchVersionRecordPath,
  resolveMacAppBundlePath,
  serializeLaunchVersionRecord,
  shouldRefreshIconCache,
} from "./macIconCacheRefresh";
import { type DesktopRuntimeState, formatErrorMessage, safeConsoleError } from "./mainRuntimeState";
import {
  applyWindowsShellAppUserModel,
  nativeWindowHandleToHwnd,
} from "./windowsShellAppUserModel";
import { extractIcoPngImages, toWindowsShellIco } from "./windowsShellIco";
import {
  applyWindowsTaskbarIcon,
  collectWindowsShortcutPaths,
  nextWindowsShellIconCacheKey,
  resolveWindowsShellIconCacheDirectory,
  syncWindowsShortcutIcons,
  windowsShellIconCachePath,
  windowsShellIconContentKey,
} from "./windowsTaskbarIcon";

export function createAppIcons(runtime: DesktopRuntimeState) {
  const { config } = runtime;
  const windowsTaskbarIcoBytesCache = new Map<string, Buffer>();
  let windowsShellStampTimer: ReturnType<typeof setImmediate> | null = null;
  let windowsShellStampResolve: (() => void) | null = null;
  let desktopAppIconApplyTail: Promise<void> = Promise.resolve();

  function resolveResourcePath(fileName: string): string | null {
    const candidates = [
      Path.join(__dirname, "../resources", fileName),
      Path.join(__dirname, "../prod-resources", fileName),
      Path.join(process.resourcesPath, "resources", fileName),
      Path.join(process.resourcesPath, fileName),
    ];

    for (const candidate of candidates) {
      if (FS.existsSync(candidate)) {
        return candidate;
      }
    }

    return null;
  }

  function resolveIconPath(ext: "ico" | "icns" | "png"): string | null {
    return resolveResourcePath(`icon.${ext}`);
  }

  function resolveNotificationIconPath(): string | null {
    if (process.platform === "darwin") {
      return null;
    }
    if (process.platform === "win32") {
      return resolveResourcePath("qooqi.png") ?? resolveIconPath("ico");
    }
    return resolveResourcePath("qooqi.png") ?? resolveIconPath("png");
  }

  function usesLegacyMacDockIcon(): boolean {
    if (process.platform !== "darwin") return false;
    const darwinMajor = Number.parseInt(OS.release().split(".")[0] ?? "", 10);
    return Number.isFinite(darwinMajor) && darwinMajor < 25;
  }

  function readDesktopAppIcon(): SelectableDesktopAppIcon {
    const fallbackIcon =
      config.desktopFlavor === "production" && process.platform === "darwin" ? "dark" : "default";
    return readDesktopAppIconPreference(config.desktopAppIconPath, {
      fallbackIcon,
      onResetError: (error) => {
        safeConsoleError("[desktop] Failed to reset unrecognized app icon preference", error);
      },
    });
  }

  function persistDesktopAppIcon(icon: SelectableDesktopAppIcon): void {
    writeDesktopAppIconPreference(config.desktopAppIconPath, icon);
  }

  function windowsShortcutSearchDirectories(): string[] {
    const appData = process.env.APPDATA?.trim() ?? "";
    const programData =
      process.env.ProgramData?.trim() ?? Path.join(Path.parse(OS.homedir()).root, "ProgramData");
    return [
      Path.join(OS.homedir(), "Desktop"),
      Path.join(OS.homedir(), "OneDrive", "Desktop"),
      Path.join(programData, "Microsoft", "Windows", "Start Menu", "Programs"),
      Path.join(OS.homedir(), "..", "Public", "Desktop"),
      ...(appData.length > 0
        ? [
            Path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs"),
            Path.join(
              appData,
              "Microsoft",
              "Internet Explorer",
              "Quick Launch",
              "User Pinned",
              "TaskBar",
            ),
          ]
        : []),
    ];
  }

  function syncWindowsTaskbarShortcuts(shellIconPath: string): string[] {
    // Point shortcuts at the materialized ICO; reverting to process.execPath leaves Explorer serving the old icon from its AUMID cache.
    const shortcutIconPath = shellIconPath;
    const shortcutPaths = collectWindowsShortcutPaths({
      directories: windowsShortcutSearchDirectories(),
      readdir: (directory) => FS.readdirSync(directory),
      isDirectory: (path) => {
        try {
          return FS.statSync(path).isDirectory();
        } catch {
          return false;
        }
      },
    });
    const { matched } = syncWindowsShortcutIcons({
      iconPath: shortcutIconPath,
      iconIndex: 0,
      appId: config.appUserModelId,
      executablePath: process.execPath,
      shortcutPaths,
      readShortcut: (shortcutPath) => {
        try {
          return shell.readShortcutLink(shortcutPath);
        } catch {
          return null;
        }
      },
      updateShortcut: (shortcutPath, iconPath, iconIndex) => {
        try {
          const current = shell.readShortcutLink(shortcutPath);
          return shell.writeShortcutLink(shortcutPath, "update", {
            ...current,
            icon: iconPath,
            iconIndex,
            appUserModelId: config.appUserModelId,
          });
        } catch {
          return false;
        }
      },
    });
    return matched;
  }

  function toWindowsTaskbarIcoBytes(sourcePath: string): Buffer {
    const cached = windowsTaskbarIcoBytesCache.get(sourcePath);
    if (cached) return cached;
    const sourceBytes = FS.readFileSync(sourcePath);
    try {
      if (extractIcoPngImages(sourceBytes).length === 0) {
        windowsTaskbarIcoBytesCache.set(sourcePath, sourceBytes);
        return sourceBytes;
      }
      const converted = toWindowsShellIco(sourceBytes, (png, size) => {
        const image = nativeImage.createFromBuffer(png);
        if (image.isEmpty()) return null;
        const resized = image.resize({ width: size, height: size });
        const bgra = resized.toBitmap();
        if (bgra.length !== size * size * 4) return null;
        return { width: size, height: size, bgra };
      });
      windowsTaskbarIcoBytesCache.set(sourcePath, converted);
      return converted;
    } catch {
      return sourceBytes;
    }
  }

  function materializeWindowsShellIcon(icon: SelectableDesktopAppIcon, sourcePath: string): string {
    const bytes = toWindowsTaskbarIcoBytes(sourcePath);
    const contentKey = windowsShellIconContentKey(icon, bytes);
    const cacheKey = nextWindowsShellIconCacheKey(contentKey);
    const fallbackDirectory = Path.join(config.stateDir, "taskbar-icons");
    const directories = [
      ...new Set([
        resolveWindowsShellIconCacheDirectory({
          executablePath: process.execPath,
          fallbackDirectory,
        }),
        fallbackDirectory,
      ]),
    ];
    let lastError: unknown;
    for (const directory of directories) {
      try {
        FS.mkdirSync(directory, { recursive: true });
        const destinationPath = windowsShellIconCachePath(directory, cacheKey);
        if (FS.existsSync(destinationPath)) return destinationPath;
        try {
          FS.writeFileSync(destinationPath, bytes);
        } catch (error) {
          if (!FS.existsSync(destinationPath)) throw error;
        }
        return destinationPath;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error("Failed to materialize Windows shell icon");
  }

  async function syncMacAppBundleIcon(iconPath: string | null): Promise<void> {
    if (!app.isPackaged) return;
    const bundlePath = resolveMacAppBundlePath(process.execPath, process.platform);
    if (!bundlePath) return;
    await persistMacAppIcon({
      bundlePath,
      cacheDirectory: Path.join(config.stateDir, "mac-app-icons"),
      png: iconPath === null ? null : nativeImage.createFromPath(iconPath).toPNG(),
    });
  }

  function cancelDeferredWindowsShellStamp(): void {
    if (windowsShellStampTimer === null) return;
    clearImmediate(windowsShellStampTimer);
    windowsShellStampTimer = null;
    const resolve = windowsShellStampResolve;
    windowsShellStampResolve = null;
    resolve?.();
  }

  function stampWindowsShellAppUserModel(
    input: Parameters<typeof applyWindowsShellAppUserModel>[0],
    options?: {
      flush?: boolean;
    },
  ): void {
    try {
      applyWindowsShellAppUserModel(input, Path.join(config.stateDir, "taskbar-icons"), options);
    } catch (error) {
      console.warn(
        `[desktop] Failed to stamp Windows AppUserModel icon properties: ${formatErrorMessage(error)}`,
      );
    }
  }

  function queueWindowsShellAppUserModelStamp(
    input: Parameters<typeof applyWindowsShellAppUserModel>[0],
    options?: {
      flush?: boolean;
      immediate?: boolean;
    },
  ): Promise<void> {
    cancelDeferredWindowsShellStamp();
    if (options?.immediate === true) {
      stampWindowsShellAppUserModel(input, options);
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      windowsShellStampResolve = resolve;
      windowsShellStampTimer = setImmediate(() => {
        windowsShellStampTimer = null;
        windowsShellStampResolve = null;
        stampWindowsShellAppUserModel(input, options);
        resolve();
      });
    });
  }

  // Wayland windows carry no icon; docks match app_id to the desktop entry's `Icon=` name, so install the artwork under that name.
  function syncLinuxIconThemeArtwork(image: Electron.NativeImage): void {
    if (!app.isPackaged) return;
    const homeDir = app.getPath("home");
    const iconName = resolveLinuxDesktopIconName({
      env: process.env,
      homeDir,
      flavor: config.desktopFlavor,
    });
    if (iconName === null) return;
    try {
      persistLinuxAppIcon({
        dataHome: linuxDataHome(process.env, homeDir),
        iconName,
        renderPng: (size) => image.resize({ width: size, height: size, quality: "best" }).toPNG(),
      });
    } catch (error) {
      console.warn(
        `[desktop] Failed to update the Linux icon theme artwork: ${formatErrorMessage(error)}`,
      );
    }
  }

  function syncLinuxAppImageIntegration(): void {
    if (process.platform !== "linux" || !app.isPackaged) return;
    try {
      const result = syncLinuxAppImageDesktopEntry({
        env: process.env,
        homeDir: app.getPath("home"),
        execPath: process.execPath,
        flavor: config.desktopFlavor,
      });
      if (result.status === "written" || result.status === "removed") {
        console.info(`[desktop] AppImage desktop entry ${result.status}: ${result.path}`);
      }
      if (result.status === "written" || result.status === "unchanged") {
        void registerLinuxSchemeHandler({
          env: process.env,
          flavor: config.desktopFlavor,
          platform: process.platform,
        });
      }
    } catch (error) {
      console.warn(
        `[desktop] Failed to sync the AppImage desktop entry: ${formatErrorMessage(error)}`,
      );
    }
  }

  function enqueueDesktopAppIconJob(job: () => Promise<void>): Promise<void> {
    const run = desktopAppIconApplyTail.then(job, job);
    desktopAppIconApplyTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function applyDesktopAppIconUnlocked(
    icon: SelectableDesktopAppIcon,
    window: BrowserWindow | null = runtime.mainWindow,
    options?: { reregisterTaskbarButton?: boolean; flushShellIconCache?: boolean },
  ): Promise<void> {
    if (
      process.platform !== "darwin" &&
      process.platform !== "linux" &&
      process.platform !== "win32"
    ) {
      return;
    }
    if (
      usesMacBundleAppIcon({
        icon,
        platform: process.platform,
        usesLegacyDockIcon: usesLegacyMacDockIcon(),
      })
    ) {
      // Remove the persistent override before asking AppKit to reload the bundle icon, or it can read the old artwork again.
      await syncMacAppBundleIcon(null);
      app.dock?.setIcon(null as unknown as Electron.NativeImage);
      return;
    }

    const resourceName = desktopAppIconResourceName({
      icon,
      platform: process.platform,
      isDarkAppearance: process.platform === "darwin" && nativeTheme.shouldUseDarkColors,
    });
    const iconPath = resolveResourcePath(resourceName);
    if (!iconPath) return;

    if (process.platform === "darwin") {
      const dockImage = nativeImage.createFromBuffer(FS.readFileSync(iconPath), {
        scaleFactor: MAC_DOCK_ICON_SCALE_FACTOR,
      });
      if (dockImage.isEmpty()) return;
      app.dock?.setIcon(dockImage);
      await syncMacAppBundleIcon(iconPath);
      return;
    }

    const image = nativeImage.createFromPath(iconPath);
    if (image.isEmpty()) return;

    if (process.platform === "win32") {
      let shellIconPath = iconPath;
      try {
        shellIconPath = materializeWindowsShellIcon(icon, iconPath);
      } catch (error) {
        console.warn(
          `[desktop] Failed to materialize Windows taskbar icon: ${formatErrorMessage(error)}`,
        );
      }
      let matchedShortcuts: string[] = [];
      try {
        matchedShortcuts = syncWindowsTaskbarShortcuts(shellIconPath);
      } catch (error) {
        console.warn(
          `[desktop] Failed to sync Windows shortcut icons: ${formatErrorMessage(error)}`,
        );
      }
      let hwnd: bigint | null = null;
      try {
        const handle = window?.getNativeWindowHandle();
        if (handle) hwnd = nativeWindowHandleToHwnd(handle);
      } catch {
        hwnd = null;
      }
      // Never block window creation on Explorer COM: a synchronous icon message deadlocked Electron's spawnSync. Stamp next turn.
      try {
        applyWindowsTaskbarIcon({
          window,
          iconPath: shellIconPath,
          identity: {
            appId: config.appUserModelId,
            relaunchCommand: `"${process.execPath}"`,
            relaunchDisplayName: config.appDisplayName,
          },
          reregisterTaskbarButton: false,
        });
      } catch (error) {
        console.warn(
          `[desktop] Failed to apply Windows taskbar icon: ${formatErrorMessage(error)}`,
        );
        try {
          window?.setIcon(shellIconPath);
        } catch (iconError) {
          console.warn(
            `[desktop] Failed to set Windows window icon: ${formatErrorMessage(iconError)}`,
          );
        }
      }
      await queueWindowsShellAppUserModelStamp(
        {
          appId: config.appUserModelId,
          iconPath: shellIconPath,
          relaunchCommand: `"${process.execPath}"`,
          displayName: config.appDisplayName,
          shortcutPaths: matchedShortcuts,
          hwnd,
        },
        {
          flush: options?.flushShellIconCache === true,
          immediate: options?.flushShellIconCache === true,
        },
      );
      return;
    }
    window?.setIcon(image);
    syncLinuxIconThemeArtwork(image);
  }

  async function applyDesktopAppIcon(
    icon: SelectableDesktopAppIcon,
    window: BrowserWindow | null = runtime.mainWindow,
    options?: { reregisterTaskbarButton?: boolean; flushShellIconCache?: boolean },
  ): Promise<void> {
    return enqueueDesktopAppIconJob(() => applyDesktopAppIconUnlocked(icon, window, options));
  }

  function applyPersistedDesktopAppIcon(
    window: BrowserWindow | null = runtime.mainWindow,
    options?: { reregisterTaskbarButton?: boolean; flushShellIconCache?: boolean },
  ): Promise<void> {
    return enqueueDesktopAppIconJob(() =>
      applyDesktopAppIconUnlocked(readDesktopAppIcon(), window, options),
    );
  }

  function applyInitialMacDockIcon(): void {
    if (process.platform !== "darwin" || !app.dock) {
      return;
    }
    void applyPersistedDesktopAppIcon().catch((error) => {
      safeConsoleError("[desktop] Failed to persist the macOS app icon", error);
    });
  }

  function registerMacAppearanceIconSync(): void {
    if (process.platform !== "darwin") {
      return;
    }
    // macOS does not swap a runtime dock image on appearance change, so re-apply the persisted preference; the bundle icon adapts itself.
    nativeTheme.on("updated", () => {
      void applyPersistedDesktopAppIcon().catch((error) => {
        safeConsoleError("[desktop] Failed to persist the macOS app icon", error);
      });
    });
  }

  function readLaunchVersionRecordContents(): string | null {
    try {
      return FS.readFileSync(resolveLaunchVersionRecordPath(app.getPath("userData")), "utf8");
    } catch {
      return null;
    }
  }

  function persistLastLaunchVersion(version: string): void {
    const recordPath = resolveLaunchVersionRecordPath(app.getPath("userData"));
    try {
      // userData may not exist on a clean first launch; create it or the record silently fails and the refresh re-runs every launch.
      FS.mkdirSync(Path.dirname(recordPath), { recursive: true });
      FS.writeFileSync(recordPath, serializeLaunchVersionRecord(version));
    } catch (error) {
      console.warn("[desktop] Failed to persist last launch version", error);
    }
  }

  // macOS caches icons by bundle path and identifier; an in-place update swap keeps the old icon until Launch Services re-reads it.
  function refreshMacIconCacheOnVersionChange(): void {
    if (process.platform !== "darwin" || !app.isPackaged) {
      return;
    }

    const currentVersion = app.getVersion();
    const previousVersion = parseLastLaunchVersion(readLaunchVersionRecordContents());
    if (!shouldRefreshIconCache(previousVersion, currentVersion)) {
      return;
    }

    persistLastLaunchVersion(currentVersion);

    const bundlePath = resolveMacAppBundlePath(process.execPath, process.platform);
    if (!bundlePath || !FS.existsSync(LSREGISTER_PATH)) {
      return;
    }

    // Bump the bundle mtime so Launch Services notices the swap; the signature covers Contents, not the directory mtime, so this is safe.
    try {
      const now = new Date();
      FS.utimesSync(bundlePath, now, now);
    } catch {}

    const child = ChildProcess.spawn(LSREGISTER_PATH, ["-f", bundlePath], { stdio: "ignore" });
    child.unref();
    child.once("error", (error) => {
      console.warn("[desktop] Failed to refresh macOS icon cache after update", error);
    });
    child.once("exit", (code) => {
      console.info(
        `[desktop] Refreshed macOS icon registration after update ${previousVersion ?? "(none)"} -> ${currentVersion} (lsregister exit ${code ?? "unknown"}).`,
      );
    });
  }

  function getIconOption(): { icon: string } | Record<string, never> {
    if (process.platform === "darwin") return {};
    if (process.platform !== "linux" && process.platform !== "win32") return {};
    const icon = readDesktopAppIcon();
    const resourceName = desktopAppIconResourceName({
      icon,
      platform: process.platform,
      isDarkAppearance: false,
    });
    const iconPath = resolveResourcePath(resourceName);
    if (!iconPath) return {};
    if (process.platform !== "win32") return { icon: iconPath };
    try {
      return { icon: materializeWindowsShellIcon(icon, iconPath) };
    } catch (error) {
      console.warn(
        `[desktop] Failed to materialize Windows window icon: ${formatErrorMessage(error)}`,
      );
      return { icon: iconPath };
    }
  }

  return {
    resolveNotificationIconPath,
    readDesktopAppIcon,
    persistDesktopAppIcon,
    syncLinuxAppImageIntegration,
    applyDesktopAppIcon,
    applyPersistedDesktopAppIcon,
    applyInitialMacDockIcon,
    registerMacAppearanceIconSync,
    readLaunchVersionRecordContents,
    refreshMacIconCacheOnVersionChange,
    getIconOption,
  };
}
