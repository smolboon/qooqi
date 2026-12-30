import * as Path from "node:path";

import type { DesktopAudioInputDevice, DesktopAudioLevelStatus } from "@qooqi/contracts";
import { AUDIO_TRAIL_BETA_FEATURE, isBetaFeatureEnabled } from "@qooqi/shared/betaFeatures";
import { COMPUTER_PERMISSION_KINDS } from "@qooqi/shared/computerGrants";
import { RotatingFileSink } from "@qooqi/shared/logging";
import { MODEL_SCREEN_IMAGE_MAX_DIMENSION } from "@qooqi/shared/modelImageBudget";
import { app, globalShortcut, nativeImage, powerMonitor } from "electron";

import {
  normalizeAgentCursorStylePreference,
  readAgentCursorPreference,
  writeAgentCursorPreference,
} from "./agentCursorPreference";
import {
  AudioLevelMonitor,
  listAudioInputDevices,
  MAX_MICROPHONE_ID_LENGTH,
} from "./audioLevelMonitor";
import { BrowserHostPipeServer, QOOQI_BROWSER_HOST_PIPE_PATH } from "./browserUsePipeServer";
import { notifyBackendComputerEmergencyStop } from "./computerEmergencyStopNotice";
import { registerComputerDesktopLifecycle } from "./computerDesktopLifecycle";
import { ComputerFrameTap } from "./computerFrameTap";
import { ComputerShield } from "./computerShield";
import { CuaDriverHost } from "./cuaDriverHost";
import { EscapeKillSwitchMonitor } from "./escapeKillSwitchMonitor";
import { sliceTightUint8Array } from "./ipcWireCodec";
import { createLinuxCuaDriverHost } from "./linuxCuaDriverHost";
import { LinuxEscapeKillSwitchMonitor, linuxEscapeSession } from "./linuxEscapeKillSwitchMonitor";
import {
  type DesktopRuntimeState,
  formatErrorMessage,
  IPC,
  logScope,
  logTimestamp,
  resolveAppRoot,
  resolveAppSnapHelperPath,
  safeConsoleError,
  sanitizeLogValue,
} from "./mainRuntimeState";

const LOG_FILE_MAX_BYTES = 10 * 1024 * 1024;
const LOG_FILE_MAX_FILES = 10;
const BROWSER_PERF_SAMPLE_INTERVAL_MS = 5_000;
const QOOQI_BROWSER_LABEL = "Qooqi browser";
const browserPerfLoggingEnabled = process.env.QOOQI_BROWSER_PERF === "1";

export interface CuaAndLoggingDeps {
  readonly readScreenLocked: () => (() => boolean | null) | undefined;
  readonly initializeDesktopAppSnap: () => void;
  readonly onBeforeDisposePipeServer: () => void;
}

export function createCuaAndLogging(runtime: DesktopRuntimeState, deps: CuaAndLoggingDeps) {
  const { config } = runtime;

  let desktopLogSink: RotatingFileSink | null = null;
  let backendLogSink: RotatingFileSink | null = null;
  let restoreStdIoCapture: (() => void) | null = null;
  let browserPerfInterval: ReturnType<typeof setInterval> | null = null;
  let browserHostPipeServer: BrowserHostPipeServer | null = null;

  let cuaDriverHost: CuaDriverHost | undefined;
  let disposeComputerDesktopLifecycle: (() => void) | undefined;
  let cuaHostEndpoint: string | undefined;
  let escapeKillSwitchMonitor: EscapeKillSwitchMonitor | undefined;
  let audioLevelMonitor: AudioLevelMonitor | undefined;
  const audioLevelSubscribers = new Map<
    number,
    { readonly contents: Electron.WebContents; readonly release: () => void }
  >();
  let linuxEscapeKillSwitchMonitor: LinuxEscapeKillSwitchMonitor | undefined;
  let computerFrameTap: ComputerFrameTap | undefined;
  const computerPreviewSubscribers = new Map<number, () => void>();

  function writeDesktopLogHeader(message: string): void {
    if (!desktopLogSink) return;
    desktopLogSink.write(
      `[${logTimestamp()}] [${logScope(config.appRunId, "desktop")}] ${message}\n`,
    );
  }

  function writeBackendSessionBoundary(phase: "START" | "END", details: string): void {
    if (!backendLogSink) return;
    const normalizedDetails = sanitizeLogValue(details);
    backendLogSink.write(
      `[${logTimestamp()}] ---- APP SESSION ${phase} run=${config.appRunId} ${normalizedDetails} ----\n`,
    );
  }

  function writeDesktopStreamChunk(
    streamName: "stdout" | "stderr",
    chunk: unknown,
    encoding: BufferEncoding | undefined,
  ): void {
    if (!desktopLogSink) return;
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(String(chunk), typeof chunk === "string" ? encoding : undefined);
    const prefix = Buffer.from(
      `[${logTimestamp()}] [${logScope(config.appRunId, streamName)}] `,
      "utf8",
    );
    const needsNewline = buffer.length === 0 || buffer[buffer.length - 1] !== 0x0a;
    desktopLogSink.write(
      needsNewline
        ? Buffer.concat([prefix, buffer, Buffer.from("\n")])
        : Buffer.concat([prefix, buffer]),
    );
  }

  function installStdIoCapture(): void {
    if (!app.isPackaged || desktopLogSink === null || restoreStdIoCapture !== null) {
      return;
    }

    const originalStdoutWrite = process.stdout.write.bind(process.stdout);
    const originalStderrWrite = process.stderr.write.bind(process.stderr);

    const patchWrite =
      (streamName: "stdout" | "stderr", originalWrite: typeof process.stdout.write) =>
      (
        chunk: string | Uint8Array,
        encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
        callback?: (error?: Error | null) => void,
      ): boolean => {
        const encoding = typeof encodingOrCallback === "string" ? encodingOrCallback : undefined;
        writeDesktopStreamChunk(streamName, chunk, encoding);
        if (typeof encodingOrCallback === "function") {
          return originalWrite(chunk, encodingOrCallback);
        }
        if (callback !== undefined) {
          return originalWrite(chunk, encoding, callback);
        }
        if (encoding !== undefined) {
          return originalWrite(chunk, encoding);
        }
        return originalWrite(chunk);
      };

    process.stdout.write = patchWrite("stdout", originalStdoutWrite);
    process.stderr.write = patchWrite("stderr", originalStderrWrite);

    restoreStdIoCapture = () => {
      process.stdout.write = originalStdoutWrite;
      process.stderr.write = originalStderrWrite;
      restoreStdIoCapture = null;
    };
  }

  function initializePackagedLogging(): void {
    if (!app.isPackaged) return;
    try {
      desktopLogSink = new RotatingFileSink({
        filePath: Path.join(config.logDir, config.desktopLogFileName),
        maxBytes: LOG_FILE_MAX_BYTES,
        maxFiles: LOG_FILE_MAX_FILES,
        keepFileOpen: true,
      });
      backendLogSink = new RotatingFileSink({
        filePath: Path.join(config.logDir, config.backendLogFileName),
        maxBytes: LOG_FILE_MAX_BYTES,
        maxFiles: LOG_FILE_MAX_FILES,
        keepFileOpen: true,
      });
      installStdIoCapture();
      writeDesktopLogHeader(`runtime log capture enabled logDir=${config.logDir}`);
    } catch (error) {
      console.error("[desktop] failed to initialize packaged logging", error);
    }
  }

  function startBrowserPerformanceLogging(): void {
    if (browserPerfInterval || !browserPerfLoggingEnabled) {
      return;
    }

    browserPerfInterval = setInterval(() => {
      const snapshot = config.browserManager.getPerformanceSnapshot();
      const trackedProcessIds = new Set(snapshot.trackedProcessIds);
      const processMetrics = app
        .getAppMetrics()
        .filter((metric) => trackedProcessIds.has(metric.pid))
        .map((metric) => ({
          pid: metric.pid,
          type: metric.type,
          cpu: Number(metric.cpu.percentCPUUsage.toFixed(1)),
          memMb: Math.round(metric.memory.workingSetSize / 1024),
          name: metric.name,
        }));

      console.info(`[${QOOQI_BROWSER_LABEL} perf]`, {
        ...snapshot.counters,
        trackedProcessIds: snapshot.trackedProcessIds,
        processes: processMetrics,
      });
    }, BROWSER_PERF_SAMPLE_INTERVAL_MS);
    browserPerfInterval.unref();
  }

  async function ensureBrowserHostPipeServer(browserSessionReady?: Promise<void>): Promise<void> {
    if (browserHostPipeServer || !QOOQI_BROWSER_HOST_PIPE_PATH) {
      return;
    }
    const server = new BrowserHostPipeServer(config.browserManager, {
      vault: config.browserVault,
      vaultCapture: config.browserVaultCapture,
      capability: config.desktopBrowserHostCapability,
      ...(browserSessionReady ? { browserSessionReady } : {}),
      requestOpenPanel: (threadId) => {
        if (!threadId) return;
        runtime.mainWindow?.webContents.send(IPC.browser.requestOpenPanel, { threadId });
      },
    });
    await server.start();
    browserHostPipeServer = server;
  }

  function syncComputerFrameTapDemand(): void {
    computerFrameTap?.setSubscribed(computerPreviewSubscribers.size > 0);
  }

  function stopComputerInputFromEscape(): void {
    if (!cuaDriverHost?.emergencyStopInput()) return;
    notifyBackendComputerEmergencyStop({
      backendHttpUrl: runtime.backendHttpUrl,
      shutdownToken: config.desktopBackendShutdownToken,
      onError: (message) => safeConsoleError(`[desktop] ${message}`),
    });
  }

  function registerCuaHostLifecycle(host: CuaDriverHost): () => void {
    // Without the addon (or an older build lacking the export) there is no native lock reading; keep Electron's idle state alone.
    const readScreenLocked = process.platform === "darwin" ? deps.readScreenLocked() : undefined;
    return registerComputerDesktopLifecycle(
      powerMonitor,
      host,
      (error) => safeConsoleError("[desktop] computer input pause failed", error),
      readScreenLocked,
    );
  }

  async function attachCuaHost(
    host: CuaDriverHost,
    options?: { readonly deferLifecycle?: boolean },
  ): Promise<void> {
    // powerMonitor is unusable before the app is ready, so an early start leaves the lifecycle to bootstrap once Electron is ready.
    const disposeLifecycle = options?.deferLifecycle ? undefined : registerCuaHostLifecycle(host);
    try {
      cuaHostEndpoint = await host.listen();
    } catch (error) {
      disposeLifecycle?.();
      throw error;
    }
    cuaDriverHost = host;
    disposeComputerDesktopLifecycle = disposeLifecycle;
  }

  function attachDeferredCuaHostLifecycle(): void {
    if (!cuaDriverHost || disposeComputerDesktopLifecycle) return;
    disposeComputerDesktopLifecycle = registerCuaHostLifecycle(cuaDriverHost);
  }

  async function startCuaHost(options?: { readonly deferLifecycle?: boolean }): Promise<void> {
    if ((process.platform !== "darwin" && process.platform !== "linux") || cuaDriverHost) return;
    if (process.platform === "linux") {
      linuxEscapeKillSwitchMonitor ??= new LinuxEscapeKillSwitchMonitor({
        shortcutRegistry: globalShortcut,
        sessionType: linuxEscapeSession(
          app.commandLine.getSwitchValue("ozone-platform") ||
            app.commandLine.getSwitchValue("ozone-platform-hint") ||
            process.env.ELECTRON_OZONE_PLATFORM_HINT,
        ),
        onEscape: stopComputerInputFromEscape,
        onStateChange: (state) => cuaDriverHost?.inputMonitorStateChanged(state),
        onError: (message) => safeConsoleError(`[desktop] Escape monitor: ${message}`),
      });
      await attachCuaHost(
        createLinuxCuaDriverHost({
          isPackaged: app.isPackaged,
          resourcesPath: process.resourcesPath,
          appRoot: resolveAppRoot(config.rootDir),
          bundleId: config.desktopIdentity.bundleId,
          capability: config.desktopBrowserHostCapability,
          inputMonitor: linuxEscapeKillSwitchMonitor,
          ownPids: () => new Set([process.pid, ...app.getAppMetrics().map((metric) => metric.pid)]),
        }),
      );
      return;
    }
    const frameTap = new ComputerFrameTap({
      helperPath: resolveAppSnapHelperPath(),
      send: (channel, frame) => {
        const win = runtime.mainWindow;
        if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send(channel, {
            ...frame,
            jpeg: sliceTightUint8Array(frame.jpeg),
          });
        }
      },
      onError: (error) => safeConsoleError("[desktop] computer frame tap failed", error),
    });
    computerFrameTap = frameTap;
    syncComputerFrameTapDemand();
    const host = new CuaDriverHost({
      onInputMonitorArmedChange: (armed) => escapeKillSwitchMonitor?.setArmed(armed),
      inputMonitorState: () =>
        escapeKillSwitchMonitor?.state ?? { ready: false, error: "input_monitor_starting" },
      activateInputMonitor: async () => {
        await escapeKillSwitchMonitor?.activate();
      },
      binaryPath: app.isPackaged
        ? Path.join(process.resourcesPath, "cua-driver", "cua-driver")
        : Path.join(resolveAppRoot(config.rootDir), "apps/desktop/resources/cua-driver/cua-driver"),
      bundleId: config.desktopIdentity.bundleId,
      capability: config.desktopBrowserHostCapability,
      // Computer use must never bind the app hosting it: the integrated browser's webviews live in this app's own renderer pids.
      ownPids: () => new Set([process.pid, ...app.getAppMetrics().map((m) => m.pid)]),
      cursorStyle: () => readAgentCursorPreference(config.agentCursorPreferencePath),
      checkPermissions: async (checkOptions) => {
        deps.initializeDesktopAppSnap();
        const state = await runtime.appSnapManager!.refreshState(COMPUTER_PERMISSION_KINDS, {
          force: checkOptions?.force === true,
        });
        if (
          state.status === "error" &&
          (state.accessibilityPermission === "unknown" ||
            state.inputMonitoringPermission === "unknown" ||
            state.screenRecordingPermission === "unknown")
        ) {
          throw new Error(state.message ?? "The native helper could not verify macOS permissions.");
        }
        if (
          host.isInputMonitorRequested &&
          state.inputMonitoringPermission === "granted" &&
          escapeKillSwitchMonitor?.state.error === "input-monitoring-required"
        ) {
          await escapeKillSwitchMonitor.activate(true);
        }
        return {
          accessibility: state.accessibilityPermission === "granted",
          inputMonitoring: state.inputMonitoringPermission === "granted",
          screenRecording: state.screenRecordingPermission === "granted",
        };
      },
      setup: async () => {
        deps.initializeDesktopAppSnap();
        await runtime.appSnapManager!.startPermissionSetup(COMPUTER_PERMISSION_KINDS, {
          throwOnFailure: true,
        });
      },
      releaseHeldInput: async () => {
        deps.initializeDesktopAppSnap();
        await runtime.appSnapManager!.releaseHeldInput();
      },
      frameTap,
      shield: new ComputerShield({
        helperPath: resolveAppSnapHelperPath(),
        onError: (error) => safeConsoleError("[desktop] computer shield failed", error),
      }),
      normalizeOverview: (result) => {
        const image = result.content?.find((part) => part.type === "image" && part.data);
        if (!image?.data) return result;
        const native = nativeImage.createFromBuffer(Buffer.from(image.data, "base64"));
        const size = native.getSize();
        if (Math.max(size.width, size.height) <= MODEL_SCREEN_IMAGE_MAX_DIMENSION) return result;
        const ratio = MODEL_SCREEN_IMAGE_MAX_DIMENSION / Math.max(size.width, size.height);
        const scaled = native.resize({
          width: Math.round(size.width * ratio),
          height: Math.round(size.height * ratio),
          quality: "best",
        });
        image.data = scaled.toPNG().toString("base64");
        return result;
      },
    });
    await attachCuaHost(host, options);
    if (!escapeKillSwitchMonitor) {
      escapeKillSwitchMonitor = new EscapeKillSwitchMonitor({
        helperPath: resolveAppSnapHelperPath(),
        onPhysicalInput: (event) => {
          cuaDriverHost?.physicalInput(event);
        },
        onStateChange: (state) => cuaDriverHost?.inputMonitorStateChanged(state),
        onEscape: stopComputerInputFromEscape,
        onError: (message) => safeConsoleError(`[desktop] Escape monitor: ${message}`),
      });
    }
  }

  async function disposeBrowserHostPipeServerForShutdown(reason: string): Promise<void> {
    disposeComputerDesktopLifecycle?.();
    disposeComputerDesktopLifecycle = undefined;
    escapeKillSwitchMonitor?.dispose();
    escapeKillSwitchMonitor = undefined;
    deps.onBeforeDisposePipeServer();
    audioLevelMonitor?.dispose();
    audioLevelMonitor = undefined;
    audioLevelSubscribers.clear();
    linuxEscapeKillSwitchMonitor?.dispose();
    linuxEscapeKillSwitchMonitor = undefined;
    const driver = cuaDriverHost;
    cuaDriverHost = undefined;
    computerFrameTap = undefined;
    cuaHostEndpoint = undefined;
    const pipeServer = browserHostPipeServer;
    browserHostPipeServer = null;
    const pipeClosed = pipeServer?.dispose().catch((error: unknown) => {
      const message = formatErrorMessage(error);
      writeDesktopLogHeader(`${reason} browser host pipe dispose failed message=${message}`);
      console.warn(`[desktop] Failed to dispose browser host pipe during ${reason}: ${message}`);
    });
    try {
      await driver?.dispose();
    } finally {
      await pipeClosed;
    }
  }

  async function setCuaCursorStyle(rawStyle: unknown): Promise<void> {
    const style = normalizeAgentCursorStylePreference(rawStyle);
    writeAgentCursorPreference(config.agentCursorPreferencePath, style);
    if (cuaDriverHost) {
      await cuaDriverHost.setCursorStyle(style).catch((error: unknown) => {
        safeConsoleError("[desktop] live cursor style push failed", error);
      });
    }
  }

  function subscribeComputerPreview(sender: Electron.WebContents): void {
    const win = runtime.mainWindow;
    if (
      computerPreviewSubscribers.has(sender.id) ||
      !win ||
      win.isDestroyed() ||
      win.webContents.id !== sender.id
    ) {
      return;
    }
    const release = () => {
      sender.off("destroyed", release);
      sender.off("did-navigate", release);
      if (computerPreviewSubscribers.get(sender.id) !== release) return;
      computerPreviewSubscribers.delete(sender.id);
      syncComputerFrameTapDemand();
    };
    sender.once("destroyed", release);
    sender.once("did-navigate", release);
    computerPreviewSubscribers.set(sender.id, release);
    syncComputerFrameTapDemand();
  }

  function unsubscribeComputerPreview(senderId: number): void {
    computerPreviewSubscribers.get(senderId)?.();
  }

  async function setAudioLevelSource(
    sender: Electron.WebContents,
    rawSource: unknown,
    rawMicrophoneId: unknown,
  ): Promise<DesktopAudioLevelStatus> {
    if (
      process.platform !== "darwin" ||
      !isBetaFeatureEnabled(AUDIO_TRAIL_BETA_FEATURE, config.desktopFlavor)
    ) {
      return "unsupported";
    }
    const source =
      rawSource === "system" || rawSource === "microphone" || rawSource === "both"
        ? rawSource
        : null;
    const microphoneId =
      typeof rawMicrophoneId === "string" &&
      rawMicrophoneId.length > 0 &&
      rawMicrophoneId.length <= MAX_MICROPHONE_ID_LENGTH
        ? rawMicrophoneId
        : null;
    audioLevelMonitor ??= new AudioLevelMonitor({
      helperPath: resolveAppSnapHelperPath(),
      onLevel: (level) => {
        for (const { contents } of audioLevelSubscribers.values()) {
          if (!contents.isDestroyed()) contents.send(IPC.audioLevel.level, level);
        }
      },
      onError: (message) => safeConsoleError(`[desktop] Audio level: ${message}`),
    });
    if (source && !audioLevelSubscribers.has(sender.id)) {
      const release = () => {
        sender.off("destroyed", release);
        sender.off("did-navigate", release);
        audioLevelSubscribers.delete(sender.id);
        audioLevelMonitor?.setSubscription(sender.id, null);
      };
      sender.once("destroyed", release);
      sender.once("did-navigate", release);
      audioLevelSubscribers.set(sender.id, { contents: sender, release });
    } else if (!source) {
      audioLevelSubscribers.get(sender.id)?.release();
    }
    return audioLevelMonitor.setSubscription(sender.id, source, microphoneId);
  }

  async function listAudioMicrophones(): Promise<DesktopAudioInputDevice[]> {
    if (
      process.platform !== "darwin" ||
      !isBetaFeatureEnabled(AUDIO_TRAIL_BETA_FEATURE, config.desktopFlavor)
    ) {
      return [];
    }
    return listAudioInputDevices(resolveAppSnapHelperPath());
  }

  return {
    writeDesktopLogHeader,
    writeBackendSessionBoundary,
    initializePackagedLogging,
    restoreStdIoCaptureOnShutdown: () => {
      restoreStdIoCapture?.();
    },
    closeLogSinksOnShutdown: () => {
      backendLogSink?.close();
      desktopLogSink?.close();
    },
    getBackendLogWriter: (): ((chunk: Buffer) => void) | undefined => {
      const destination = backendLogSink;
      return destination ? (chunk: Buffer) => destination.write(chunk) : undefined;
    },
    startBrowserPerformanceLogging,
    ensureBrowserHostPipeServer,
    hasBrowserHostPipeServer: () => browserHostPipeServer !== null,
    waitForBrowserHostIdle: async () => {
      await browserHostPipeServer?.waitForIdle();
    },
    startCuaHost,
    attachDeferredCuaHostLifecycle,
    disposeBrowserHostPipeServerForShutdown,
    suspendCuaHost: () => cuaDriverHost?.suspend(),
    resumeCuaHost: () => {
      cuaDriverHost?.resume();
    },
    getCuaHostEndpoint: () => cuaHostEndpoint,
    setCuaCursorStyle,
    subscribeComputerPreview,
    unsubscribeComputerPreview,
    setAudioLevelSource,
    listAudioMicrophones,
  };
}
