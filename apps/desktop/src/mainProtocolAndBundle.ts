import * as FS from "node:fs";
import * as Path from "node:path";
// Electron-only builtin that sees app.asar as a real file, needed to stat the archive itself for swap detection.
import * as OriginalFS from "original-fs";

import {
  canOverrideDesktopSmokeUserData,
  QOOQI_DESKTOP_SMOKE_USER_DATA_ENV,
} from "@qooqi/shared/desktopIdentity";
import { ensureStaticSnapshot, findAsarArchivePath } from "@qooqi/shared/staticSnapshot";
import { app, BrowserWindow, dialog, protocol } from "electron";

import {
  bundleSignatureFromStats,
  isBundleStable,
  isBundleSwapped,
  isWatchableBundlePath,
  type BundleSignature,
} from "./bundleSwapDetection";
import { createDesktopStaticProtocolResolver } from "./desktopStaticProtocol";
import {
  repairBrowserProfileFromBridgeManifest,
  resolveDesktopAppDataBase,
  resolveDesktopUserDataPath,
} from "./desktopUserDataProfile";
import { t } from "./i18n";
import { LOCAL_HTML_PREVIEW_SCHEME } from "./localHtmlPreviewProtocol";
import {
  type BundleIdentity,
  type DesktopRuntimeState,
  formatErrorMessage,
  resolveAppRoot,
} from "./mainRuntimeState";
import { REMOTE_RESOURCE_SCHEME } from "./remoteResourceBroker";

const COMMIT_HASH_PATTERN = /^[0-9a-f]{7,40}$/i;
const COMMIT_HASH_DISPLAY_LENGTH = 12;
const FOCUSED_BUNDLE_SWAP_POLL_INTERVAL_MS = 15_000;
const BACKGROUND_BUNDLE_SWAP_POLL_INTERVAL_MS = 60_000;

export interface ServedStaticRoot {
  readonly dir: string;
  readonly snapshotted: boolean;
}

export class BundleChangedDuringStartupError extends Error {
  readonly bundlePath: string;
  readonly baseline: BundleSignature | null;
  readonly current: BundleSignature | null;

  constructor(input: {
    bundlePath: string;
    baseline: BundleSignature | null;
    current: BundleSignature | null;
  }) {
    super("The packaged application changed while its static assets were being prepared.");
    this.name = "BundleChangedDuringStartupError";
    this.bundlePath = input.bundlePath;
    this.baseline = input.baseline;
    this.current = input.current;
  }
}

export function normalizeCommitHash(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!COMMIT_HASH_PATTERN.test(trimmed)) {
    return null;
  }
  return trimmed.slice(0, COMMIT_HASH_DISPLAY_LENGTH).toLowerCase();
}

function readBundleSignature(bundlePath: string): BundleSignature | null {
  try {
    return bundleSignatureFromStats(OriginalFS.statSync(bundlePath));
  } catch {
    return null;
  }
}

async function readBundleSignatureAsync(bundlePath: string): Promise<BundleSignature | null> {
  try {
    return bundleSignatureFromStats(await OriginalFS.promises.stat(bundlePath));
  } catch {
    return null;
  }
}

export function captureStartupBundleIdentity(): BundleIdentity | null {
  if (!app.isPackaged) {
    return null;
  }
  const bundlePath = app.getAppPath();
  if (!isWatchableBundlePath(bundlePath)) {
    return null;
  }
  return { path: bundlePath, signature: readBundleSignature(bundlePath) };
}

export function resolveUserDataPath(input: {
  readonly packagedDesktopFlavor: unknown;
  readonly requestedSourceBuildMarker: string | undefined;
  readonly userDataDirectoryName: string;
}): string {
  const appDataBase = resolveDesktopAppDataBase();
  return resolveDesktopUserDataPath({
    appDataBase,
    userDataDirectoryName: input.userDataDirectoryName,
    testOverridePath: canOverrideDesktopSmokeUserData({
      packagedFlavor: input.packagedDesktopFlavor,
      sourceBuildMarker: input.requestedSourceBuildMarker,
    })
      ? process.env[QOOQI_DESKTOP_SMOKE_USER_DATA_ENV]
      : undefined,
  });
}

export function repairBrowserProfileBeforeElectronReady(userDataPath: string): void {
  const browserProfileRepair = repairBrowserProfileFromBridgeManifest(userDataPath);
  if (browserProfileRepair.status === "repaired") {
    console.info("[desktop] Completed Qooqi browser profile bridge repair", {
      sourcePath: browserProfileRepair.sourcePath,
      targetPath: browserProfileRepair.targetPath,
      copiedEntries: browserProfileRepair.copiedEntries,
    });
  } else if (browserProfileRepair.status === "repair-failed") {
    console.warn("[desktop] Failed to complete Qooqi browser profile bridge repair", {
      sourcePath: browserProfileRepair.sourcePath,
      targetPath: browserProfileRepair.targetPath,
      error: browserProfileRepair.error,
    });
  }
}

export function registerPrivilegedDesktopSchemes(desktopScheme: string): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: REMOTE_RESOURCE_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
    {
      scheme: desktopScheme,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        // Chromium only code-caches http(s) by default; this lets V8 persist bytecode for the scheme so cold launches skip recompiling.
        codeCache: true,
      },
    },
    {
      scheme: LOCAL_HTML_PREVIEW_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
      },
    },
  ]);
}

export interface ProtocolAndBundleDeps {
  readonly writeDesktopLogHeader: (message: string) => void;
  readonly isUpdaterInstallPreparing: () => boolean;
  readonly requestGracefulAppQuit: (reason: string) => void;
}

export function createProtocolAndBundle(runtime: DesktopRuntimeState, deps: ProtocolAndBundleDeps) {
  const { config } = runtime;
  let desktopProtocolRegistered = false;
  let appUpdateYmlCache: Record<string, string> | null | undefined;
  let servedStaticRootCache: ServedStaticRoot | null | undefined;
  let bundleSwapPollTimer: NodeJS.Timeout | null = null;
  let bundleSwapPromptOpen = false;

  function parseAppUpdateYml(): Record<string, string> | null {
    try {
      const ymlPath = app.isPackaged
        ? Path.join(process.resourcesPath, "app-update.yml")
        : Path.join(app.getAppPath(), "dev-app-update.yml");
      const raw = FS.readFileSync(ymlPath, "utf-8");
      const entries: Record<string, string> = {};
      for (const line of raw.split("\n")) {
        const match = line.match(/^(\w+):\s*(.+)$/);
        if (match?.[1] && match[2]) entries[match[1]] = match[2].trim();
      }
      return entries.provider ? entries : null;
    } catch {
      return null;
    }
  }

  function readAppUpdateYml(): Record<string, string> | null {
    if (appUpdateYmlCache !== undefined) {
      return appUpdateYmlCache;
    }
    appUpdateYmlCache = parseAppUpdateYml();
    return appUpdateYmlCache;
  }

  function resolveDesktopStaticDir(): string | null {
    const appRoot = resolveAppRoot(config.rootDir);
    const candidates = [
      Path.join(appRoot, "apps/server/dist/client"),
      Path.join(appRoot, "apps/web/dist"),
    ];

    for (const candidate of candidates) {
      if (FS.existsSync(Path.join(candidate, "index.html"))) {
        return candidate;
      }
    }

    return null;
  }

  function computeServedStaticRoot(): ServedStaticRoot | null {
    const sourceDir = resolveDesktopStaticDir();
    if (!sourceDir) {
      return null;
    }
    const archivePath = findAsarArchivePath(sourceDir);
    if (!archivePath) {
      return { dir: sourceDir, snapshotted: false };
    }
    const startupArchiveSignature =
      config.startupBundleIdentity &&
      Path.resolve(config.startupBundleIdentity.path) === Path.resolve(archivePath)
        ? config.startupBundleIdentity.signature
        : undefined;
    if (startupArchiveSignature === null) {
      throw new BundleChangedDuringStartupError({
        bundlePath: archivePath,
        baseline: null,
        current: readBundleSignature(archivePath),
      });
    }
    const archiveSignature = startupArchiveSignature ?? readBundleSignature(archivePath);
    if (!archiveSignature) {
      return { dir: sourceDir, snapshotted: false };
    }
    const startedAtMs = Date.now();
    let snapshot: ReturnType<typeof ensureStaticSnapshot>;
    try {
      snapshot = ensureStaticSnapshot({
        sourceDir,
        cacheRoot: Path.join(app.getPath("userData"), "static-snapshots"),
        signature: `${archiveSignature.size}-${archiveSignature.mtimeMs}-${archiveSignature.inode}`,
      });
    } catch (error) {
      const currentArchiveSignature = readBundleSignature(archivePath);
      if (!isBundleStable(archiveSignature, currentArchiveSignature)) {
        throw new BundleChangedDuringStartupError({
          bundlePath: archivePath,
          baseline: archiveSignature,
          current: currentArchiveSignature,
        });
      }
      console.warn(
        "[desktop] Failed to snapshot static assets; serving from the archive",
        formatErrorMessage(error),
      );
      return { dir: sourceDir, snapshotted: false };
    }

    const currentArchiveSignature = readBundleSignature(archivePath);
    if (!isBundleStable(archiveSignature, currentArchiveSignature)) {
      // A new snapshot may contain reads from both archive generations; never leave it behind for a future launch to reuse.
      if (!snapshot.reused) {
        try {
          FS.rmSync(snapshot.dir, { recursive: true, force: true });
        } catch {}
      }
      throw new BundleChangedDuringStartupError({
        bundlePath: archivePath,
        baseline: archiveSignature,
        current: currentArchiveSignature,
      });
    }

    deps.writeDesktopLogHeader(
      `static snapshot ${snapshot.reused ? "reused" : "created"} dir=${snapshot.dir} in ${Date.now() - startedAtMs}ms`,
    );
    return { dir: snapshot.dir, snapshotted: true };
  }

  // Reading app.asar breaks when it is replaced (Electron caches the header per process); serve a per-archive disk snapshot instead.
  function resolveServedStaticRoot(): ServedStaticRoot | null {
    if (servedStaticRootCache === undefined) {
      servedStaticRootCache = computeServedStaticRoot();
    }
    return servedStaticRootCache;
  }

  function registerDesktopProtocol(): void {
    if (config.isDevelopment || desktopProtocolRegistered) return;

    // An unreadable first observation cannot be replaced by a later baseline: Electron may hold the vanished generation's header.
    if (config.startupBundleIdentity && !config.startupBundleIdentity.signature) {
      throw new BundleChangedDuringStartupError({
        bundlePath: config.startupBundleIdentity.path,
        baseline: null,
        current: readBundleSignature(config.startupBundleIdentity.path),
      });
    }

    const staticRoot = resolveServedStaticRoot()?.dir ?? null;
    if (!staticRoot) {
      throw new Error(
        "Desktop static bundle missing. Build apps/server (with bundled client) first.",
      );
    }

    const resolveStaticRequest = createDesktopStaticProtocolResolver(staticRoot);

    protocol.registerFileProtocol(config.desktopScheme, (request, callback) => {
      callback(resolveStaticRequest(request.url, request.method));
    });

    desktopProtocolRegistered = true;
  }

  function restartAfterStartupBundleSwap(error: BundleChangedDuringStartupError): void {
    const baselineSize = error.baseline?.size ?? "unreadable";
    const currentSize = error.current?.size ?? "unreadable";
    deps.writeDesktopLogHeader(
      `bundle changed during startup path=${error.bundlePath} size=${baselineSize}->${currentSize}`,
    );
    console.warn("[desktop] Packaged application changed during startup; restarting", error);

    void dialog
      .showMessageBox({
        type: "warning",
        title: t("desktop:qooqiNeedsToRestart"),
        message: t("desktop:qooqiChangedWhileItWasOpening"),
        detail: t("desktop:theCurrentProcessCannotSafelyReadTheReplacedApplication"),
        buttons: [t("desktop:restartQooqi")],
        defaultId: 0,
      })
      .catch(() => undefined)
      .then(() => {
        app.relaunch();
        deps.requestGracefulAppQuit("startup-bundle-swap");
      });
  }

  // Electron caches the asar header per process, so once app.asar changes every read returns wrong bytes; detect the swap and offer a restart.
  function startBundleSwapWatcher(): void {
    if (!app.isPackaged || bundleSwapPollTimer) {
      return;
    }
    const bundlePath = app.getAppPath();
    if (!isWatchableBundlePath(bundlePath)) {
      return;
    }
    let baseline =
      config.startupBundleIdentity &&
      Path.resolve(config.startupBundleIdentity.path) === Path.resolve(bundlePath)
        ? (config.startupBundleIdentity.signature ?? readBundleSignature(bundlePath))
        : readBundleSignature(bundlePath);
    if (!baseline) {
      return;
    }

    let bundleSwapCheckInFlight = false;
    const checkBundleSwap = () => {
      if (
        runtime.isQuitting ||
        deps.isUpdaterInstallPreparing() ||
        bundleSwapPromptOpen ||
        bundleSwapCheckInFlight
      ) {
        return;
      }
      bundleSwapCheckInFlight = true;
      void readBundleSignatureAsync(bundlePath)
        .then((current) => {
          if (runtime.isQuitting || deps.isUpdaterInstallPreparing() || bundleSwapPromptOpen) {
            return;
          }
          if (!baseline || !isBundleSwapped(baseline, current)) {
            return;
          }
          deps.writeDesktopLogHeader(
            `bundle swap detected path=${bundlePath} size=${baseline.size}->${current?.size ?? "unknown"}`,
          );
          baseline = current;
          bundleSwapPromptOpen = true;
          void dialog
            .showMessageBox({
              type: "warning",
              title: t("desktop:qooqiWasReplacedOnDisk"),
              message: t("desktop:theInstalledQooqiAppChangedWhileItWasRunning"),
              detail: t("desktop:theInterfaceKeepsRunningFromASafeguardedCopyBut"),
              buttons: [t("desktop:restartNow"), t("desktop:later")],
              defaultId: 0,
              cancelId: 1,
            })
            .then(({ response }) => {
              bundleSwapPromptOpen = false;
              if (response === 0) {
                app.relaunch();
                deps.requestGracefulAppQuit("bundle-swap-restart");
              }
            })
            .catch(() => {
              bundleSwapPromptOpen = false;
            });
        })
        .finally(() => {
          bundleSwapCheckInFlight = false;
        });
    };

    // Slow the stat only while unfocused: a focused window never gets another focus event to catch a replacement.
    const scheduleBundleSwapCheck = (focused = BrowserWindow.getFocusedWindow() !== null) => {
      if (bundleSwapPollTimer) clearTimeout(bundleSwapPollTimer);
      bundleSwapPollTimer = setTimeout(
        () => {
          try {
            checkBundleSwap();
          } finally {
            scheduleBundleSwapCheck();
          }
        },
        focused ? FOCUSED_BUNDLE_SWAP_POLL_INTERVAL_MS : BACKGROUND_BUNDLE_SWAP_POLL_INTERVAL_MS,
      );
      bundleSwapPollTimer.unref();
    };
    scheduleBundleSwapCheck();
    app.on("browser-window-focus", () => {
      checkBundleSwap();
      scheduleBundleSwapCheck(true);
    });
  }

  return {
    readAppUpdateYml,
    resolveServedStaticRoot,
    registerDesktopProtocol,
    restartAfterStartupBundleSwap,
    startBundleSwapWatcher,
  };
}
