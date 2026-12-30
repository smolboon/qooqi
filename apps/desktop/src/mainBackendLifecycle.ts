import * as ChildProcess from "node:child_process";
import * as FS from "node:fs";
import * as Http from "node:http";
import * as Net from "node:net";
import * as Path from "node:path";

import type { DesktopUpdateState } from "@qooqi/contracts";
import { DEVICE_HELPER_SOURCE_DIR_ENV } from "@qooqi/shared/deviceHelperCache";
import { CUA_HOST_SOCKET_ENV } from "@qooqi/shared/cuaDriverProtocol";
import { QOOQI_DESKTOP_BUNDLE_ID_ENV } from "@qooqi/shared/desktopIdentity";
import { formatBytes } from "@qooqi/shared/formatBytes";
import {
  MIGRATION_DIVERGENCE_CONSENT_ENV,
  MIGRATION_RUNTIME_SOURCE_DIGEST_ENV,
  type MigrationRuntimeIdentityMismatch,
  type MigrationSchemaTooNewStartupBlock,
} from "@qooqi/shared/migrationRecovery";
import { applyShellEnvironmentHydrationMarker } from "@qooqi/shared/shell";
import {
  app,
  BrowserWindow,
  dialog,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type MessageBoxOptions,
  session,
  shell,
} from "electron";

import { backendCompileCacheEnv } from "./backendCompileCache";
import { captureBackendProcessOutput } from "./backendProcessOutput";
import {
  BackendReadinessAbortedError,
  isBackendReadinessAborted,
  waitForHttpReady,
} from "./backendReadiness";
import { attachBackendReliability } from "./backendReliability";
import {
  retainLiveBackendAfterShutdownFailure,
  requireWindowsBackendExit,
  runAfterDesktopShutdown,
  shutdownDesktopServices,
  stopPosixBackendAndWait,
  stopWindowsBackendAndWait,
} from "./backendShutdown";
import { BackendStartupBlockDetector, type BackendStartupBlock } from "./backendStartupBlock";
import {
  isBackendStartupReadyResponse,
  monitorBackendStartupHealth,
  waitForBackendStartupReady,
} from "./backendStartupReadiness";
import {
  BACKEND_MAX_CONSECUTIVE_START_FAILURES,
  BackendOutputTailDetector,
  BackendSupervisionPolicy,
  summarizeBackendFailureOutput,
} from "./backendSupervisionPolicy";
import type { BrowserSessionRestore } from "./browserAutomation/browserSessionRestore";
import { getBetterwrightNetworkGuard } from "./browserAutomation/betterwrightNetworkGuard";
import { shutdownBrowserServices } from "./browserAutomation/browserShutdown";
import { BROWSER_SESSION_PARTITION } from "./browserManager";
import {
  QOOQI_BROWSER_HOST_PIPE_PATH,
  resolveBrowserHostPipeBackendEnv,
} from "./browserUsePipeServer";
import {
  hasPendingDesktopMigrationRecovery,
  hasVerifiedDesktopMigrationRestore,
  invalidMigrationStartupRecoveryChoices,
  recoverDesktopMigrationIfRequired,
  requiresDesktopMigrationRecovery,
  resolveDesktopMigrationRecoveryPaths,
  resolveDesktopMigrationRestoreCandidate,
  restoreDesktopMigrationBackup,
  type DesktopMigrationRecoveryDecision,
  type DesktopMigrationRecoveryOutcome,
  type DesktopMigrationRecoveryPaths,
} from "./desktopMigrationRecovery";
import { isBrokenPipeError } from "./desktopProcessErrors";
import { attachDesktopUpdateControl, supportsDesktopUpdateControl } from "./desktopUpdateControl";
import { t } from "./i18n";
import { openInitialBackendWindow } from "./initialBackendWindowOpen";
import {
  backendCompileCacheDir,
  backendNodeArgs,
  type DesktopRuntimeState,
  formatErrorMessage,
  IPC,
  openDesktopLogDirectory,
  resolveAppRoot,
  resolveBackendCwd,
  resolveBackendEntry,
  safeConsoleError,
  sanitizeLogValue,
} from "./mainRuntimeState";
import {
  embeddedDesktopMigrationRuntimeSourceDigest,
  inspectDesktopMigrationRuntimeIdentity,
} from "./migrationBundleIdentity";
import { MigrationConsentHandoff } from "./migrationConsentHandoff";
import { shouldPromptForRunningChatsBeforeQuit } from "./runningChatsQuitGuard";
import { sanitizeChildProcessEnv } from "./sanitizeChildEnv";
import { ServerListeningDetector } from "./serverListeningDetector";
import { showDiagnosticStartupDialog } from "./startupDiagnosticDialog";

const BROWSER_SESSION_CHECKPOINT_TIMEOUT_MS = 2_000;
const BACKEND_FORCE_KILL_DELAY_MS = 8_000;
const BACKEND_SHUTDOWN_TIMEOUT_MS = 10_000;
const DESKTOP_AUXILIARY_SHUTDOWN_TIMEOUT_MS = 5_000;
const POSIX_BACKEND_TERMINATE_DELAY_MS = 15_000;
const POSIX_BACKEND_FORCE_KILL_DELAY_MS = 18_000;
const POSIX_BACKEND_SHUTDOWN_TIMEOUT_MS = 20_000;

export type BackendStartTrigger = "lifecycle" | "crash-restart";

async function runBrowserSessionOperation(
  restore: BrowserSessionRestore,
  operation: "initialize" | "shutdown",
  timeoutMs: number,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      restore[operation](),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          restore.dispose();
          reject(new Error("Browser session operation timed out."));
        }, timeoutMs);
      }),
    ]);
  } catch {
    console.warn(
      operation === "initialize"
        ? "[Qooqi browser] Secure session restoration did not complete."
        : "[Qooqi browser] Could not save session cookies for the next launch.",
    );
  } finally {
    clearTimeout(timer);
  }
}

export interface BackendSpawnEnvInput {
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly compileCacheEnv: NodeJS.ProcessEnv;
  readonly backendEntry: string;
  readonly desktopUpdateIpcEnabled: "1" | "0";
}

export interface BackendLifecycleDeps {
  readonly buildBackendSpawnEnv: (input: BackendSpawnEnvInput) => NodeJS.ProcessEnv;
  readonly writeDesktopLogHeader: (message: string) => void;
  readonly writeBackendSessionBoundary: (phase: "START" | "END", details: string) => void;
  readonly getBackendLogWriter: () => ((chunk: Buffer) => void) | undefined;
  readonly restoreStdIoCaptureOnShutdown: () => void;
  readonly closeLogSinksOnShutdown: () => void;
  readonly resolveServedStaticRoot: () => {
    readonly dir: string;
    readonly snapshotted: boolean;
  } | null;
  readonly hasBrowserHostPipeServer: () => boolean;
  readonly getCuaHostEndpoint: () => string | undefined;
  readonly suspendCuaHost: () => Promise<void> | undefined;
  readonly resumeCuaHost: () => void;
  readonly disposeBrowserHostPipeServerForShutdown: (reason: string) => Promise<void>;
  readonly startDesktopShellSetup: () => void;
  readonly ensureAutoUpdaterConfigured: () => Promise<void>;
  readonly isUpdaterConfigured: () => boolean;
  readonly getUpdateState: () => DesktopUpdateState;
  readonly getUpdaterInstallBlockedReason: () => string | null;
  readonly isUpdaterInstallPreparing: () => boolean;
  readonly checkForUpdates: (reason: string) => Promise<void>;
  readonly downloadAvailableUpdate: () => Promise<{ accepted: boolean; completed: boolean }>;
  readonly installDownloadedUpdate: (
    source?: "desktop" | "backend",
  ) => Promise<{ accepted: boolean; completed: boolean }>;
  readonly canInstallUpdateFromRecovery: () => boolean;
  readonly installLatestUpdateForMigrationRecovery: () => Promise<string | null>;
  readonly deferDesktopQuitUntilUpdaterSettles: (reason: string) => void;
  readonly disposeUpdaterTimersOnShutdown: () => void;
  readonly getAppWindows: () => BrowserWindow[];
  readonly createWindow: () => BrowserWindow;
  readonly focusMainWindow: (options?: { stealAppFocus?: boolean }) => void;
  readonly hideDesktopWindowForImmediateQuit: () => void;
}

export function createBackendLifecycle(runtime: DesktopRuntimeState, deps: BackendLifecycleDeps) {
  const { config } = runtime;
  let backendReadinessAbortController: AbortController | null = null;
  let backendLifecycleDialogInFlight: Promise<void> | null = null;
  let backendListeningDetector: ServerListeningDetector | null = null;
  const backendSupervision = new BackendSupervisionPolicy();
  let lastBackendFailureDetail: string | null = null;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  const migrationConsentHandoff = new MigrationConsentHandoff();
  let installedEventEmitted = false;

  function reserveLoopbackPort(host = "127.0.0.1"): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const probe = Net.createServer();
      let settled = false;
      const settleResolve = (port: number) => {
        if (settled) return;
        settled = true;
        resolve(port);
      };
      const settleReject = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      probe.once("error", settleReject);
      probe.listen(0, host, () => {
        const address = probe.address();
        const port = typeof address === "object" && address !== null ? address.port : 0;
        probe.close(() => {
          if (port > 0) {
            settleResolve(port);
            return;
          }
          settleReject(new Error("Failed to reserve loopback port"));
        });
      });
    });
  }

  const loopbackHttpFetch: typeof fetch = (input, init) =>
    new Promise<Response>((resolve, reject) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const signal = init?.signal ?? undefined;
      if (signal?.aborted) {
        reject(signal.reason ?? new Error("Aborted"));
        return;
      }
      const req = Http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: `${url.pathname}${url.search}`,
          method: init?.method ?? "GET",
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            cleanup();
            const headers = new Headers();
            for (const [key, value] of Object.entries(res.headers)) {
              if (Array.isArray(value)) {
                for (const entry of value) headers.append(key, entry);
              } else if (value !== undefined) {
                headers.set(key, value);
              }
            }
            resolve(
              new Response(Buffer.concat(chunks), {
                status: res.statusCode ?? 500,
                headers,
              }),
            );
          });
          res.on("error", (error) => {
            cleanup();
            reject(error);
          });
        },
      );
      const onAbort = () => {
        req.destroy(signal?.reason instanceof Error ? signal.reason : new Error("Aborted"));
      };
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      req.on("error", (error) => {
        cleanup();
        reject(error);
      });
      req.end();
    });

  function cancelBackendReadinessWait(): void {
    backendReadinessAbortController?.abort();
    backendReadinessAbortController = null;
  }

  async function waitForBackendHttpReady(
    baseUrl: string,
    options?: Parameters<typeof waitForHttpReady>[1] & { readonly initialDelayMs?: number },
  ): Promise<void> {
    cancelBackendReadinessWait();
    const controller = new AbortController();
    backendReadinessAbortController = controller;

    try {
      const initialDelayMs = options?.initialDelayMs ?? 0;
      if (initialDelayMs > 0) {
        await new Promise<void>((resolve, reject) => {
          if (controller.signal.aborted) {
            reject(new BackendReadinessAbortedError());
            return;
          }
          const onAbort = () => {
            clearTimeout(timer);
            reject(new BackendReadinessAbortedError());
          };
          const timer = setTimeout(() => {
            controller.signal.removeEventListener("abort", onAbort);
            resolve();
          }, initialDelayMs);
          controller.signal.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (controller.signal.aborted) {
        throw new BackendReadinessAbortedError();
      }
      await waitForHttpReady(baseUrl, {
        ...options,
        fetchImpl: loopbackHttpFetch,
        signal: controller.signal,
      });
    } finally {
      if (backendReadinessAbortController === controller) {
        backendReadinessAbortController = null;
      }
    }
  }

  async function reserveBackendEndpoint(reason: string): Promise<void> {
    runtime.backendPort = await reserveLoopbackPort();
    runtime.backendHttpUrl = `http://127.0.0.1:${runtime.backendPort}`;
    runtime.backendWsUrl = `ws://127.0.0.1:${runtime.backendPort}/?token=${encodeURIComponent(runtime.backendAuthToken)}`;
    process.env.QOOQI_DESKTOP_WS_URL = runtime.backendWsUrl;
    if (app.isReady()) {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.webContents.send(IPC.wsUrl, runtime.backendWsUrl);
        }
      }
    }
    deps.writeDesktopLogHeader(`${reason} resolved backend endpoint port=${runtime.backendPort}`);
  }

  async function waitForBackendWindowReady(baseUrl: string): Promise<"listening" | "http"> {
    return await waitForBackendStartupReady({
      listeningPromise: backendListeningDetector?.promise ?? null,
      waitForHttpReady: () =>
        waitForBackendHttpReady(baseUrl, {
          path: "/health",
          initialDelayMs: 250,
          intervalMs: 25,
          // Large projection catch-up can outlive a minute, so the child supervisor, not a timeout, owns the terminal condition.
          timeoutMs: null,
          isReady: isBackendStartupReadyResponse,
        }),
      cancelHttpWait: cancelBackendReadinessWait,
    });
  }

  function ensureInitialBackendWindowOpen(baseUrl: string): void {
    if (
      !runtime.desktopWindowIpcReady ||
      runtime.isQuitting ||
      runtime.desktopStartupBlockedForDatabaseRestore
    ) {
      return;
    }
    openInitialBackendWindow({
      isDevelopment: config.isDevelopment,
      baseUrl,
      hasExistingWindow: () => (runtime.mainWindow ?? deps.getAppWindows()[0] ?? null) !== null,
      createWindow: () => {
        runtime.mainWindow = deps.createWindow();
      },
      getReadinessInFlight: () => runtime.backendInitialWindowOpenInFlight,
      setReadinessInFlight: (promise) => {
        runtime.backendInitialWindowOpenInFlight = promise;
      },
      waitForBackendWindowReady,
      writeLog: deps.writeDesktopLogHeader,
      isReadinessAborted: isBackendReadinessAborted,
      formatErrorMessage,
      warn: (message, error) => {
        console.warn(message, error);
      },
    });
  }

  function takeBackendProcessForShutdown(): ChildProcess.ChildProcess | null {
    cancelBackendReadinessWait();
    backendListeningDetector = null;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }

    const child = runtime.backendProcess;
    runtime.backendProcess = null;
    return child;
  }

  async function stopBackendAndWaitForExit(): Promise<void> {
    const child = takeBackendProcessForShutdown();
    if (!child) return;
    const backendChild = child;
    if (backendChild.exitCode !== null || backendChild.signalCode !== null) return;

    if (process.platform === "win32") {
      try {
        const result = await stopWindowsBackendAndWait({
          child: backendChild,
          backendHttpUrl: runtime.backendHttpUrl,
          shutdownToken: config.desktopBackendShutdownToken,
          forceKillDelayMs: BACKEND_FORCE_KILL_DELAY_MS,
          timeoutMs: BACKEND_SHUTDOWN_TIMEOUT_MS,
        });
        requireWindowsBackendExit(result);
      } catch (error) {
        runtime.backendProcess = retainLiveBackendAfterShutdownFailure(
          runtime.backendProcess,
          backendChild,
        );
        throw error;
      }
      return;
    }

    try {
      await stopPosixBackendAndWait({
        child: backendChild,
        backendHttpUrl: runtime.backendHttpUrl,
        shutdownToken: config.desktopBackendShutdownToken,
        terminateDelayMs: POSIX_BACKEND_TERMINATE_DELAY_MS,
        forceKillDelayMs: POSIX_BACKEND_FORCE_KILL_DELAY_MS,
        timeoutMs: POSIX_BACKEND_SHUTDOWN_TIMEOUT_MS,
      });
    } catch (error) {
      runtime.backendProcess = retainLiveBackendAfterShutdownFailure(
        runtime.backendProcess,
        backendChild,
      );
      throw error;
    }
  }

  async function shutdownDesktopRuntime(reason: string): Promise<void> {
    if (runtime.desktopShutdownPromise) {
      return runtime.desktopShutdownPromise;
    }

    runtime.isQuitting = true;
    deps.hideDesktopWindowForImmediateQuit();
    deps.writeDesktopLogHeader(`${reason} shutdown start`);
    const shutdown = shutdownDesktopServices({
      suspendNativeInput: () => deps.suspendCuaHost(),
      stopBackend: stopBackendAndWaitForExit,
      auxiliaryTimeoutMs: DESKTOP_AUXILIARY_SHUTDOWN_TIMEOUT_MS,
      disposeDesktop: async () => {
        deps.disposeUpdaterTimersOnShutdown();
        cancelBackendReadinessWait();
        runtime.appSnapManager?.dispose();
        runtime.appSnapManager = null;
        try {
          await shutdownBrowserServices({
            revokeHost: () => deps.disposeBrowserHostPipeServerForShutdown(reason),
            closePages: () => config.browserManager.dispose(),
            stopCapture: () => config.browserVaultCapture.dispose(),
            clearKeys: () => config.browserVault.dispose(),
          });
        } finally {
          await getBetterwrightNetworkGuard(
            session.fromPartition(BROWSER_SESSION_PARTITION),
          ).dispose();
        }
        if (runtime.browserSessionRestore) {
          await runBrowserSessionOperation(
            runtime.browserSessionRestore,
            "shutdown",
            BROWSER_SESSION_CHECKPOINT_TIMEOUT_MS,
          );
        }
        deps.restoreStdIoCaptureOnShutdown();
        if (config.betaDiagnostics) {
          config.trackBetaDiagnostics("app.exit", { kind: "lifecycle" });
          await config.betaDiagnostics.dispose().catch(() => undefined);
        }
        config.productAnalytics.dispose();
        runtime.desktopShutdownComplete = true;
        deps.writeDesktopLogHeader(`${reason} shutdown complete`);
        deps.closeLogSinksOnShutdown();
      },
    });
    runtime.desktopShutdownPromise = shutdown;

    try {
      await shutdown;
    } catch (error) {
      if (runtime.desktopShutdownPromise === shutdown) {
        runtime.desktopShutdownPromise = null;
      }
      throw error;
    }
  }

  function requestGracefulAppQuit(reason: string): void {
    if (deps.isUpdaterInstallPreparing()) {
      deps.deferDesktopQuitUntilUpdaterSettles(reason);
      return;
    }

    void runAfterDesktopShutdown(shutdownDesktopRuntime(reason), () => app.quit()).catch(
      (error: unknown) => {
        const message = formatErrorMessage(error);
        deps.writeDesktopLogHeader(`${reason} shutdown failed message=${message}`);
        console.warn(`[desktop] Shutdown failed during ${reason}: ${message}`);
        app.exit(1);
      },
    );
  }

  function isMainRendererAvailable(): boolean {
    return Boolean(
      runtime.mainWindow &&
      !runtime.mainWindow.isDestroyed() &&
      !runtime.mainWindow.webContents.isDestroyed() &&
      !runtime.mainWindow.webContents.isCrashed(),
    );
  }

  function isMainRendererIpc(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
    return (
      event.sender === runtime.mainWindow?.webContents &&
      event.senderFrame !== null &&
      event.senderFrame === event.sender.mainFrame
    );
  }

  async function confirmRunningChatsThenQuit(reason: string): Promise<void> {
    if (
      !shouldPromptForRunningChatsBeforeQuit(reason) ||
      runtime.runningChatsQuitGuard.hasAllowedQuit() ||
      runtime.isQuitting ||
      runtime.desktopShutdownPromise !== null ||
      runtime.desktopShutdownComplete
    ) {
      requestGracefulAppQuit(reason);
      return;
    }

    const window = runtime.mainWindow;
    if (!isMainRendererAvailable()) {
      deps.writeDesktopLogHeader(`${reason} quitting without the quit question (no renderer)`);
      requestGracefulAppQuit(reason);
      return;
    }
    const allowed = await runtime.runningChatsQuitGuard.askRenderer({
      send: (request) => {
        if (!isMainRendererAvailable() || !window) {
          throw new Error("Renderer unavailable.");
        }
        window.webContents.send(IPC.quitConfirmationRequest, request);
      },
      isRendererAvailable: isMainRendererAvailable,
      onReady: () => deps.focusMainWindow({ stealAppFocus: true }),
      withdraw: (requestId) => {
        if (isMainRendererAvailable() && runtime.mainWindow) {
          runtime.mainWindow.webContents.send(IPC.quitConfirmationWithdrawn, { requestId });
        }
      },
    });
    if (!allowed) {
      deps.writeDesktopLogHeader(`${reason} stayed because the quit question was not confirmed`);
      return;
    }
    requestGracefulAppQuit(reason);
  }

  function repeatPendingQuitQuestion(): void {
    runtime.runningChatsQuitGuard.repeatQuit((requestId) => {
      if (isMainRendererAvailable() && runtime.mainWindow) {
        runtime.mainWindow.webContents.send(IPC.quitConfirmationRepeat, { requestId });
      }
    });
  }

  async function rejectUnverifiableDesktopMigrationBundle(error: unknown): Promise<false> {
    config.productAnalytics.trackReliability({ code: "migration.startup_blocked" });
    const message = formatErrorMessage(error);
    deps.writeDesktopLogHeader(`migration bundle source check failed message=${message}`);
    await dialog.showMessageBox({
      type: "error",
      title: t("desktop:qooqiCouldNotVerifyItsServerBuild"),
      message: t("desktop:theMigrationSourceCouldNotBeCheckedSafely"),
      detail: t("desktop:rebuildWithBunRunBuildDesktopBeforeStartingQooqi", { value0: message }),
      buttons: [t("desktop:quit3")],
      defaultId: 0,
      noLink: true,
    });
    requestGracefulAppQuit("migration bundle source check failed");
    return false;
  }

  async function rejectDesktopMigrationBundleMismatch(
    mismatch: MigrationRuntimeIdentityMismatch,
  ): Promise<false> {
    config.productAnalytics.trackReliability({ code: "migration.startup_blocked" });
    deps.writeDesktopLogHeader(
      `migration bundle source mismatch expected=${mismatch.expectedDigest} actual=${mismatch.actualDigest}`,
    );
    await dialog.showMessageBox({
      type: "error",
      title: t("desktop:qooqiSServerBuildIsStale"),
      message: t("desktop:theBuiltMigrationCodeDoesNotMatchThisCheckout"),
      detail: t("desktop:expectedButTheDesktopBundleContainsRebuildWithBun", {
        value0: mismatch.expectedDigest,
        value1: mismatch.actualDigest,
      }),
      buttons: [t("desktop:quit3")],
      defaultId: 0,
      noLink: true,
    });
    requestGracefulAppQuit("stale migration bundle");
    return false;
  }

  async function requireCurrentDesktopMigrationBundle(): Promise<boolean> {
    try {
      const mismatch = inspectDesktopMigrationRuntimeIdentity({
        appRoot: resolveAppRoot(config.rootDir),
        isPackaged: app.isPackaged,
        embeddedDigest: embeddedDesktopMigrationRuntimeSourceDigest(),
      });
      if (!mismatch) return true;
      deps.startDesktopShellSetup();
      return rejectDesktopMigrationBundleMismatch(mismatch);
    } catch (error) {
      deps.startDesktopShellSetup();
      return rejectUnverifiableDesktopMigrationBundle(error);
    }
  }

  function desktopMigrationRecoveryPaths(): DesktopMigrationRecoveryPaths {
    return resolveDesktopMigrationRecoveryPaths({
      baseDir: config.baseDir,
      appRoot: resolveAppRoot(config.rootDir),
      isDevelopment: config.isDevelopment,
    });
  }

  function isDesktopMigrationRecoveryPending(): boolean {
    try {
      return requiresDesktopMigrationRecovery(desktopMigrationRecoveryPaths());
    } catch (error) {
      deps.writeDesktopLogHeader(
        `migration recovery marker check failed message=${formatErrorMessage(error)}`,
      );
      return false;
    }
  }

  function formatRecoveryOptionList(options: ReadonlyArray<string>): string {
    if (options.length <= 1) return options[0] ?? "";
    return t("desktop:or", {
      value0: options.slice(0, -1).join(", "),
      value1: options[options.length - 1],
    });
  }

  async function handleDesktopMigrationRecovery(): Promise<DesktopMigrationRecoveryOutcome> {
    const paths = desktopMigrationRecoveryPaths();
    runtime.desktopStartupBlockedForDatabaseRestore = true;
    const outcome = await recoverDesktopMigrationIfRequired({
      requiresRecovery: () => requiresDesktopMigrationRecovery(paths),
      markerRemains: () => hasPendingDesktopMigrationRecovery(paths),
      choose: async ({ previousFailure }) => {
        deps.startDesktopShellSetup();
        await deps.ensureAutoUpdaterConfigured();
        config.productAnalytics.trackReliability({
          code:
            previousFailure === null ? "migration.startup_blocked" : "migration.recovery_failed",
        });
        const releaseUrl = deps.getUpdateState().releaseUrl;
        const canInstallUpdate = deps.canInstallUpdateFromRecovery();
        const restoreFailed = previousFailure?.attempt === "restore";
        const choices: Array<{
          readonly label: string;
          readonly detail: string;
          readonly decision: DesktopMigrationRecoveryDecision;
        }> = [
          restoreFailed
            ? {
                label: t("desktop:tryRestoreAgain"),
                detail: t("desktop:retryTheVerifiedBackupRestore"),
                decision: "restore",
              }
            : {
                label: t("desktop:restoreBackupAndRestart"),
                detail: t("desktop:restoreTheVerifiedPreMigrationBackupAndRestart"),
                decision: "restore",
              },
        ];
        if (canInstallUpdate) {
          choices.push({
            label: t("desktop:updateQooqiAndRestart"),
            detail: t("desktop:installTheNewestQooqiReleaseWhichMayAlreadyContain"),
            decision: "install-update",
          });
        }
        if (releaseUrl !== null) {
          choices.push({
            label: t("desktop:downloadLatestRelease"),
            detail: t("desktop:inABrowser", {
              value0: t(
                canInstallUpdate
                  ? "desktop:downloadThatRelease"
                  : "desktop:downloadTheLatestQooqiRelease",
              ),
            }),
            decision: "open-release-page",
          });
        }
        choices.push({
          label: t("desktop:quit3"),
          detail: t("desktop:quitWithoutOpeningTheDatabase"),
          decision: "quit",
        });

        const options = formatRecoveryOptionList(choices.map((choice) => choice.detail));
        const result = await dialog.showMessageBox({
          type: previousFailure === null ? "warning" : "error",
          title:
            previousFailure === null
              ? t("desktop:qooqiNeedsToRecoverItsDatabase")
              : restoreFailed
                ? t("desktop:migrationRecoveryFailed")
                : t("desktop:qooqiCouldNotUpdateItself"),
          message:
            previousFailure === null
              ? t("desktop:qooqiStoppedADatabaseMigrationBeforeItCouldFinish")
              : restoreFailed
                ? t("desktop:theSavedDatabaseBackupCouldNotBeRestored")
                : t("desktop:theNewestQooqiReleaseCouldNotBeInstalled"),
          detail: t("desktop:youCanNoProviderOrChatProcessWillStart", {
            value0: previousFailure === null ? "" : `${previousFailure.message}\n\n`,
            value1: options,
          }),
          buttons: choices.map((choice) => choice.label),
          defaultId: 0,
          cancelId: choices.length - 1,
          noLink: true,
        });
        return choices[result.response]?.decision ?? "quit";
      },
      installUpdate: deps.installLatestUpdateForMigrationRecovery,
      openReleasePage: () => {
        const releaseUrl = deps.getUpdateState().releaseUrl;
        if (releaseUrl !== null) void shell.openExternal(releaseUrl);
      },
      restore: () =>
        restoreDesktopMigrationBackup({
          executablePath: process.execPath,
          nodeArgs: backendNodeArgs(),
          paths,
          cwd: resolveBackendCwd(config.rootDir),
          env: process.env,
        }),
      requestRestart: () => app.relaunch(),
      requestQuit: (reason) => requestGracefulAppQuit(reason),
      formatError: formatErrorMessage,
      log: deps.writeDesktopLogHeader,
    });
    if (outcome === "continue") {
      runtime.desktopStartupBlockedForDatabaseRestore = false;
    }
    return outcome;
  }

  function handleFatalStartupError(stage: string, error: unknown): void {
    const message = formatErrorMessage(error);
    const detail =
      error instanceof Error && typeof error.stack === "string" ? `\n${error.stack}` : "";
    deps.writeDesktopLogHeader(`fatal startup error stage=${stage} message=${message}`);
    console.error(`[desktop] fatal startup error (${stage})`, error);
    if (!runtime.isQuitting) {
      runtime.isQuitting = true;
      dialog.showErrorBox(
        t("desktop:qooqiFailedToStart"),
        t("desktop:stage", {
          value0: stage,
          value1: message,
          value2: detail,
        }),
      );
    }
    requestGracefulAppQuit(`fatal startup (${stage})`);
  }

  function backendEnv(): NodeJS.ProcessEnv {
    const servedStaticRoot = deps.resolveServedStaticRoot();
    const migrationSourceDigest = embeddedDesktopMigrationRuntimeSourceDigest();
    const migrationDivergenceConsent = migrationConsentHandoff.take();
    const stableAccountUrl =
      app.isPackaged && !config.isSourceDesktopBuild && config.desktopFlavor === "production"
        ? config.stableAccountUrl
        : "";
    const userAccountUrl = process.env.QOOQI_ACCOUNT_URL?.trim();
    const accountUrl =
      userAccountUrl || stableAccountUrl || config.desktopIdentity.defaultAccountUrl;
    const accountIssuer = userAccountUrl
      ? process.env.QOOQI_ACCOUNT_ISSUER?.trim()
      : stableAccountUrl
        ? config.stableAccountIssuer
        : undefined;
    const cuaHostEndpoint = deps.getCuaHostEndpoint();
    const hasPipeServer = deps.hasBrowserHostPipeServer();
    const env: NodeJS.ProcessEnv = {
      ...resolveBrowserHostPipeBackendEnv(
        process.env,
        hasPipeServer ? QOOQI_BROWSER_HOST_PIPE_PATH : null,
        hasPipeServer ? config.desktopBrowserHostCapabilityFd : null,
      ),
      ...(servedStaticRoot?.snapshotted ? { QOOQI_STATIC_DIR: servedStaticRoot.dir } : {}),
      ...(app.isPackaged
        ? { [DEVICE_HELPER_SOURCE_DIR_ENV]: Path.join(process.resourcesPath, "device-helper") }
        : {}),
      ...(migrationSourceDigest
        ? { [MIGRATION_RUNTIME_SOURCE_DIGEST_ENV]: migrationSourceDigest }
        : {}),
      ...(migrationDivergenceConsent
        ? { [MIGRATION_DIVERGENCE_CONSENT_ENV]: migrationDivergenceConsent }
        : {}),
      ...(cuaHostEndpoint ? { [CUA_HOST_SOCKET_ENV]: cuaHostEndpoint } : {}),
      [QOOQI_DESKTOP_BUNDLE_ID_ENV]: config.desktopIdentity.bundleId,
      QOOQI_MODE: "desktop",
      QOOQI_NO_BROWSER: "1",
      QOOQI_PORT: String(runtime.backendPort),
      QOOQI_HOME: config.baseDir,
      QOOQI_AUTH_TOKEN: runtime.backendAuthToken,
      QOOQI_DESKTOP_SHUTDOWN_TOKEN: config.desktopBackendShutdownToken,
      ...(accountUrl ? { QOOQI_ACCOUNT_URL: accountUrl } : {}),
      // Always set: an inherited issuer must never alias an address it was not given for.
      QOOQI_ACCOUNT_ISSUER: (accountUrl && accountIssuer) || "",
      ...(stableAccountUrl && process.env.QOOQI_REMOTE_CONNECTIONS === undefined
        ? { QOOQI_REMOTE_CONNECTIONS: "1" }
        : {}),
      ...(app.isPackaged
        ? {
            QOOQI_CLOUDFLARED_PATH: Path.join(
              process.resourcesPath,
              "cloudflared",
              process.platform === "win32" ? "cloudflared.exe" : "cloudflared",
            ),
          }
        : process.env.QOOQI_CLOUDFLARED_PATH
          ? { QOOQI_CLOUDFLARED_PATH: process.env.QOOQI_CLOUDFLARED_PATH }
          : {}),
    };
    // The backend's ~1s login-shell probe delays its listening; set the marker both ways so an inherited one never skips a needed probe.
    return applyShellEnvironmentHydrationMarker(env, config.shellEnvironmentSync.pathHydrated);
  }

  function backendFailureDialogDetail(reason: string): string {
    const summary = summarizeBackendFailureOutput(lastBackendFailureDetail ?? "");
    const cause = summary.length > 0 ? summary : reason;
    return [
      cause,
      t("desktop:qooqiPausedAutomaticRestartsSoAFailingBackendCan"),
      t("desktop:logFile", { value0: Path.join(config.logDir, config.backendLogFileName) }),
    ].join("\n\n");
  }

  function presentBackendStartupGiveUp(reason: string): void {
    if (runtime.isQuitting || backendLifecycleDialogInFlight) return;

    const detail = backendFailureDialogDetail(reason);
    const task = (async () => {
      for (;;) {
        const result = await dialog.showMessageBox({
          type: "error",
          title: t("desktop:qooqiSBackendDidnTStart"),
          message: t("desktop:qooqiSBackendFailedToStartTimesInA", {
            value0: BACKEND_MAX_CONSECUTIVE_START_FAILURES,
          }),
          detail,
          buttons: [t("desktop:profile_tryAgain"), t("desktop:openLogs"), t("desktop:quit3")],
          defaultId: 0,
          cancelId: 2,
          noLink: true,
        });

        if (result.response === 1) {
          await openDesktopLogDirectory(config.logDir);
          continue;
        }

        if (result.response === 0) {
          backendLifecycleDialogInFlight = null;
          await restartBackendAfterCrash("manual retry after backend startup failure", "lifecycle");
          return;
        }

        requestGracefulAppQuit("backend failed to start");
        return;
      }
    })().finally(() => {
      if (backendLifecycleDialogInFlight === task) {
        backendLifecycleDialogInFlight = null;
      }
    });
    backendLifecycleDialogInFlight = task;
  }

  function schemaTooNewRestoreDetail(
    block: MigrationSchemaTooNewStartupBlock,
    restoreCandidate: ReturnType<typeof resolveDesktopMigrationRestoreCandidate>,
  ): string {
    if (restoreCandidate) {
      return t("desktop:qooqiVerifiedTheExactPreMigrationBackupAtIts", {
        value0: restoreCandidate.backupPath,
        value1: restoreCandidate.backupMigrationId,
      });
    }

    if (block.recovery.kind === "restore-available") {
      return t("desktop:theRecordedBackupDoesNotMatchThisDesktopDatabase");
    }

    switch (block.recovery.reason) {
      case "missing-provenance":
        return t("desktop:noCompletedMigrationBackupRecordExistsForThisDatabase");
      case "invalid-provenance":
        return t("desktop:theCompletedMigrationBackupRecordDoesNotDescribeThis");
      case "invalid-backup":
        return t("desktop:theExactRecordedBackupIsMissingUnreadableOrFailed");
      case "incompatible-backup":
        return t("desktop:theExactRecordedBackupHasASchemaOrMigration");
    }
  }

  async function handleDesktopSchemaTooNewRecovery(
    block: MigrationSchemaTooNewStartupBlock,
    diagnosticId: string | null = null,
  ): Promise<void> {
    const paths = desktopMigrationRecoveryPaths();
    const restoreCandidate = resolveDesktopMigrationRestoreCandidate(paths, block);
    runtime.desktopStartupBlockedForDatabaseRestore = true;

    await recoverDesktopMigrationIfRequired({
      requiresRecovery: () => true,
      markerRemains: () =>
        restoreCandidate === null ||
        !hasVerifiedDesktopMigrationRestore(paths, restoreCandidate.backupPath),
      choose: async ({ previousFailure }) => {
        await deps.ensureAutoUpdaterConfigured();
        const restoreFailed = previousFailure?.attempt === "restore";
        if (previousFailure !== null) {
          config.productAnalytics.trackReliability({ code: "migration.recovery_failed" });
        }
        const canInstallUpdate = deps.canInstallUpdateFromRecovery();
        const releaseUrl = deps.getUpdateState().releaseUrl;
        const choices: Array<{
          readonly label: string;
          readonly decision: DesktopMigrationRecoveryDecision;
        }> = [];

        if (restoreCandidate) {
          choices.push({
            label: restoreFailed
              ? t("desktop:tryRestoreAgain")
              : t("desktop:restoreBackupAndRestart"),
            decision: "restore",
          });
        }
        if (canInstallUpdate) {
          choices.push({ label: t("desktop:updateQooqiAndRestart"), decision: "install-update" });
        }
        if (releaseUrl !== null) {
          choices.push({
            label: t("desktop:downloadLatestRelease"),
            decision: "open-release-page",
          });
        }
        choices.push(
          { label: t("desktop:openLogs"), decision: "open-logs" },
          { label: t("desktop:quit3"), decision: "quit" },
        );

        const result = await showDiagnosticStartupDialog(
          {
            type: previousFailure === null ? "warning" : "error",
            title:
              previousFailure === null
                ? t("desktop:thisDatabaseIsNewerThanQooqi")
                : restoreFailed
                  ? t("desktop:databaseRestoreFailed")
                  : t("desktop:qooqiCouldNotUpdateItself"),
            message:
              previousFailure === null
                ? t("desktop:databaseMigrationIsNewerThanThisBuildSupports", {
                    value0: block.databaseMigrationId,
                    value1: block.latestSupportedMigrationId,
                  })
                : restoreFailed
                  ? t("desktop:theVerifiedDatabaseBackupCouldNotBeRestored")
                  : t("desktop:theNewestQooqiReleaseCouldNotBeInstalled"),
            detail: t("desktop:theBackendAndProviderProcessesWillRemainStoppedUntil", {
              value0: previousFailure === null ? "" : `${previousFailure.message}\n\n`,
              value1: schemaTooNewRestoreDetail(block, restoreCandidate),
            }),
            buttons: choices.map((choice) => choice.label),
            defaultId: 0,
            cancelId: choices.length - 1,
            noLink: true,
          },
          diagnosticId,
          config.betaDiagnostics,
        );
        return choices[result.response]?.decision ?? "quit";
      },
      installUpdate: deps.installLatestUpdateForMigrationRecovery,
      openReleasePage: () => {
        const releaseUrl = deps.getUpdateState().releaseUrl;
        if (releaseUrl !== null) void shell.openExternal(releaseUrl);
      },
      openLogs: () => openDesktopLogDirectory(config.logDir),
      restore: async () => {
        if (!restoreCandidate) {
          throw new Error("No exact compatible migration backup is available.");
        }
        await restoreDesktopMigrationBackup({
          executablePath: process.execPath,
          nodeArgs: backendNodeArgs(),
          paths,
          cwd: resolveBackendCwd(config.rootDir),
          env: sanitizeChildProcessEnv(process.env),
          expectedBackupPath: restoreCandidate.backupPath,
          expectedProvenancePath: restoreCandidate.provenancePath,
          verifyRestore: () =>
            hasVerifiedDesktopMigrationRestore(paths, restoreCandidate.backupPath),
          restoreVerificationFailure:
            "Migration restore completed without exact completed-provenance verification.",
        });
      },
      requestRestart: () => app.relaunch(),
      requestQuit: (reason) => requestGracefulAppQuit(reason),
      formatError: formatErrorMessage,
      log: deps.writeDesktopLogHeader,
    });
  }

  function handleBackendStartupBlock(block: BackendStartupBlock): void {
    if (runtime.isQuitting || backendLifecycleDialogInFlight) return;
    if (block.kind.startsWith("migration-")) {
      config.productAnalytics.trackReliability({ code: "migration.startup_blocked" });
    }

    const diagnosticId =
      config.betaDiagnostics?.trackIssue("main", {
        code: `startup.${block.kind}`,
        ...(block.kind === "database-locked"
          ? { reason: block.ownerPid === null ? "unknown-owner" : "live-owner" }
          : {}),
      }) ?? null;
    const showBlockDialog = (options: MessageBoxOptions) =>
      showDiagnosticStartupDialog(options, diagnosticId, config.betaDiagnostics);
    const task = (async () => {
      await app.whenReady();
      deps.startDesktopShellSetup();
      if (block.kind === "migration-schema-too-new") {
        await handleDesktopSchemaTooNewRecovery(block.block, diagnosticId);
        return;
      }

      if (block.kind === "migration-startup-block-invalid") {
        runtime.desktopStartupBlockedForDatabaseRestore = true;
        await recoverDesktopMigrationIfRequired({
          requiresRecovery: () => true,
          markerRemains: () => true,
          choose: async ({ previousFailure }) => {
            await deps.ensureAutoUpdaterConfigured();
            const releaseUrl = deps.getUpdateState().releaseUrl;
            const choices = invalidMigrationStartupRecoveryChoices({
              canInstallUpdate: deps.canInstallUpdateFromRecovery(),
              canOpenReleasePage: releaseUrl !== null,
            });
            const result = await showBlockDialog({
              type: "error",
              title:
                previousFailure === null
                  ? t("desktop:qooqiCouldNotVerifyMigrationRecovery")
                  : t("desktop:qooqiCouldNotUpdateItself"),
              message:
                previousFailure === null
                  ? t("desktop:theBackendStoppedForDatabaseSafetyButItsRecovery")
                  : t("desktop:theNewestQooqiReleaseCouldNotBeInstalled"),
              detail: t("desktop:qooqiWillKeepTheBackendAndProviderProcessesStopped", {
                value0: previousFailure === null ? "" : `${previousFailure.message}\n\n`,
              }),
              buttons: choices.map((choice) =>
                t(
                  {
                    restore: "desktop:restoreBackupAndRestart",
                    "install-update": "desktop:updateQooqiAndRestart",
                    "open-release-page": "desktop:downloadLatestRelease",
                    "open-logs": "desktop:openLogs",
                    quit: "desktop:quit3",
                  }[choice.decision],
                ),
              ),
              defaultId: 0,
              cancelId: choices.length - 1,
              noLink: true,
            });
            return choices[result.response]?.decision ?? "quit";
          },
          installUpdate: deps.installLatestUpdateForMigrationRecovery,
          openReleasePage: () => {
            const releaseUrl = deps.getUpdateState().releaseUrl;
            if (releaseUrl !== null) void shell.openExternal(releaseUrl);
          },
          openLogs: () => openDesktopLogDirectory(config.logDir),
          restore: async () => {
            throw new Error("Invalid migration recovery details cannot authorize a restore.");
          },
          requestRestart: () => undefined,
          requestQuit: (reason) => requestGracefulAppQuit(reason),
          formatError: formatErrorMessage,
          log: deps.writeDesktopLogHeader,
        });
        return;
      }

      if (block.kind === "migration-divergence-consent-required") {
        const challenge = block.challenge;
        const result = await showBlockDialog({
          type: "warning",
          title: t("desktop:qooqiFoundADifferentDatabaseMigrationHistory"),
          message: t("desktop:migrationDoesNotMatchThisBuild", {
            value0: challenge.firstDivergedId,
          }),
          detail: t("desktop:theDatabaseRecordsWhileThisBuildExpectsContinuingWill", {
            value0: challenge.recordedName,
            value1: challenge.expectedName,
            value2: challenge.backupDirectory,
            value3: challenge.firstDivergedId,
            value4: challenge.targetVersion,
          }),
          buttons: [t("desktop:backUpAndContinue"), t("desktop:quit3")],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
        });
        if (result.response === 0) {
          migrationConsentHandoff.approve(challenge.consentToken);
          backendLifecycleDialogInFlight = null;
          await restartBackendAfterCrash("approved migration lineage repair", "lifecycle");
        } else {
          requestGracefulAppQuit("migration lineage repair declined");
        }
        return;
      }

      if (block.kind === "migration-runtime-identity-mismatch") {
        await showBlockDialog({
          type: "error",
          title: t("desktop:qooqiSServerBuildDoesNotMatch"),
          message: t("desktop:theDesktopAndServerMigrationCodeCameFromDifferent"),
          detail: app.isPackaged
            ? t("desktop:updateOrReinstallQooqiBeforeStartingItAgainThe")
            : t("desktop:rebuildWithBunRunBuildDesktopBeforeStartingQooqi2"),
          buttons: [t("desktop:quit3")],
          defaultId: 0,
          noLink: true,
        });
        requestGracefulAppQuit("migration bundle identity mismatch");
        return;
      }

      if (block.kind === "migration-backup-space") {
        for (;;) {
          const result = await showBlockDialog({
            type: "warning",
            title: t("desktop:notEnoughDiskSpaceToUpdateQooqi"),
            message: t("desktop:qooqiNeedsToBackUpItsDatabaseBeforeUpgradingIt"),
            detail: t("desktop:aboutIsNeededInButOnlyIsFreeFreeUpDiskSpaceThenTryAgain", {
              value0: formatBytes(block.block.requiredBytes),
              value1: block.block.backupDirectory,
              value2: formatBytes(block.block.availableBytes),
            }),
            buttons: [t("desktop:profile_tryAgain"), t("desktop:openLogs"), t("desktop:quit3")],
            defaultId: 0,
            cancelId: 2,
            noLink: true,
          });
          if (result.response === 1) {
            await openDesktopLogDirectory(config.logDir);
            continue;
          }
          if (result.response === 0) {
            backendLifecycleDialogInFlight = null;
            await restartBackendAfterCrash("migration backup space retry", "lifecycle");
          } else {
            requestGracefulAppQuit("migration backup space");
          }
          return;
        }
      }

      if (block.kind === "migration-recovery-required") {
        const result = await showBlockDialog({
          type: "warning",
          title: t("desktop:qooqiNeedsToRecoverItsDatabase"),
          message: t("desktop:aDatabaseMigrationDidNotFinishSafely"),
          detail: t("desktop:restartQooqiToOpenTheVerifiedBackupRecoveryFlow"),
          buttons: [t("desktop:restartAndRecover"), t("desktop:quit3")],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
        });
        if (result.response === 0) {
          app.relaunch();
          requestGracefulAppQuit("migration recovery required");
        } else {
          requestGracefulAppQuit("migration recovery declined");
        }
        return;
      }

      const processDetail =
        block.ownerPid === null
          ? t("desktop:qooqiCouldNotVerifyTheDatabaseLockTheLock")
          : t("desktop:anotherQooqiServerProcessIsAlreadyUsingThisDatabase", {
              value0: block.ownerPid,
            });
      for (;;) {
        const result = await showBlockDialog({
          type: "warning",
          title:
            block.ownerPid === null
              ? t("desktop:qooqiCouldNotVerifyDatabaseOwnership")
              : t("desktop:qooqiIsAlreadyRunningElsewhere"),
          message:
            block.ownerPid === null
              ? t("desktop:qooqiCouldNotSafelyOpenYourLocalData")
              : t("desktop:yourLocalQooqiDataIsInUseByAnother"),
          detail: t("desktop:closeAnyOtherQooqiAppOrDevelopmentServerUsing", {
            value0: processDetail,
            value1: Path.join(config.logDir, config.backendLogFileName),
          }),
          buttons: [t("desktop:profile_tryAgain"), t("desktop:openLogs"), t("desktop:quit3")],
          defaultId: 0,
          cancelId: 2,
          noLink: true,
        });
        if (result.response === 1) {
          await openDesktopLogDirectory(config.logDir);
          continue;
        }
        if (result.response === 0) {
          backendLifecycleDialogInFlight = null;
          await restartBackendAfterCrash("database lifecycle lock retry", "lifecycle");
        } else {
          requestGracefulAppQuit("database lifecycle lock");
        }
        return;
      }
    })().finally(() => {
      if (backendLifecycleDialogInFlight === task) {
        backendLifecycleDialogInFlight = null;
      }
    });
    backendLifecycleDialogInFlight = task;
  }

  async function runMidSessionMigrationRecovery(reason: string): Promise<void> {
    const outcome = await handleDesktopMigrationRecovery();
    if (outcome !== "continue") return;

    await restartBackendAfterCrash(reason);
  }

  function scheduleBackendRestart(reason: string): void {
    const response = backendSupervision.respondToStartFailure({
      quitting: runtime.isQuitting,
      restartPending: restartTimer !== null,
      migrationRecoveryMarkerPresent: isDesktopMigrationRecoveryPending(),
    });

    switch (response.kind) {
      case "ignore":
        return;
      case "recover-migration":
        deps.writeDesktopLogHeader(
          `migration recovery marker detected after backend failure reason=${sanitizeLogValue(reason)}`,
        );
        safeConsoleError(
          `[desktop] backend failed with a pending migration recovery (${reason}); opening recovery`,
        );
        void runMidSessionMigrationRecovery(reason);
        return;
      case "give-up":
        deps.writeDesktopLogHeader(
          `backend supervision gave up failures=${response.failures} reason=${sanitizeLogValue(reason)}`,
        );
        safeConsoleError(
          `[desktop] backend failed to start ${response.failures} times in a row (${reason}); no further restarts will be attempted`,
        );
        presentBackendStartupGiveUp(reason);
        return;
      case "retry":
        safeConsoleError(
          `[desktop] backend exited unexpectedly (${reason}); restarting in ${response.delayMs}ms (attempt ${response.attempt}/${BACKEND_MAX_CONSECUTIVE_START_FAILURES})`,
        );
        restartTimer = setTimeout(() => {
          restartTimer = null;
          void restartBackendAfterCrash(reason);
        }, response.delayMs);
        return;
    }
  }

  async function restartBackendAfterCrash(
    reason: string,
    trigger: BackendStartTrigger = "crash-restart",
  ): Promise<void> {
    if (runtime.isQuitting || runtime.backendProcess) {
      return;
    }

    if (trigger === "lifecycle") {
      backendSupervision.reset();
    }

    cancelBackendReadinessWait();
    runtime.backendInitialWindowOpenInFlight = null;
    try {
      if (runtime.backendPort === 0) await reserveBackendEndpoint("backend restart");
    } catch (error) {
      scheduleBackendRestart(
        `failed to reserve restart port after ${reason}: ${formatErrorMessage(error)}`,
      );
      return;
    }

    startBackend(trigger);
    ensureInitialBackendWindowOpen(runtime.backendHttpUrl);
  }

  function maybeTrackInstalled(): void {
    if (
      !config.betaDiagnostics ||
      installedEventEmitted ||
      !config.betaDiagnostics.hasInstallPending()
    ) {
      return;
    }
    installedEventEmitted = true;
    config.trackBetaDiagnostics("beta.installed", { kind: "beta", outcome: "fresh" });
    config.betaDiagnostics.clearInstallPending();
  }

  function startBackend(trigger: BackendStartTrigger = "lifecycle"): void {
    if (runtime.isQuitting || runtime.backendProcess) return;
    if (runtime.desktopStartupBlockedForDatabaseRestore) {
      deps.writeDesktopLogHeader("backend start suppressed while migration recovery is pending");
      return;
    }

    if (trigger === "lifecycle") {
      backendSupervision.reset();
    }

    const backendEntry = resolveBackendEntry(config.rootDir);
    if (!FS.existsSync(backendEntry)) {
      scheduleBackendRestart(`missing server entry at ${backendEntry}`);
      return;
    }

    const child = ChildProcess.spawn(process.execPath, [...backendNodeArgs(), backendEntry], {
      cwd: resolveBackendCwd(config.rootDir),
      // In Electron main, process.execPath is the Electron binary; run the child in Node mode so it is not a GUI app instance.
      env: deps.buildBackendSpawnEnv({
        baseEnv: backendEnv(),
        compileCacheEnv: backendCompileCacheEnv(
          process.env,
          backendCompileCacheDir(config.stateDir),
        ),
        backendEntry,
        desktopUpdateIpcEnabled: supportsDesktopUpdateControl(app.isPackaged, process.platform)
          ? "1"
          : "0",
      }),
      // The fourth pipe carries the browser-host capability and must never be inherited; stdin stays open so EOF lets the backend clean up.
      stdio: ["pipe", "pipe", "pipe", "pipe", "ipc"],
    });
    const capabilityPipe = child.stdio[config.desktopBrowserHostCapabilityFd];
    if (capabilityPipe && "end" in capabilityPipe) {
      capabilityPipe.on("error", (error) => {
        if (!isBrokenPipeError(error)) {
          safeConsoleError("[desktop] failed to deliver browser host capability", error);
        }
      });
      capabilityPipe.end(config.desktopBrowserHostCapability);
    } else {
      child.kill();
      scheduleBackendRestart("browser host capability pipe was unavailable");
      return;
    }
    const listeningDetector = new ServerListeningDetector();
    const startupBlockDetector = new BackendStartupBlockDetector();
    const outputTailDetector = new BackendOutputTailDetector();
    backendListeningDetector = listeningDetector;
    runtime.backendProcess = child;
    child.on("message", (message: unknown) => {
      if (
        runtime.backendProcess === child &&
        message !== null &&
        typeof message === "object" &&
        (message as { readonly type?: unknown }).type === "qooqi:server:startup-ready"
      ) {
        listeningDetector.markReady();
      }
    });
    let backendReachedReadiness = false;
    attachBackendReliability(child, {
      report: (issue) => config.productAnalytics.trackReliability(issue),
    });
    attachDesktopUpdateControl(child, {
      isPackaged: app.isPackaged,
      platform: process.platform,
      isCurrentChild: () => runtime.backendProcess === child && !runtime.isQuitting,
      supported: () => deps.isUpdaterConfigured(),
      getState: () => deps.getUpdateState(),
      getInstallBlockedReason: deps.getUpdaterInstallBlockedReason,
      check: () => deps.checkForUpdates("remote"),
      download: deps.downloadAvailableUpdate,
      install: () => deps.installDownloadedUpdate("backend"),
    });
    deps.resumeCuaHost();
    const backendBaseUrl = runtime.backendHttpUrl;
    let backendSessionClosed = false;
    const closeBackendSession = (details: string) => {
      if (backendSessionClosed) return;
      backendSessionClosed = true;
      deps.writeBackendSessionBoundary("END", details);
    };
    deps.writeBackendSessionBoundary(
      "START",
      `pid=${child.pid ?? "unknown"} port=${runtime.backendPort} cwd=${resolveBackendCwd(config.rootDir)}`,
    );
    const backendLogWrite = deps.getBackendLogWriter();
    const backendOutputCapture = captureBackendProcessOutput({
      stdout: child.stdout,
      stderr: child.stderr,
      ...(backendLogWrite ? { writeLog: backendLogWrite } : {}),
      writeStdout: (chunk) => {
        process.stdout.write(chunk);
      },
      writeStderr: (chunk) => {
        process.stderr.write(chunk);
      },
      detectors: [listeningDetector, startupBlockDetector, outputTailDetector],
    });

    const startupHealthMonitor = monitorBackendStartupHealth({
      waitUntilReady: async (signal) => {
        await Promise.race([
          listeningDetector.promise.catch(() => undefined),
          new Promise<void>((resolve) => {
            const onAbort = () => {
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(() => {
              signal.removeEventListener("abort", onAbort);
              resolve();
            }, 300);
            signal.addEventListener("abort", onAbort, { once: true });
          }),
        ]);
        if (signal.aborted) {
          throw new BackendReadinessAbortedError();
        }
        await waitForHttpReady(backendBaseUrl, {
          path: "/health",
          intervalMs: 25,
          timeoutMs: null,
          fetchImpl: loopbackHttpFetch,
          signal,
          isReady: isBackendStartupReadyResponse,
        });
      },
      isCurrent: () => runtime.backendProcess === child,
      onReady: () => {
        backendReachedReadiness = true;
        backendSupervision.recordReadiness();
        startupBlockDetector.freeze();
        maybeTrackInstalled();
      },
    });

    child.on("error", (error) => {
      if (!runtime.isQuitting)
        config.productAnalytics.trackReliability({ code: "backend.spawn_failed" });
      startupHealthMonitor.abort();
      if (backendListeningDetector === listeningDetector) {
        listeningDetector.fail(error);
        backendListeningDetector = null;
      }
      if (runtime.backendProcess === child) {
        runtime.backendProcess = null;
      }
      closeBackendSession(`pid=${child.pid ?? "unknown"} error=${error.message}`);
      lastBackendFailureDetail = error.message;
      scheduleBackendRestart(error.message);
    });

    child.on("exit", (code, signal) => {
      startupHealthMonitor.abort();
      // Output can drain after a failed stop has restored the app's running state.
      const expectedExit = runtime.isQuitting;
      if (backendListeningDetector === listeningDetector) {
        listeningDetector.fail(
          new Error(
            `backend exited before logging readiness (code=${code ?? "null"} signal=${signal ?? "null"})`,
          ),
        );
        backendListeningDetector = null;
      }
      if (runtime.backendProcess === child) {
        runtime.backendProcess = null;
      }
      void backendOutputCapture.drained.then(() => {
        closeBackendSession(
          `pid=${child.pid ?? "unknown"} code=${code ?? "null"} signal=${signal ?? "null"}`,
        );
        if (runtime.isQuitting) return;
        const startupBlock = startupBlockDetector.read();
        if (startupBlock) {
          handleBackendStartupBlock(startupBlock);
          return;
        }
        const reason = `code=${code ?? "null"} signal=${signal ?? "null"}`;
        lastBackendFailureDetail = outputTailDetector.read();
        if (!expectedExit) {
          config.productAnalytics.track({ event: "app.crash", outcome: "failed" });
          config.productAnalytics.trackReliability({
            code: backendReachedReadiness
              ? "backend.exit_after_ready"
              : "backend.exit_before_ready",
          });
          config.trackBetaDiagnostics("app.child-process-crash", {
            kind: "crash",
            processType: "backend",
            reason,
          });
        }
        scheduleBackendRestart(reason);
      });
    });
  }

  return {
    reserveBackendEndpoint,
    ensureInitialBackendWindowOpen,
    runBrowserSessionOperation,
    stopBackendAndWaitForExit,
    requestGracefulAppQuit,
    isMainRendererIpc,
    confirmRunningChatsThenQuit,
    repeatPendingQuitQuestion,
    requireCurrentDesktopMigrationBundle,
    isDesktopMigrationRecoveryPending,
    handleDesktopMigrationRecovery,
    handleFatalStartupError,
    startBackend,
  };
}
