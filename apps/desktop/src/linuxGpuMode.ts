// FILE: linuxGpuMode.ts
// Purpose: Tracks repeated Linux GPU startup crashes in a bounded marker file under
//          userData, automatically appends `--disable-gpu` on the next launch when
//          startup crashes repeat (unless explicit GPU flags were provided), and clears
//          the crash counter after a clean startup window.
// Layer: Desktop startup helper (configureLinuxGpuMode must run before app.whenReady())
// Exports: configureLinuxGpuMode, createLinuxGpuStartupTracker,
//          hasExplicitGpuFlag, readLinuxGpuCrashMarker, recordLinuxGpuStartupCrash,
//          clearLinuxGpuCrashMarker

import * as FS from "node:fs";
import * as Path from "node:path";

import type { App } from "electron";

export const LINUX_GPU_CRASH_MARKER_FILENAME = "linux-gpu-startup-crashes.json";
export const LINUX_GPU_FALLBACK_CRASH_THRESHOLD = 2;
export const LINUX_GPU_STARTUP_WINDOW_MS = 30_000;
export const LINUX_GPU_CRASH_STALE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_GPU_MARKER_BYTES = 4 * 1024;
const MAX_STORED_CRASH_COUNT = 10;

/**
 * Chromium GPU switches that indicate the operator explicitly chose GPU behavior.
 * When any of these are passed via CLI / `app.commandLine`, automatic fallback must
 * stand down and honor the user's explicit configuration.
 */
export const EXPLICIT_GPU_SWITCHES = [
  "disable-gpu",
  "enable-gpu",
  "disable-gpu-compositing",
  "disable-gpu-sandbox",
  "ignore-gpu-blocklist",
  "use-gl",
  "use-angle",
  "in-process-gpu",
  "disable-software-rasterizer",
] as const;

const EXPLICIT_GPU_SWITCH_SET: ReadonlySet<string> = new Set(EXPLICIT_GPU_SWITCHES);

export interface LinuxGpuCrashMarker {
  readonly version: 1;
  readonly consecutiveStartupCrashes: number;
  readonly lastCrashAtMs: number;
}

export type LinuxGpuModeCommandLine = Pick<App["commandLine"], "hasSwitch" | "appendSwitch">;

export type LinuxGpuModeDecision =
  | { readonly action: "unsupported-platform" }
  | { readonly action: "explicit-gpu-flag" }
  | {
      readonly action: "disabled-gpu";
      readonly consecutiveStartupCrashes: number;
      readonly markerPath: string;
    }
  | {
      readonly action: "default";
      readonly consecutiveStartupCrashes: number;
      readonly markerPath: string;
    };

export function linuxGpuCrashMarkerPath(userDataDir: string): string {
  return Path.join(userDataDir, LINUX_GPU_CRASH_MARKER_FILENAME);
}

/**
 * Returns true if the operator explicitly passed any Chromium GPU switch via
 * `app.commandLine` or raw `argv`.
 */
export function hasExplicitGpuFlag(
  commandLine: Pick<App["commandLine"], "hasSwitch">,
  argv: ReadonlyArray<string> = [],
): boolean {
  for (const name of EXPLICIT_GPU_SWITCHES) {
    if (commandLine.hasSwitch(name)) {
      return true;
    }
  }
  for (const rawArg of argv) {
    if (!rawArg.startsWith("--")) continue;
    const eqIndex = rawArg.indexOf("=");
    const flagName = (eqIndex === -1 ? rawArg.slice(2) : rawArg.slice(2, eqIndex)).trim();
    if (EXPLICIT_GPU_SWITCH_SET.has(flagName)) {
      return true;
    }
  }
  return false;
}

/**
 * Reads and validates the bounded GPU startup crash marker. Returns `null` when the
 * file is missing, oversized, non-regular, corrupt, or expired.
 */
export function readLinuxGpuCrashMarker(
  userDataDir: string,
  nowMs: number = Date.now(),
  staleWindowMs: number = LINUX_GPU_CRASH_STALE_WINDOW_MS,
): LinuxGpuCrashMarker | null {
  const markerPath = linuxGpuCrashMarkerPath(userDataDir);
  let fd: number | undefined;
  try {
    fd = FS.openSync(markerPath, FS.constants.O_RDONLY | (FS.constants.O_NOFOLLOW ?? 0));
    const stat = FS.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_GPU_MARKER_BYTES) {
      return null;
    }
    const buffer = Buffer.alloc(stat.size);
    const bytesRead = FS.readSync(fd, buffer, 0, buffer.length, 0);
    const parsed = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")) as Partial<
      Record<string, unknown>
    >;
    if (
      parsed.version !== 1 ||
      typeof parsed.consecutiveStartupCrashes !== "number" ||
      !Number.isInteger(parsed.consecutiveStartupCrashes) ||
      parsed.consecutiveStartupCrashes < 1 ||
      typeof parsed.lastCrashAtMs !== "number" ||
      !Number.isFinite(parsed.lastCrashAtMs)
    ) {
      return null;
    }
    if (nowMs - parsed.lastCrashAtMs > staleWindowMs) {
      return null;
    }
    return {
      version: 1,
      consecutiveStartupCrashes: Math.min(MAX_STORED_CRASH_COUNT, parsed.consecutiveStartupCrashes),
      lastCrashAtMs: parsed.lastCrashAtMs,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        FS.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/**
 * Atomically records a Linux startup GPU crash in the bounded marker file under
 * `userDataDir`. Swallows filesystem errors so crash tracking never disrupts shutdown
 * or startup recovery.
 */
export function recordLinuxGpuStartupCrash(
  userDataDir: string,
  nowMs: number = Date.now(),
): LinuxGpuCrashMarker | null {
  const previous = readLinuxGpuCrashMarker(userDataDir, nowMs);
  const next: LinuxGpuCrashMarker = {
    version: 1,
    consecutiveStartupCrashes: Math.min(
      MAX_STORED_CRASH_COUNT,
      (previous?.consecutiveStartupCrashes ?? 0) + 1,
    ),
    lastCrashAtMs: nowMs,
  };
  const markerPath = linuxGpuCrashMarkerPath(userDataDir);
  const temporaryPath = `${markerPath}.${process.pid}.${Math.floor(Math.random() * 1e9)}.tmp`;
  try {
    FS.mkdirSync(userDataDir, { recursive: true });
    FS.writeFileSync(temporaryPath, `${JSON.stringify(next)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    FS.renameSync(temporaryPath, markerPath);
    return next;
  } catch {
    try {
      FS.rmSync(temporaryPath, { force: true });
    } catch {
      // Ignore cleanup failures.
    }
    return null;
  }
}

export function clearLinuxGpuCrashMarker(userDataDir: string): void {
  try {
    FS.rmSync(linuxGpuCrashMarkerPath(userDataDir), { force: true });
  } catch {
    // Ignore cleanup failures.
  }
}

export interface ConfigureLinuxGpuModeInput {
  readonly commandLine: LinuxGpuModeCommandLine;
  readonly isReady: boolean;
  readonly userDataDir: string;
  readonly platform?: NodeJS.Platform;
  readonly argv?: ReadonlyArray<string>;
  readonly threshold?: number;
  readonly nowMs?: number;
}

/**
 * Must run synchronously before `app.whenReady()`. Appends `--disable-gpu` on Linux
 * when repeated startup GPU crashes have been recorded and the operator did not pass
 * an explicit GPU flag.
 */
export function configureLinuxGpuMode(input: ConfigureLinuxGpuModeInput): LinuxGpuModeDecision {
  if (input.isReady) {
    throw new Error("Configure Linux GPU mode before app.ready.");
  }
  const platform = input.platform ?? process.platform;
  if (platform !== "linux") {
    return { action: "unsupported-platform" };
  }
  if (hasExplicitGpuFlag(input.commandLine, input.argv ?? [])) {
    return { action: "explicit-gpu-flag" };
  }

  const threshold = input.threshold ?? LINUX_GPU_FALLBACK_CRASH_THRESHOLD;
  const markerPath = linuxGpuCrashMarkerPath(input.userDataDir);
  const marker = readLinuxGpuCrashMarker(input.userDataDir, input.nowMs);
  const consecutiveStartupCrashes = marker?.consecutiveStartupCrashes ?? 0;

  if (consecutiveStartupCrashes >= threshold) {
    input.commandLine.appendSwitch("disable-gpu");
    return {
      action: "disabled-gpu",
      consecutiveStartupCrashes,
      markerPath,
    };
  }

  return {
    action: "default",
    consecutiveStartupCrashes,
    markerPath,
  };
}

export interface LinuxGpuStartupTracker {
  recordChildProcessGone(details: { readonly type: string; readonly reason: string }): boolean;
  armCleanStartupTimer(): void;
  dispose(): void;
}

export interface CreateLinuxGpuStartupTrackerInput {
  readonly userDataDir: string;
  readonly platform?: NodeJS.Platform;
  readonly startupWindowMs?: number;
  readonly now?: () => number;
  readonly startedAtMs?: number;
}

/**
 * Tracks GPU process crashes during the startup window on Linux and clears the
 * persisted crash marker once the app survives a clean startup window.
 */
export function createLinuxGpuStartupTracker(
  input: CreateLinuxGpuStartupTrackerInput,
): LinuxGpuStartupTracker {
  const platform = input.platform ?? process.platform;
  const startupWindowMs = input.startupWindowMs ?? LINUX_GPU_STARTUP_WINDOW_MS;
  const now = input.now ?? Date.now;
  const startedAtMs = input.startedAtMs ?? now();

  let disposed = false;
  let startupGpuCrashObserved = false;
  let startupWindowCleared = false;
  let clearTimer: ReturnType<typeof setTimeout> | null = null;

  const cancelTimer = () => {
    if (clearTimer !== null) {
      clearTimeout(clearTimer);
      clearTimer = null;
    }
  };

  return {
    recordChildProcessGone(details): boolean {
      if (disposed || platform !== "linux") return false;
      if (details.type !== "GPU" || details.reason === "clean-exit") return false;
      const currentMs = now();
      if (startupWindowCleared || currentMs - startedAtMs > startupWindowMs) {
        return false;
      }
      startupGpuCrashObserved = true;
      cancelTimer();
      return recordLinuxGpuStartupCrash(input.userDataDir, currentMs) !== null;
    },

    armCleanStartupTimer(): void {
      if (
        disposed ||
        platform !== "linux" ||
        startupGpuCrashObserved ||
        startupWindowCleared ||
        clearTimer !== null
      ) {
        return;
      }
      const remainingMs = Math.max(0, startupWindowMs - (now() - startedAtMs));
      clearTimer = setTimeout(() => {
        clearTimer = null;
        if (disposed || startupGpuCrashObserved) return;
        startupWindowCleared = true;
        clearLinuxGpuCrashMarker(input.userDataDir);
      }, remainingMs);
      clearTimer.unref?.();
    },

    dispose(): void {
      disposed = true;
      cancelTimer();
    },
  };
}
