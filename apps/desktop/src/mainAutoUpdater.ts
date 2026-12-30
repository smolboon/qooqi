import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";

import type { DesktopUpdateState } from "@qooqi/contracts";
import { desktopUpdateChannel } from "@qooqi/shared/desktopIdentity";
import { app, autoUpdater as nativeAutoUpdater, BrowserWindow, dialog } from "electron";
import type { CancellationToken, UpdateDownloadedEvent, UpdateInfo } from "electron-updater";

import { makeDesktopUpdateChecks } from "./desktopUpdateChecks";
import {
  makeDeferredDesktopQuitIntentCoordinator,
  settleDeferredDesktopQuitAfterUpdaterFailure,
} from "./desktopQuitIntent";
import { importElectronUpdater } from "./electronUpdaterModule";
import { hardenElectronUpdater } from "./electronUpdaterSecurity";
import { buildGitHubReleasesPageUrl, resolveGitHubUpdateSource } from "./githubUpdateFeed";
import { t } from "./i18n";
import { MacUpdateInstallHandoff } from "./macUpdateInstallHandoff";
import { collectMacUpdateDiagnostics } from "./macUpdateDiagnostics";
import { type DesktopRuntimeState, formatErrorMessage, IPC } from "./mainRuntimeState";
import {
  installResumableUpdateDownloader,
  type ResumableDownloaderTarget,
} from "./resumableUpdateDownload";
import { isArm64HostRunningIntelBuild } from "./runtimeArch";
import {
  fingerprintUpdateArtifact,
  type UpdateArtifactIdentity,
  verifyUpdateArtifactIdentity,
} from "./updateArtifactIdentity";
import {
  clearInstallMarker,
  createUpdateInstallMarker,
  markInstallHandoffSync,
  readInstallMarker,
  recordInstallMarkerFailureSync,
  resolveInstallMarkerOutcome,
  type UpdateInstallHandoffExpectation,
  type UpdateInstallMarker,
  writeInstallMarker,
} from "./updateInstallMarker";
import {
  makeUpdateInstallPreparationCoordinator,
  type UpdateInstallPreparationAttempt,
} from "./updateInstallPreparation";
import {
  createInitialDesktopUpdateState,
  reduceDesktopUpdateStateOnCheckFailure,
  reduceDesktopUpdateStateOnCheckStart,
  reduceDesktopUpdateStateOnDownloadComplete,
  reduceDesktopUpdateStateOnDownloadFailure,
  reduceDesktopUpdateStateOnDownloadProgress,
  reduceDesktopUpdateStateOnDownloadStart,
  reduceDesktopUpdateStateOnInstallFailure,
  reduceDesktopUpdateStateOnInstallRestartFailure,
  reduceDesktopUpdateStateOnInstallStart,
  reduceDesktopUpdateStateOnNoUpdate,
  reduceDesktopUpdateStateOnUpdateAvailable,
} from "./updateMachine";
import {
  PendingUpdateCacheClearQueue,
  resolveElectronUpdaterCacheDirName,
  resolveElectronUpdaterLegacyZipPath,
  resolveElectronUpdaterPendingCacheDir,
} from "./updatePendingCache";
import {
  canCheckForDesktopUpdates,
  type DownloadProgressSample,
  getAutoUpdateDisabledReason,
  getDownloadStallTimeoutMessage,
  hasDownloadProgressAdvanced,
  isExpectedStalledDownloadCancellationError,
  isUpdateVersionAllowedForFlavor,
  isUpdateVersionNewer,
  shouldAcceptAvailableUpdate,
  shouldBroadcastDownloadProgress,
  shouldCheckForUpdatesOnForeground,
} from "./updateState";

const AUTO_UPDATE_STARTUP_DELAY_MS = 15_000;
const AUTO_UPDATE_POLL_INTERVAL_MS = 4 * 60 * 60 * 1000;
const AUTO_UPDATE_FOREGROUND_RECHECK_MIN_INTERVAL_MS = 5 * 60 * 1000;
const AUTO_UPDATE_FOREGROUND_RECHECK_MIN_BACKGROUND_MS = 30 * 1000;
const AUTO_UPDATE_CHECK_TIMEOUT_MS = 45 * 1000;
const AUTO_UPDATE_DOWNLOAD_STALL_TIMEOUT_MS = 60 * 1000;
const AUTO_UPDATE_DOWNLOAD_SETTLE_TIMEOUT_MS = 20 * 1000;
const AUTO_UPDATE_STALLED_DOWNLOAD_CANCELLATION_SUPPRESSION_MS = 2 * 60 * 1000;
const AUTO_UPDATE_INSTALL_WATCHDOG_MS = 15 * 1000;
const AUTO_UPDATE_DIAGNOSTICS_TIMEOUT_MS = 2_800;
const UPDATE_CHECK_REASON_MIGRATION_RECOVERY = "migration recovery";
const UPDATE_INSTALL_MARKER_FILE_NAME = "pending-update-install.json";

type DesktopUpdateErrorContext = DesktopUpdateState["errorContext"];
type ElectronUpdaterModule = typeof import("electron-updater");
export type UpdateInstallSource = "desktop" | "backend";

function translateAutoUpdateDisabledReason(reason: string): string {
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

export interface AutoUpdaterDeps {
  readonly readAppUpdateYml: () => Record<string, string> | null;
  readonly writeDesktopLogHeader: (message: string) => void;
  readonly requestGracefulAppQuit: (reason: string) => void;
  readonly startBackend: () => void;
  readonly stopBackendAndWaitForExit: () => Promise<void>;
  readonly suspendCuaHost: () => Promise<void> | undefined;
  readonly ensureInitialBackendWindowOpen: (baseUrl: string) => void;
  readonly hideDesktopWindowForImmediateQuit: () => void;
  readonly clearUnreadNotificationBadge: () => void;
  readonly getAppWindows: () => BrowserWindow[];
  readonly createWindow: () => BrowserWindow;
}

export function createAutoUpdater(runtime: DesktopRuntimeState, deps: AutoUpdaterDeps) {
  const { config } = runtime;
  const allowPrerelease = config.desktopFlavor === "remote";
  const initialUpdateState = (): DesktopUpdateState =>
    createInitialDesktopUpdateState(
      app.getVersion(),
      config.desktopRuntimeInfo,
      config.desktopFlavor === "development" ? "production" : config.desktopFlavor,
    );

  let configuredUpdaterCacheDirName: string | null = null;
  let loadedElectronUpdater: ElectronUpdaterModule | null = null;
  let electronUpdaterModulePromise: Promise<ElectronUpdaterModule> | null = null;
  let autoUpdaterConfigurationPromise: Promise<void> | null = null;

  let isUpdaterInstallPreparing = false;
  let isUpdaterQuitAndInstallInFlight = false;
  let updaterWindowToRestore: BrowserWindow | null = null;
  const updateInstallPreparation = makeUpdateInstallPreparationCoordinator();
  const deferredDesktopQuitIntent = makeDeferredDesktopQuitIntentCoordinator();

  let updatePollTimer: ReturnType<typeof setInterval> | null = null;
  let updateStartupTimer: ReturnType<typeof setTimeout> | null = null;
  let updateChecks: ReturnType<typeof makeDesktopUpdateChecks> | null = null;
  let updateDownloadInFlight = false;
  let activeUpdatePreparation: Promise<void> | null = null;
  let updaterConfigured = false;
  let updateState: DesktopUpdateState = initialUpdateState();
  let updateBackgroundedAtMs: number | null = null;
  let updateBackgroundBlurTimer: ReturnType<typeof setTimeout> | null = null;
  let updateDownloadStallTimer: ReturnType<typeof setTimeout> | null = null;
  let updateInstallWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let automaticUpdateActivitySuppressed = false;
  let updateDownloadCancellationToken: CancellationToken | null = null;
  let rejectUpdateDownloadStall: ((error: Error) => void) | null = null;
  let lastUpdateDownloadProgressSample: DownloadProgressSample | null = null;
  let stalledDownloadCancellationSuppressionsRemaining = 0;
  let stalledDownloadCancellationSuppressionExpiresAtMs = 0;
  let downloadedUpdateArtifact: {
    readonly version: string;
    readonly identity: UpdateArtifactIdentity;
  } | null = null;
  let downloadedUpdateIdentityTask: Promise<void> | null = null;
  let activeUpdateInstallHandoff: UpdateInstallHandoffExpectation | null = null;
  const pendingUpdateCacheClearQueue = new PendingUpdateCacheClearQueue();
  const macUpdateInstallHandoff =
    process.platform === "darwin" ? new MacUpdateInstallHandoff(nativeAutoUpdater) : null;

  function loadElectronUpdater(): Promise<ElectronUpdaterModule> {
    if (loadedElectronUpdater) {
      return Promise.resolve(loadedElectronUpdater);
    }
    electronUpdaterModulePromise ??= importElectronUpdater().then((module) => {
      loadedElectronUpdater = module;
      return module;
    });
    return electronUpdaterModulePromise;
  }

  function resolveEmbeddedWindowsPublisherSubjects(): string[] {
    if (!app.isPackaged || process.platform !== "win32") {
      return [];
    }

    const subject = config.embeddedWindowsUpdaterPublisher.trim();
    return subject ? [subject] : [];
  }

  function isMacUpdateShuttingDown(): boolean {
    return macUpdateInstallHandoff !== null && runtime.isQuitting && isUpdaterInstallPreparing;
  }

  function getUpdaterInstallBlockedReason(): string | null {
    return macUpdateInstallHandoff?.blockedReason ?? null;
  }

  function resolveUpdaterErrorContext(): DesktopUpdateErrorContext {
    if (isUpdaterInstallPreparing || isUpdaterQuitAndInstallInFlight) return "install";
    if (updateDownloadInFlight) return "download";
    if (updateChecks?.active) return "check";
    return updateState.errorContext;
  }

  function clearUpdaterInstallInFlightAfterError(input?: {
    readonly preservePendingPreparation?: boolean;
    readonly error?: Error;
  }): boolean {
    macUpdateInstallHandoff?.cancel(input?.error);
    const preparationCancelled = updateInstallPreparation.cancel();
    if (preparationCancelled && input?.preservePendingPreparation) {
      return true;
    }
    if (!isUpdaterInstallPreparing && !isUpdaterQuitAndInstallInFlight) {
      return preparationCancelled;
    }
    isUpdaterInstallPreparing = false;
    isUpdaterQuitAndInstallInFlight = false;
    activeUpdateInstallHandoff = null;
    runtime.isQuitting = false;
    return preparationCancelled;
  }

  function deferDesktopQuitUntilUpdaterSettles(reason: string): void {
    const deferred = deferredDesktopQuitIntent.defer(reason);
    deps.writeDesktopLogHeader(
      deferred
        ? `${reason} deferred until updater install preparation settles`
        : `${reason} waiting for previously deferred quit after updater install preparation`,
    );
  }

  function replayDeferredDesktopQuitAfterUpdaterSettles(): boolean {
    const outcome = settleDeferredDesktopQuitAfterUpdaterFailure(deferredDesktopQuitIntent, {
      replayQuit: (intent) => {
        deps.writeDesktopLogHeader(
          `${intent.reason} replaying deferred quit after updater settled`,
        );
        deps.requestGracefulAppQuit(intent.reason);
      },
      resumeApp: () => undefined,
    });
    return outcome !== "resumed-app";
  }

  function recoverDesktopAfterUpdaterInstallFailure(): void {
    const windowToRestore = updaterWindowToRestore;
    updaterWindowToRestore = null;
    if (replayDeferredDesktopQuitAfterUpdaterSettles()) return;

    if (runtime.desktopShutdownPromise !== null || runtime.isQuitting) {
      return;
    }

    deps.startBackend();
    if (windowToRestore?.isDestroyed()) {
      deps.ensureInitialBackendWindowOpen(runtime.backendHttpUrl);
    } else {
      if (windowToRestore === runtime.mainWindow) {
        runtime.cancelPendingMainWindowHide?.();
      }
      windowToRestore?.showInactive();
    }
    scheduleUpdatePoll();
  }

  function clearUpdateInstallWatchdogTimer(): void {
    if (updateInstallWatchdogTimer) {
      clearTimeout(updateInstallWatchdogTimer);
      updateInstallWatchdogTimer = null;
    }
  }

  function getUpdateInstallMarkerPath(): string {
    return Path.join(app.getPath("userData"), UPDATE_INSTALL_MARKER_FILE_NAME);
  }

  function recordInstallMarkerFailure(
    nowIso: string,
    expected: UpdateInstallHandoffExpectation | null,
  ): number {
    if (!expected) {
      console.error(
        "[desktop-updater] Could not record durable install failure without an exact active attempt.",
      );
      return Math.max(1, updateState.installFailureCount + 1);
    }
    const result = recordInstallMarkerFailureSync(getUpdateInstallMarkerPath(), expected, nowIso);
    if (result.status === "missing" || result.status === "invalid") {
      console.error(
        `[desktop-updater] Could not record durable install failure: marker is ${result.status}${result.status === "invalid" ? ` (${result.error})` : ""}.`,
      );
      return Math.max(1, updateState.installFailureCount + 1);
    }
    if (result.status === "mismatch") {
      console.error(
        "[desktop-updater] Refusing to record install failure against a different durable attempt.",
      );
      return Math.max(1, updateState.installFailureCount + 1);
    }
    if (result.status === "write-failed") {
      console.error(
        `[desktop-updater] Failed to persist install failure marker: ${formatErrorMessage(result.error)}`,
      );
    }
    return result.marker.consecutiveFailures;
  }

  async function logMacUpdateDiagnostics(context: string): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | null = null;
    try {
      const diagnostics = await Promise.race([
        collectMacUpdateDiagnostics(config.appUserModelId),
        new Promise<string>((resolve) => {
          timeout = setTimeout(
            () => resolve("Diagnostic collection timed out."),
            AUTO_UPDATE_DIAGNOSTICS_TIMEOUT_MS,
          );
        }),
      ]);
      if (diagnostics) {
        console.info(`[desktop-updater] diagnostics (${context})\n${diagnostics}`);
      }
    } catch (error) {
      console.info(
        `[desktop-updater] diagnostics (${context}) unavailable: ${formatErrorMessage(error)}`,
      );
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
    }
  }

  // quitAndInstall gives no success signal; if the app is still alive after the watchdog, offer the manual-download fallback.
  function armInstallWatchdog(): void {
    clearUpdateInstallWatchdogTimer();
    updateInstallWatchdogTimer = setTimeout(() => {
      updateInstallWatchdogTimer = null;
      if (!isUpdaterQuitAndInstallInFlight) {
        return;
      }
      const failedHandoff = activeUpdateInstallHandoff;
      clearUpdaterInstallInFlightAfterError();
      const consecutiveFailures = recordInstallMarkerFailure(
        new Date().toISOString(),
        failedHandoff,
      );
      setUpdateState({
        ...reduceDesktopUpdateStateOnInstallFailure(
          updateState,
          "The update couldn’t be installed automatically.",
        ),
        installFailureCount: consecutiveFailures,
      });
      console.error(
        "[desktop-updater] quitAndInstall did not exit the app within the watchdog window; surfacing manual-download fallback.",
      );
      recoverDesktopAfterUpdaterInstallFailure();
    }, AUTO_UPDATE_INSTALL_WATCHDOG_MS);
  }

  function clearUpdatePollTimer(): void {
    if (updateStartupTimer) {
      clearTimeout(updateStartupTimer);
      updateStartupTimer = null;
    }
    if (updatePollTimer) {
      clearInterval(updatePollTimer);
      updatePollTimer = null;
    }
  }

  function scheduleUpdatePoll(): void {
    if (updatePollTimer || automaticUpdateActivitySuppressed) {
      return;
    }
    updatePollTimer = setInterval(() => {
      void checkForUpdates("poll");
    }, AUTO_UPDATE_POLL_INTERVAL_MS);
    updatePollTimer.unref();
  }

  function isExplicitUpdateCheckReason(reason: string): boolean {
    return (
      reason === "menu" ||
      reason === "renderer" ||
      reason === "remote" ||
      reason === UPDATE_CHECK_REASON_MIGRATION_RECOVERY
    );
  }

  function emitUpdateState(): void {
    for (const window of BrowserWindow.getAllWindows()) {
      if (window.isDestroyed()) continue;
      window.webContents.send(IPC.updateState, updateState);
    }
  }

  function setUpdateState(patch: Partial<DesktopUpdateState>): void {
    const previous = updateState;
    updateState = { ...updateState, ...patch };
    const blockedReason = getUpdaterInstallBlockedReason();
    if (
      blockedReason !== null &&
      (updateState.status === "downloaded" || updateState.status === "error")
    ) {
      updateState = {
        ...updateState,
        message: blockedReason,
        errorContext: "install",
        canRetry: false,
      };
    }
    emitUpdateState();
    config.betaDiagnostics?.trackUpdateStateChange(previous, updateState);
  }

  function hasConfiguredUpdateFeed(): boolean {
    return deps.readAppUpdateYml() !== null || Boolean(process.env.QOOQI_DESKTOP_MOCK_UPDATES);
  }

  function resolveAutoUpdateDisabledReason(): string | null {
    return getAutoUpdateDisabledReason({
      isDevelopment: config.isDevelopment,
      isPackaged: app.isPackaged,
      platform: process.platform,
      appImage: process.env.APPIMAGE,
      disabledByEnv:
        config.desktopIdentity.usesScriptedUpdates || process.env.QOOQI_DISABLE_AUTO_UPDATE === "1",
      hasUpdateFeedConfig: hasConfiguredUpdateFeed(),
    });
  }

  function shouldEnableAutoUpdates(): boolean {
    return resolveAutoUpdateDisabledReason() === null;
  }

  function isAcceptableUpdateVersion(version: string | null | undefined): boolean {
    return (
      typeof version === "string" &&
      isUpdateVersionAllowedForFlavor(version, config.desktopFlavor) &&
      isUpdateVersionNewer(app.getVersion(), version)
    );
  }

  function describeRejectedUpdateVersion(version: string): string {
    if (!isUpdateVersionAllowedForFlavor(version, config.desktopFlavor)) {
      return `version ${version} is not on the "${config.desktopFlavor}" flavor's update lane`;
    }
    return `version ${version} is not newer than current ${app.getVersion()}`;
  }

  function getUpdaterCachePathArgs(): {
    cacheDirName: string | null;
    platform: NodeJS.Platform;
    homeDir: string;
    localAppData: string | null;
    xdgCacheHome: string | null;
  } {
    return {
      cacheDirName: configuredUpdaterCacheDirName,
      platform: process.platform,
      homeDir: OS.homedir(),
      localAppData: process.env.LOCALAPPDATA ?? null,
      xdgCacheHome: process.env.XDG_CACHE_HOME ?? null,
    };
  }

  function getPendingUpdateCacheDir(): string | null {
    return resolveElectronUpdaterPendingCacheDir(getUpdaterCachePathArgs());
  }

  function clearLegacyUpdaterZipAfterVerifiedInstall(): void {
    const legacyZipPath = resolveElectronUpdaterLegacyZipPath(getUpdaterCachePathArgs());
    if (!legacyZipPath) {
      return;
    }
    try {
      FS.rmSync(legacyZipPath, { force: true });
      console.info("[desktop-updater] Cleared legacy top-level update.zip after verified install.");
    } catch (error) {
      console.warn(
        `[desktop-updater] Failed to clear legacy top-level update.zip: ${formatErrorMessage(error)}`,
      );
    }
  }

  function quarantineInstallMarker(reason: string): void {
    console.warn(`[desktop-updater] Discarding update install marker (${reason}).`);
    try {
      clearInstallMarker(getUpdateInstallMarkerPath());
    } catch (error) {
      console.warn(
        `[desktop-updater] Failed to delete quarantined update install marker: ${formatErrorMessage(error)}`,
      );
    }
  }

  function processInstallMarkerOnStartup(): void {
    const filePath = getUpdateInstallMarkerPath();
    const readResult = readInstallMarker(filePath);
    if (readResult.status === "missing") {
      return;
    }
    if (readResult.status === "invalid") {
      quarantineInstallMarker(`invalid or unreadable: ${readResult.error}`);
      return;
    }

    const marker = readResult.marker;
    const nowIso = new Date().toISOString();
    const outcome = resolveInstallMarkerOutcome(marker, app.getVersion(), nowIso);
    if (outcome === "success") {
      console.info(
        `[desktop-updater] Update to ${marker.toVersion} installed successfully (from ${marker.fromVersion})`,
      );
      try {
        clearInstallMarker(filePath);
      } catch (error) {
        console.warn(
          `[desktop-updater] Failed to clear successful update install marker: ${formatErrorMessage(error)}`,
        );
      }
      clearLegacyUpdaterZipAfterVerifiedInstall();
      return;
    }
    if (outcome === "stale" || outcome === "invalid") {
      quarantineInstallMarker(outcome);
      return;
    }

    let consecutiveFailures = marker.consecutiveFailures;
    if (outcome === "failure") {
      consecutiveFailures += 1;
      const failedMarker: UpdateInstallMarker = {
        ...marker,
        phase: "failed",
        consecutiveFailures,
        lastFailureAt: nowIso,
      };
      try {
        writeInstallMarker(filePath, failedMarker);
      } catch (error) {
        console.error(
          `[desktop-updater] Failed to persist restart install failure: ${formatErrorMessage(error)}`,
        );
      }
    }

    automaticUpdateActivitySuppressed = true;
    const message = t("desktop:qooqiRestartedButUpdateWasNotInstalledTryAgain", {
      value0: marker.toVersion,
    });
    setUpdateState(
      reduceDesktopUpdateStateOnInstallRestartFailure(
        updateState,
        marker.toVersion,
        consecutiveFailures,
        message,
      ),
    );
    console.error(
      `[desktop-updater] UPDATE INSTALL FAILED: still running ${app.getVersion()} after attempting ${marker.toVersion}; consecutive failures=${consecutiveFailures}. Automatic update checks are suppressed until the user retries.`,
    );
    void logMacUpdateDiagnostics("startup install verification failure");
  }

  async function clearPendingUpdateCache(reason: string): Promise<void> {
    const pendingDir = getPendingUpdateCacheDir();
    if (!pendingDir || updateDownloadInFlight) {
      return;
    }
    try {
      await FS.promises.rm(pendingDir, { recursive: true, force: true });
      console.info(`[desktop-updater] Cleared pending update cache (${reason}).`);
    } catch (error) {
      console.warn(
        `[desktop-updater] Failed to clear pending update cache (${reason}): ${formatErrorMessage(error)}`,
      );
    }
  }

  function clearPendingUpdateCacheWhenSafe(reason: string): void {
    pendingUpdateCacheClearQueue.request(reason, updateDownloadInFlight, (safeReason) => {
      void clearPendingUpdateCache(safeReason);
    });
  }

  function clearUpdateBackgroundBlurTimer(): void {
    if (updateBackgroundBlurTimer) {
      clearTimeout(updateBackgroundBlurTimer);
      updateBackgroundBlurTimer = null;
    }
  }

  function clearUpdateDownloadStallTimer(): void {
    if (updateDownloadStallTimer) {
      clearTimeout(updateDownloadStallTimer);
      updateDownloadStallTimer = null;
    }
  }

  function clearStalledDownloadCancellationSuppression(): void {
    stalledDownloadCancellationSuppressionsRemaining = 0;
    stalledDownloadCancellationSuppressionExpiresAtMs = 0;
  }

  function armStalledDownloadCancellationSuppression(): void {
    stalledDownloadCancellationSuppressionsRemaining += 1;
    stalledDownloadCancellationSuppressionExpiresAtMs =
      Date.now() + AUTO_UPDATE_STALLED_DOWNLOAD_CANCELLATION_SUPPRESSION_MS;
  }

  function isStalledDownloadCancellationSuppressionArmed(): boolean {
    if (stalledDownloadCancellationSuppressionsRemaining <= 0) {
      return false;
    }
    if (Date.now() <= stalledDownloadCancellationSuppressionExpiresAtMs) {
      return true;
    }
    clearStalledDownloadCancellationSuppression();
    return false;
  }

  function consumeStalledDownloadCancellationSuppression(): void {
    stalledDownloadCancellationSuppressionsRemaining = Math.max(
      0,
      stalledDownloadCancellationSuppressionsRemaining - 1,
    );
    if (stalledDownloadCancellationSuppressionsRemaining === 0) {
      stalledDownloadCancellationSuppressionExpiresAtMs = 0;
    }
  }

  function armUpdateDownloadStallTimer(reason: string): void {
    clearUpdateDownloadStallTimer();
    updateDownloadStallTimer = setTimeout(() => {
      updateDownloadStallTimer = null;
      if (!updateDownloadInFlight || updateState.status !== "downloading") {
        return;
      }

      const error = new Error(
        getDownloadStallTimeoutMessage(AUTO_UPDATE_DOWNLOAD_STALL_TIMEOUT_MS),
      );
      console.error(`[desktop-updater] ${error.message} (${reason}).`);
      armStalledDownloadCancellationSuppression();
      rejectUpdateDownloadStall?.(error);
      updateDownloadCancellationToken?.cancel();
    }, AUTO_UPDATE_DOWNLOAD_STALL_TIMEOUT_MS);
    updateDownloadStallTimer.unref();
  }

  function updateDownloadStallTimerOnProgress(progress: DownloadProgressSample): void {
    if (!updateDownloadInFlight) {
      return;
    }
    if (!hasDownloadProgressAdvanced(lastUpdateDownloadProgressSample, progress)) {
      return;
    }
    lastUpdateDownloadProgressSample = {
      percent: progress.percent ?? null,
      transferred: progress.transferred ?? null,
    };
    armUpdateDownloadStallTimer(`download progress ${Math.floor(progress.percent ?? 0)}%`);
  }

  function isDesktopAppForegrounded(): boolean {
    return BrowserWindow.getAllWindows().some(
      (window) => !window.isDestroyed() && window.isFocused(),
    );
  }

  function markDesktopAppBackgrounded(): void {
    clearUpdateBackgroundBlurTimer();
    updateBackgroundBlurTimer = setTimeout(() => {
      updateBackgroundBlurTimer = null;
      if (isDesktopAppForegrounded()) {
        return;
      }
      updateBackgroundedAtMs = Date.now();
    }, 0);
  }

  function handleDesktopAppForegrounded(): void {
    clearUpdateBackgroundBlurTimer();
    deps.clearUnreadNotificationBadge();
    const foregroundedAtMs = Date.now();
    const backgroundedAtMs = updateBackgroundedAtMs;
    updateBackgroundedAtMs = null;
    const shouldCheck = shouldCheckForUpdatesOnForeground({
      checkedAt: updateState.checkedAt,
      backgroundedAtMs,
      foregroundedAtMs,
      minBackgroundDurationMs: AUTO_UPDATE_FOREGROUND_RECHECK_MIN_BACKGROUND_MS,
      minIntervalMs: AUTO_UPDATE_FOREGROUND_RECHECK_MIN_INTERVAL_MS,
    });
    if (!shouldCheck) {
      return;
    }
    void checkForUpdates("foreground");
  }

  async function checkForUpdates(reason: string): Promise<void> {
    await ensureAutoUpdaterConfigured();
    if (
      runtime.isQuitting ||
      isUpdaterInstallPreparing ||
      !updaterConfigured ||
      !updateChecks ||
      updateChecks.active ||
      updateDownloadInFlight
    ) {
      return;
    }
    if (automaticUpdateActivitySuppressed) {
      if (!isExplicitUpdateCheckReason(reason)) {
        console.info(
          `[desktop-updater] Skipping automatic update check (${reason}) after an unverified install failure.`,
        );
        return;
      }
      automaticUpdateActivitySuppressed = false;
      console.info(
        `[desktop-updater] User requested update recovery (${reason}); automatic checks are enabled for this session.`,
      );
      scheduleUpdatePoll();
    }
    if (!canCheckForDesktopUpdates(updateState)) {
      console.info(
        `[desktop-updater] Skipping update check (${reason}) while status=${updateState.status}.`,
      );
      return;
    }
    setUpdateState(reduceDesktopUpdateStateOnCheckStart(updateState, new Date().toISOString()));
    console.info(`[desktop-updater] Checking for updates (${reason})...`);
    await updateChecks.run(AUTO_UPDATE_CHECK_TIMEOUT_MS, (message) => {
      setUpdateState(
        reduceDesktopUpdateStateOnCheckFailure(updateState, message, new Date().toISOString()),
      );
      console.error(`[desktop-updater] Failed to check for updates: ${message}`);
    });
  }

  async function downloadAvailableUpdate(): Promise<{
    accepted: boolean;
    completed: boolean;
  }> {
    await ensureAutoUpdaterConfigured();
    if (
      updaterConfigured &&
      updateState.status === "error" &&
      updateState.errorContext === "install" &&
      updateState.downloadedVersion === null &&
      updateState.availableVersion !== null
    ) {
      await checkForUpdates("renderer");
      return { accepted: true, completed: false };
    }
    if (
      runtime.isQuitting ||
      isUpdaterInstallPreparing ||
      !updaterConfigured ||
      !loadedElectronUpdater ||
      updateDownloadInFlight ||
      updateState.status !== "available"
    ) {
      return { accepted: false, completed: false };
    }
    if (!isAcceptableUpdateVersion(updateState.availableVersion)) {
      const rejected =
        typeof updateState.availableVersion === "string"
          ? describeRejectedUpdateVersion(updateState.availableVersion)
          : "no acceptable update version recorded";
      await clearPendingUpdateCache(`staged update rejected: ${rejected}`);
      setUpdateState(reduceDesktopUpdateStateOnNoUpdate(updateState, new Date().toISOString()));
      console.info(`[desktop-updater] Ignoring stale available update: ${rejected}.`);
      return { accepted: false, completed: false };
    }
    updateDownloadInFlight = true;
    downloadedUpdateArtifact = null;
    downloadedUpdateIdentityTask = null;
    setUpdateState(reduceDesktopUpdateStateOnDownloadStart(updateState));
    // Keep cancellation suppressions across immediate retries; the old updater cancellation can arrive after a new download starts.
    const updaterModule = loadedElectronUpdater;
    lastUpdateDownloadProgressSample = null;
    const cancellationToken = new updaterModule.CancellationToken();
    updateDownloadCancellationToken = cancellationToken;
    const downloadStalled = new Promise<never>((_, reject) => {
      rejectUpdateDownloadStall = reject;
    });
    armUpdateDownloadStallTimer("download start");
    console.info("[desktop-updater] Downloading update...");

    // When the stall timer wins it cancels, but the updater keeps its promise until that unwinds; observe it to avoid unhandled rejection.
    let updaterDownloadSettled = false;
    const updaterDownloadPromise = updaterModule.autoUpdater.downloadUpdate(cancellationToken);
    const updaterDownloadSettledPromise = updaterDownloadPromise.then(
      () => {
        updaterDownloadSettled = true;
      },
      () => {
        updaterDownloadSettled = true;
      },
    );

    try {
      await Promise.race([updaterDownloadPromise, downloadStalled]);
      const identityTask = downloadedUpdateIdentityTask;
      if (identityTask) {
        await identityTask;
      }
      if (downloadedUpdateArtifact === null) {
        throw new Error("The update download did not produce a verified update. Try again.");
      }
      return {
        accepted: true,
        completed: downloadedUpdateArtifact !== null,
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      setUpdateState(reduceDesktopUpdateStateOnDownloadFailure(updateState, message));
      console.error(`[desktop-updater] Failed to download update: ${message}`);
      return { accepted: true, completed: false };
    } finally {
      clearUpdateDownloadStallTimer();
      // Hold the in-flight flag until the updater settles so a retry cannot grab the still-cancelling promise (bounded).
      if (!updaterDownloadSettled) {
        await Promise.race([
          updaterDownloadSettledPromise,
          new Promise<void>((resolve) => {
            setTimeout(resolve, AUTO_UPDATE_DOWNLOAD_SETTLE_TIMEOUT_MS).unref();
          }),
        ]);
      }
      if (updateDownloadCancellationToken === cancellationToken) {
        updateDownloadCancellationToken = null;
      }
      rejectUpdateDownloadStall = null;
      lastUpdateDownloadProgressSample = null;
      updateDownloadInFlight = false;
      const pendingCacheClearReason = pendingUpdateCacheClearQueue.consumeAfterDownload();
      if (pendingCacheClearReason) {
        await clearPendingUpdateCache(pendingCacheClearReason);
      }
    }
  }

  function prepareAvailableUpdateInBackground(reason: string): void {
    if (updateDownloadInFlight || updateState.status !== "available") {
      return;
    }
    const preparation = downloadAvailableUpdate()
      .then((result) => {
        if (result.accepted && result.completed) {
          console.info(`[desktop-updater] Background update download completed (${reason}).`);
        }
      })
      .catch((error) => {
        console.error(
          `[desktop-updater] Background update download crashed (${reason}): ${formatErrorMessage(error)}`,
        );
      })
      .finally(() => {
        if (activeUpdatePreparation === preparation) {
          activeUpdatePreparation = null;
        }
      });
    activeUpdatePreparation = preparation;
  }

  function canInstallUpdateFromRecovery(): boolean {
    return updaterConfigured && updateState.status !== "up-to-date";
  }

  async function waitForMigrationRecoveryInstallHandoff(): Promise<void> {
    if (!isUpdaterQuitAndInstallInFlight) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, AUTO_UPDATE_INSTALL_WATCHDOG_MS + 2_000).unref();
    });
  }

  async function installLatestUpdateForMigrationRecovery(): Promise<string | null> {
    if (!updaterConfigured) {
      return resolveAutoUpdateDisabledReason() ?? "Automatic updates are not available.";
    }

    if (updateState.status !== "downloaded") {
      // Starting a second check while one runs does nothing and leaves status "checking", which reads as a download failure; join the running one.
      const inFlightCheck = updateChecks?.active ?? null;
      if (inFlightCheck === null) {
        await checkForUpdates(UPDATE_CHECK_REASON_MIGRATION_RECOVERY);
      } else {
        await inFlightCheck;
      }
      const preparation = activeUpdatePreparation;
      if (preparation !== null) {
        await preparation;
      } else if (updateState.status === "available") {
        await downloadAvailableUpdate();
      }
    }

    if (updateState.status === "up-to-date") {
      return t("desktop:qooqiIsAlreadyTheNewestReleaseSoUpdatingCannot", {
        version: app.getVersion(),
      });
    }
    if (updateState.status !== "downloaded") {
      return updateState.message ?? "The update could not be downloaded.";
    }

    await installDownloadedUpdate();
    // quitAndInstall never resolves; wait for the install watchdog verdict so a failed handoff does not leave a live app with no window.
    await waitForMigrationRecoveryInstallHandoff();
    if (isUpdaterQuitAndInstallInFlight) {
      return null;
    }
    return updateState.message ?? "The downloaded update could not be installed.";
  }

  async function stopBackendForUpdateInstall(
    attempt: UpdateInstallPreparationAttempt,
  ): Promise<void> {
    runtime.isQuitting = true;
    clearUpdatePollTimer();
    if (isMacUpdateShuttingDown() && runtime.mainWindow?.isVisible()) {
      updaterWindowToRestore = runtime.mainWindow;
      deps.hideDesktopWindowForImmediateQuit();
    }
    await deps.suspendCuaHost();
    await deps.stopBackendAndWaitForExit();
    updateInstallPreparation.requireActive(attempt);
  }

  async function runDownloadedUpdateInstall(
    preparationAttempt: UpdateInstallPreparationAttempt,
    source: UpdateInstallSource,
  ): Promise<{
    accepted: boolean;
    completed: boolean;
  }> {
    const versionToInstall = updateState.downloadedVersion ?? updateState.availableVersion;
    if (!versionToInstall || !isAcceptableUpdateVersion(versionToInstall)) {
      const rejected = versionToInstall
        ? describeRejectedUpdateVersion(versionToInstall)
        : "no update version recorded";
      await clearPendingUpdateCache(`downloaded update rejected: ${rejected}`);
      setUpdateState(reduceDesktopUpdateStateOnNoUpdate(updateState, new Date().toISOString()));
      console.info(`[desktop-updater] Ignoring stale downloaded update: ${rejected}.`);
      return { accepted: false, completed: false };
    }

    const artifact =
      downloadedUpdateArtifact?.version === versionToInstall
        ? downloadedUpdateArtifact.identity
        : null;
    if (!artifact || !(await verifyUpdateArtifactIdentity(artifact))) {
      downloadedUpdateArtifact = null;
      await clearPendingUpdateCache("downloaded artifact identity is missing or changed");
      const message = t("desktop:theDownloadedUpdateCouldNotBeReverifiedDownloadIt");
      setUpdateState(reduceDesktopUpdateStateOnDownloadFailure(updateState, message));
      console.error(`[desktop-updater] Refusing install handoff: ${message}`);
      return { accepted: false, completed: false };
    }
    updateInstallPreparation.requireActive(preparationAttempt);

    const markerPath = getUpdateInstallMarkerPath();
    const existingMarkerResult = readInstallMarker(markerPath);
    const existingMarker =
      existingMarkerResult.status === "valid" &&
      existingMarkerResult.marker.toVersion === versionToInstall
        ? existingMarkerResult.marker
        : null;
    const marker = createUpdateInstallMarker({
      fromVersion: app.getVersion(),
      toVersion: versionToInstall,
      requestedAt: new Date().toISOString(),
      consecutiveFailures: existingMarker?.consecutiveFailures ?? 0,
      lastFailureAt: existingMarker?.lastFailureAt ?? null,
      artifact,
    });
    const handoffExpectation: UpdateInstallHandoffExpectation = {
      attemptId: marker.attemptId,
      artifact,
    };
    let markerWritten = false;
    let artifactInvalidated = false;
    const prepareBeforeShutdown = macUpdateInstallHandoff !== null && source === "desktop";
    try {
      if (!prepareBeforeShutdown) {
        await stopBackendForUpdateInstall(preparationAttempt);
      }
      await logMacUpdateDiagnostics("before install handoff");
      updateInstallPreparation.requireActive(preparationAttempt);
      if (!(await verifyUpdateArtifactIdentity(artifact))) {
        artifactInvalidated = true;
        downloadedUpdateArtifact = null;
        await clearPendingUpdateCache("downloaded artifact changed during install preparation");
        throw new Error(
          "The downloaded update changed during install preparation. Download it again.",
        );
      }
      updateInstallPreparation.requireActive(preparationAttempt);
      writeInstallMarker(markerPath, marker);
      markerWritten = true;
      if (!markInstallHandoffSync(markerPath, handoffExpectation)) {
        throw new Error("Durable update install marker changed before install handoff.");
      }
      activeUpdateInstallHandoff = handoffExpectation;
      if (macUpdateInstallHandoff !== null) {
        // Squirrel can apply a staged update on exit, so validate and record the exact artifact before handing it to the native updater.
        await macUpdateInstallHandoff.prepare(AUTO_UPDATE_INSTALL_WATCHDOG_MS);
        updateInstallPreparation.requireActive(preparationAttempt);
        if (prepareBeforeShutdown) {
          await stopBackendForUpdateInstall(preparationAttempt);
        }
      }
      isUpdaterQuitAndInstallInFlight = true;
      if (macUpdateInstallHandoff !== null) {
        macUpdateInstallHandoff.quitAndInstall();
      } else if (loadedElectronUpdater) {
        loadedElectronUpdater.autoUpdater.quitAndInstall();
      } else {
        throw new Error("Desktop updater runtime is not loaded.");
      }
      updateInstallPreparation.requireActive(preparationAttempt);
      armInstallWatchdog();
      return { accepted: true, completed: false };
    } catch (error: unknown) {
      const message = formatErrorMessage(error);
      clearUpdaterInstallInFlightAfterError();
      const consecutiveFailures = markerWritten
        ? recordInstallMarkerFailure(new Date().toISOString(), handoffExpectation)
        : updateState.installFailureCount;
      setUpdateState({
        ...(artifactInvalidated
          ? reduceDesktopUpdateStateOnDownloadFailure(updateState, message)
          : reduceDesktopUpdateStateOnInstallFailure(updateState, message)),
        installFailureCount: consecutiveFailures,
      });
      console.error(`[desktop-updater] Failed to install update: ${message}`);
      recoverDesktopAfterUpdaterInstallFailure();
      return { accepted: true, completed: false };
    }
  }

  async function installDownloadedUpdate(source: UpdateInstallSource = "desktop"): Promise<{
    accepted: boolean;
    completed: boolean;
  }> {
    await ensureAutoUpdaterConfigured();
    const blockedReason = getUpdaterInstallBlockedReason();
    if (blockedReason !== null) {
      setUpdateState({ message: blockedReason, errorContext: "install", canRetry: false });
      return { accepted: false, completed: false };
    }
    // A recheck can replace electron-updater's selected payload before its transfer starts.
    if (
      runtime.isQuitting ||
      !updaterConfigured ||
      updateChecks?.active ||
      updateDownloadInFlight ||
      updateState.status !== "downloaded"
    ) {
      return { accepted: false, completed: false };
    }
    const preparationAttempt = updateInstallPreparation.begin();
    if (preparationAttempt === null) {
      return { accepted: false, completed: false };
    }
    isUpdaterInstallPreparing = true;
    try {
      setUpdateState(reduceDesktopUpdateStateOnInstallStart(updateState));
      return await runDownloadedUpdateInstall(preparationAttempt, source);
    } finally {
      if (!isUpdaterQuitAndInstallInFlight && isUpdaterInstallPreparing) {
        clearUpdaterInstallInFlightAfterError();
        replayDeferredDesktopQuitAfterUpdaterSettles();
      }
      updateInstallPreparation.release(preparationAttempt);
    }
  }

  async function recordDownloadedUpdateIdentity(info: UpdateDownloadedEvent): Promise<void> {
    const cancellationToken = updateDownloadCancellationToken;
    const ownsDownload = () =>
      !runtime.isQuitting &&
      !isUpdaterInstallPreparing &&
      updateDownloadInFlight &&
      cancellationToken !== null &&
      !cancellationToken.cancelled &&
      updateDownloadCancellationToken === cancellationToken &&
      updateState.status === "downloading" &&
      updateState.availableVersion === info.version;
    if (!ownsDownload()) return;
    clearUpdateDownloadStallTimer();
    if (!isAcceptableUpdateVersion(info.version)) {
      downloadedUpdateArtifact = null;
      clearPendingUpdateCacheWhenSafe(
        `downloaded update rejected: ${describeRejectedUpdateVersion(info.version)}`,
      );
      setUpdateState(reduceDesktopUpdateStateOnNoUpdate(updateState, new Date().toISOString()));
      console.info(
        `[desktop-updater] Ignoring downloaded update: ${describeRejectedUpdateVersion(info.version)}.`,
      );
      return;
    }

    try {
      const identity = await fingerprintUpdateArtifact(info.downloadedFile);
      if (!ownsDownload()) return;
      if (!isAcceptableUpdateVersion(info.version)) {
        downloadedUpdateArtifact = null;
        clearPendingUpdateCacheWhenSafe(
          `downloaded update rejected after fingerprinting: ${describeRejectedUpdateVersion(info.version)}`,
        );
        setUpdateState(reduceDesktopUpdateStateOnNoUpdate(updateState, new Date().toISOString()));
        return;
      }
      downloadedUpdateArtifact = { version: info.version, identity };
      setUpdateState(reduceDesktopUpdateStateOnDownloadComplete(updateState, info.version));
      console.info(
        `[desktop-updater] Update downloaded and fingerprinted: ${info.version} (${identity.size} bytes, sha512=${identity.sha512.slice(0, 16)}…).`,
      );
    } catch (error) {
      if (!ownsDownload()) return;
      downloadedUpdateArtifact = null;
      clearPendingUpdateCacheWhenSafe("downloaded artifact fingerprint failed");
      const message = t("desktop:theDownloadedUpdateCouldNotBeVerified", {
        value0: formatErrorMessage(error),
      });
      setUpdateState(reduceDesktopUpdateStateOnDownloadFailure(updateState, message));
      console.error(`[desktop-updater] ${message}`);
    }
  }

  async function configureAutoUpdater(): Promise<void> {
    const appUpdateYml = deps.readAppUpdateYml();
    configuredUpdaterCacheDirName = resolveElectronUpdaterCacheDirName(appUpdateYml, app.getName());
    const githubUpdateSource = resolveGitHubUpdateSource(appUpdateYml);
    const releaseUrl =
      githubUpdateSource === null ? null : buildGitHubReleasesPageUrl(githubUpdateSource);
    const enabled = shouldEnableAutoUpdates();
    setUpdateState({
      ...createInitialDesktopUpdateState(
        app.getVersion(),
        config.desktopRuntimeInfo,
        config.desktopFlavor === "development" ? "production" : config.desktopFlavor,
      ),
      enabled,
      status: enabled ? "idle" : "disabled",
      releaseUrl,
    });
    processInstallMarkerOnStartup();
    if (!enabled) {
      configuredUpdaterCacheDirName = null;
      return;
    }
    const { autoUpdater, BaseUpdater } = await loadElectronUpdater();
    if (runtime.isQuitting) {
      return;
    }
    hardenElectronUpdater(
      { BaseUpdater },
      autoUpdater,
      process.platform,
      app.isPackaged ? resolveEmbeddedWindowsPublisherSubjects() : null,
    );

    autoUpdater.autoDownload = false;
    updaterConfigured = true;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.channel = desktopUpdateChannel(config.desktopFlavor);
    autoUpdater.allowPrerelease = allowPrerelease;
    autoUpdater.allowDowngrade = false;
    // macOS release builds repack and validate the Squirrel zip and omit its stale blockmap so ShipIt installs the exact signed payload.
    autoUpdater.disableDifferentialDownload =
      process.platform === "darwin" || isArm64HostRunningIntelBuild(config.desktopRuntimeInfo);
    // electron-updater has no working macOS idle timeout (net.request never emits `socket`) and cannot resume; use a resumable downloader.
    if (!installResumableUpdateDownloader(autoUpdater as unknown as ResumableDownloaderTarget)) {
      console.warn(
        "[desktop-updater] Could not install resumable update downloader; falling back to default transfer.",
      );
    }
    let lastLoggedDownloadMilestone = -1;

    if (isArm64HostRunningIntelBuild(config.desktopRuntimeInfo)) {
      console.info(
        "[desktop-updater] Apple Silicon host detected while running Intel build; updates will switch to arm64 packages.",
      );
    }

    autoUpdater.on("checking-for-update", () => {
      console.info("[desktop-updater] Looking for updates...");
    });
    function onUpdateAvailable(info: UpdateInfo) {
      if (runtime.isQuitting || isUpdaterInstallPreparing || updateDownloadInFlight) return;
      const accepted = shouldAcceptAvailableUpdate({
        currentVersion: app.getVersion(),
        version: info.version,
        flavor: config.desktopFlavor,
        info,
        platform: process.platform,
        arch: process.arch,
      });
      if (!accepted) {
        const versionAccepted = isAcceptableUpdateVersion(info.version);
        const reason = versionAccepted
          ? `artifact for ${info.version} does not match ${process.platform}/${process.arch}`
          : describeRejectedUpdateVersion(info.version);
        const nextState = reduceDesktopUpdateStateOnNoUpdate(updateState, new Date().toISOString());
        if (nextState.downloadedVersion === null) {
          downloadedUpdateArtifact = null;
          void clearPendingUpdateCache(`available update rejected: ${reason}`);
        }
        setUpdateState(nextState);
        lastLoggedDownloadMilestone = -1;
        console.info(`[desktop-updater] Ignoring available update: ${reason}.`);
        return;
      }
      setUpdateState(
        reduceDesktopUpdateStateOnUpdateAvailable(
          updateState,
          info.version,
          new Date().toISOString(),
        ),
      );
      if (updateState.downloadedVersion !== null) {
        console.info("[desktop-updater] Keeping newer or already downloaded pending update.");
        return;
      }
      downloadedUpdateArtifact = null;
      lastLoggedDownloadMilestone = -1;
      console.info(`[desktop-updater] Update available: ${info.version}`);
      prepareAvailableUpdateInBackground(`available ${info.version}`);
    }
    function onUpdateUnavailable() {
      if (runtime.isQuitting || isUpdaterInstallPreparing || updateDownloadInFlight) return;
      const nextState = reduceDesktopUpdateStateOnNoUpdate(updateState, new Date().toISOString());
      if (nextState.downloadedVersion === null) {
        downloadedUpdateArtifact = null;
        void clearPendingUpdateCache("no newer update available");
      }
      setUpdateState(nextState);
      lastLoggedDownloadMilestone = -1;
      console.info("[desktop-updater] No updates available.");
    }
    function onUpdaterError(error: Error) {
      const message = formatErrorMessage(error);
      const errorContext = resolveUpdaterErrorContext();
      if (
        isExpectedStalledDownloadCancellationError({
          suppressionArmed: isStalledDownloadCancellationSuppressionArmed(),
          errorContext,
          message,
        })
      ) {
        consumeStalledDownloadCancellationSuppression();
        console.warn("[desktop-updater] Ignored expected cancellation after stalled download.");
        return;
      }
      const failedHandoff = activeUpdateInstallHandoff;
      const installPreparationPending = clearUpdaterInstallInFlightAfterError({
        preservePendingPreparation: true,
        error,
      });
      if (errorContext === "download") {
        downloadedUpdateArtifact = null;
      }
      const installFailureCount =
        errorContext === "install"
          ? recordInstallMarkerFailure(new Date().toISOString(), failedHandoff)
          : updateState.installFailureCount;
      if (!updateDownloadInFlight) {
        setUpdateState({
          status: "error",
          message,
          checkedAt: new Date().toISOString(),
          downloadPercent: null,
          errorContext,
          canRetry: updateState.availableVersion !== null || updateState.downloadedVersion !== null,
          installFailureCount,
        });
      }
      console.error(`[desktop-updater] Updater error: ${message}`);
      if (errorContext === "install" && !installPreparationPending) {
        recoverDesktopAfterUpdaterInstallFailure();
      }
    }
    updateChecks = makeDesktopUpdateChecks(autoUpdater, {
      available: onUpdateAvailable,
      unavailable: onUpdateUnavailable,
      error: onUpdaterError,
    });
    autoUpdater.on("download-progress", (progress) => {
      if (
        !updateDownloadInFlight ||
        updateDownloadCancellationToken?.cancelled ||
        updateState.status !== "downloading"
      ) {
        return;
      }
      const percent = Math.floor(progress.percent);
      updateDownloadStallTimerOnProgress(progress);
      if (
        shouldBroadcastDownloadProgress(updateState, progress.percent) ||
        updateState.message !== null
      ) {
        setUpdateState(reduceDesktopUpdateStateOnDownloadProgress(updateState, progress.percent));
      }
      const milestone = percent - (percent % 10);
      if (milestone > lastLoggedDownloadMilestone) {
        lastLoggedDownloadMilestone = milestone;
        console.info(`[desktop-updater] Download progress: ${percent}%`);
      }
    });
    autoUpdater.on("update-downloaded", (info) => {
      if (!updateDownloadInFlight || updateState.availableVersion !== info.version) return;
      const task = recordDownloadedUpdateIdentity(info);
      downloadedUpdateIdentityTask = task;
      const clearTask = () => {
        if (downloadedUpdateIdentityTask === task) downloadedUpdateIdentityTask = null;
      };
      void task.then(clearTask, clearTask);
    });

    clearUpdatePollTimer();

    if (automaticUpdateActivitySuppressed) {
      console.info(
        "[desktop-updater] Startup and periodic update checks suppressed after failed install verification.",
      );
      return;
    }

    updateStartupTimer = setTimeout(() => {
      updateStartupTimer = null;
      void checkForUpdates("startup");
    }, AUTO_UPDATE_STARTUP_DELAY_MS);
    updateStartupTimer.unref();

    scheduleUpdatePoll();
  }

  function ensureAutoUpdaterConfigured(): Promise<void> {
    autoUpdaterConfigurationPromise ??= configureAutoUpdater().catch((error: unknown) => {
      if (!updaterConfigured) autoUpdaterConfigurationPromise = null;
      throw error;
    });
    return autoUpdaterConfigurationPromise;
  }

  async function checkForUpdatesFromMenu(): Promise<void> {
    await checkForUpdates("menu");

    if (updateState.status === "up-to-date") {
      void dialog.showMessageBox({
        type: "info",
        title: t("desktop:youReUpToDate"),
        message: t("desktop:qooqiIsCurrentlyTheNewestVersionAvailable", {
          value0: updateState.currentVersion,
        }),
        buttons: [t("desktop:common_ok")],
      });
    } else if (updateState.status === "downloading" || updateState.status === "available") {
      void dialog.showMessageBox({
        type: "info",
        title: t("desktop:updateFound"),
        message: t("desktop:qooqiIsPreparingTheUpdateInTheBackground"),
        buttons: [t("desktop:common_ok")],
      });
    } else if (updateState.status === "downloaded") {
      void dialog.showMessageBox({
        type: "info",
        title: t("desktop:desktopUpdate_updateReady"),
        message: t("desktop:clickUpdateInTheSidebarWhenYouReReady"),
        buttons: [t("desktop:common_ok")],
      });
    } else if (updateState.status === "error") {
      void dialog.showMessageBox({
        type: "warning",
        title: t("desktop:updateCheckFailed"),
        message: t("desktop:couldNotCheckForUpdates"),
        detail: updateState.message ?? t("desktop:anUnknownErrorOccurredPleaseTryAgainLater"),
        buttons: [t("desktop:common_ok")],
      });
    }
  }

  function handleCheckForUpdatesMenuClick(): void {
    const disabledReason = resolveAutoUpdateDisabledReason();
    if (disabledReason) {
      console.info("[desktop-updater] Manual update check requested, but updates are disabled.");
      void dialog.showMessageBox({
        type: "info",
        title: t("desktop:updatesUnavailable"),
        message: t("desktop:automaticUpdatesAreNotAvailableRightNow"),
        detail: translateAutoUpdateDisabledReason(disabledReason),
        buttons: [t("desktop:common_ok")],
      });
      return;
    }

    if (!deps.getAppWindows().length) {
      runtime.mainWindow = deps.createWindow();
    }
    void checkForUpdatesFromMenu();
  }

  function handleBeforeQuitUpdaterHandoff(event: Electron.Event): boolean {
    if (isUpdaterQuitAndInstallInFlight) {
      // Electron's updater owns this quit; canceling it would turn install into a plain app quit.
      try {
        if (
          !activeUpdateInstallHandoff ||
          !markInstallHandoffSync(getUpdateInstallMarkerPath(), activeUpdateInstallHandoff)
        ) {
          throw new Error("Durable update install handoff no longer matches the active attempt.");
        }
      } catch (error) {
        event.preventDefault();
        const failedHandoff = activeUpdateInstallHandoff;
        clearUpdaterInstallInFlightAfterError();
        const consecutiveFailures = recordInstallMarkerFailure(
          new Date().toISOString(),
          failedHandoff,
        );
        setUpdateState({
          ...reduceDesktopUpdateStateOnInstallFailure(
            updateState,
            "The downloaded update could not be handed to the installer safely.",
          ),
          installFailureCount: consecutiveFailures,
        });
        console.error(
          `[desktop-updater] Refused mismatched install handoff during quit: ${formatErrorMessage(error)}`,
        );
        recoverDesktopAfterUpdaterInstallFailure();
        return true;
      }
      if (deferredDesktopQuitIntent.observeUpdaterQuitAttempt()) {
        deps.writeDesktopLogHeader(
          "deferred quit preserved through updater quit-and-install attempt",
        );
      }
      deps.writeDesktopLogHeader("before-quit allowing updater quit-and-install");
      return true;
    }

    if (isUpdaterInstallPreparing) {
      deferDesktopQuitUntilUpdaterSettles("before-quit");
      event.preventDefault();
      return true;
    }

    return false;
  }

  return {
    isMacUpdateShuttingDown,
    isInstallPreparing: () => isUpdaterInstallPreparing,
    isQuitAndInstallInFlight: () => isUpdaterQuitAndInstallInFlight,
    setUpdaterWindowToRestore: (window: BrowserWindow) => {
      updaterWindowToRestore = window;
    },
    getUpdaterInstallBlockedReason,
    isUpdaterConfigured: () => updaterConfigured,
    getUpdateState: () => updateState,
    ensureAutoUpdaterConfigured,
    checkForUpdates,
    downloadAvailableUpdate,
    installDownloadedUpdate,
    canInstallUpdateFromRecovery,
    installLatestUpdateForMigrationRecovery,
    handleCheckForUpdatesMenuClick,
    emitUpdateState,
    markDesktopAppBackgrounded,
    handleDesktopAppForegrounded,
    deferDesktopQuitUntilUpdaterSettles,
    handleBeforeQuitUpdaterHandoff,
    disposeTimersOnShutdown: () => {
      clearUpdateBackgroundBlurTimer();
      updateChecks?.dispose();
      clearUpdatePollTimer();
    },
  };
}
