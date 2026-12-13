// FILE: linuxGpuMode.test.ts
// Purpose: Guards Linux GPU crash marker persistence, automatic --disable-gpu fallback,
//          explicit CLI flag precedence, and clean startup window reset.

import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LINUX_GPU_CRASH_STALE_WINDOW_MS,
  LINUX_GPU_FALLBACK_CRASH_THRESHOLD,
  clearLinuxGpuCrashMarker,
  configureLinuxGpuMode,
  createLinuxGpuStartupTracker,
  hasExplicitGpuFlag,
  linuxGpuCrashMarkerPath,
  readLinuxGpuCrashMarker,
  recordLinuxGpuStartupCrash,
  type LinuxGpuModeCommandLine,
} from "./linuxGpuMode";

const tempDirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    FS.rmSync(dir, { recursive: true, force: true });
  }
});

function createTempUserDataDir(): string {
  const dir = FS.mkdtempSync(Path.join(OS.tmpdir(), "qooqi-linux-gpu-"));
  tempDirs.push(dir);
  return dir;
}

function createCommandLine(switches: ReadonlyArray<string> = []) {
  const existing = new Set(switches);
  const appended: Array<readonly [string, string | undefined]> = [];
  const commandLine: LinuxGpuModeCommandLine = {
    hasSwitch: (name) => existing.has(name),
    appendSwitch: (name, value) => {
      appended.push([name, value]);
    },
  };
  return { commandLine, appended };
}

describe("linuxGpuMode", () => {
  it("throws if configureLinuxGpuMode is called after app.ready", () => {
    const { commandLine } = createCommandLine();
    expect(() =>
      configureLinuxGpuMode({
        commandLine,
        isReady: true,
        platform: "linux",
        userDataDir: createTempUserDataDir(),
      }),
    ).toThrow("Configure Linux GPU mode before app.ready.");
  });

  it("is a no-op on non-Linux platforms", () => {
    const userDataDir = createTempUserDataDir();
    recordLinuxGpuStartupCrash(userDataDir);
    recordLinuxGpuStartupCrash(userDataDir);

    for (const platform of ["darwin", "win32"] as const) {
      const { commandLine, appended } = createCommandLine();
      expect(
        configureLinuxGpuMode({
          commandLine,
          isReady: false,
          platform,
          userDataDir,
        }),
      ).toEqual({ action: "unsupported-platform" });
      expect(appended).toEqual([]);
    }
  });

  it("appends --disable-gpu after repeated Linux GPU startup crashes and ignores single crashes", () => {
    const userDataDir = createTempUserDataDir();
    const nowMs = 1_700_000_000_000;

    // Launch 1: no prior crashes -> default GPU mode.
    const first = createCommandLine();
    expect(
      configureLinuxGpuMode({
        commandLine: first.commandLine,
        isReady: false,
        platform: "linux",
        userDataDir,
        nowMs,
      }),
    ).toEqual({
      action: "default",
      consecutiveStartupCrashes: 0,
      markerPath: linuxGpuCrashMarkerPath(userDataDir),
    });
    expect(first.appended).toEqual([]);

    // One startup GPU crash is below threshold (2).
    const afterOne = recordLinuxGpuStartupCrash(userDataDir, nowMs + 1_000);
    expect(afterOne?.consecutiveStartupCrashes).toBe(1);
    const second = createCommandLine();
    expect(
      configureLinuxGpuMode({
        commandLine: second.commandLine,
        isReady: false,
        platform: "linux",
        userDataDir,
        nowMs: nowMs + 5_000,
      }),
    ).toEqual({
      action: "default",
      consecutiveStartupCrashes: 1,
      markerPath: linuxGpuCrashMarkerPath(userDataDir),
    });
    expect(second.appended).toEqual([]);

    // Second startup GPU crash hits threshold -> next launch appends --disable-gpu.
    const afterTwo = recordLinuxGpuStartupCrash(userDataDir, nowMs + 6_000);
    expect(afterTwo?.consecutiveStartupCrashes).toBe(LINUX_GPU_FALLBACK_CRASH_THRESHOLD);
    const third = createCommandLine();
    expect(
      configureLinuxGpuMode({
        commandLine: third.commandLine,
        isReady: false,
        platform: "linux",
        userDataDir,
        nowMs: nowMs + 10_000,
      }),
    ).toEqual({
      action: "disabled-gpu",
      consecutiveStartupCrashes: 2,
      markerPath: linuxGpuCrashMarkerPath(userDataDir),
    });
    expect(third.appended).toEqual([["disable-gpu", undefined]]);
  });

  it("respects explicit user GPU flags via commandLine or argv", () => {
    const userDataDir = createTempUserDataDir();
    recordLinuxGpuStartupCrash(userDataDir);
    recordLinuxGpuStartupCrash(userDataDir);

    const viaSwitch = createCommandLine(["enable-gpu"]);
    expect(
      configureLinuxGpuMode({
        commandLine: viaSwitch.commandLine,
        isReady: false,
        platform: "linux",
        userDataDir,
      }),
    ).toEqual({ action: "explicit-gpu-flag" });
    expect(viaSwitch.appended).toEqual([]);

    for (const argv of [
      ["qooqi", "--disable-gpu"],
      ["qooqi", "--use-gl=angle"],
      ["qooqi", "--use-angle=swiftshader"],
      ["qooqi", "--ignore-gpu-blocklist"],
      ["qooqi", "--disable-gpu-compositing"],
    ]) {
      const viaArgv = createCommandLine();
      expect(hasExplicitGpuFlag(viaArgv.commandLine, argv)).toBe(true);
      expect(
        configureLinuxGpuMode({
          commandLine: viaArgv.commandLine,
          isReady: false,
          platform: "linux",
          userDataDir,
          argv,
        }),
      ).toEqual({ action: "explicit-gpu-flag" });
      expect(viaArgv.appended).toEqual([]);
    }
  });

  it("ignores corrupt, oversized, and stale marker files cleanly", () => {
    const userDataDir = createTempUserDataDir();
    const markerPath = linuxGpuCrashMarkerPath(userDataDir);

    FS.writeFileSync(markerPath, "{corrupt json", "utf8");
    expect(readLinuxGpuCrashMarker(userDataDir)).toBeNull();

    FS.writeFileSync(markerPath, "x".repeat(8_192), "utf8");
    expect(readLinuxGpuCrashMarker(userDataDir)).toBeNull();

    const oldTimestamp = 1_700_000_000_000;
    recordLinuxGpuStartupCrash(userDataDir, oldTimestamp);
    recordLinuxGpuStartupCrash(userDataDir, oldTimestamp + 100);
    expect(
      readLinuxGpuCrashMarker(userDataDir, oldTimestamp + LINUX_GPU_CRASH_STALE_WINDOW_MS + 1_000),
    ).toBeNull();

    clearLinuxGpuCrashMarker(userDataDir);
    expect(FS.existsSync(markerPath)).toBe(false);
  });

  it("tracks startup GPU crashes only within the startup window and clears the marker after a clean startup", () => {
    vi.useFakeTimers();
    const userDataDir = createTempUserDataDir();
    let clockMs = 1_700_000_000_000;
    const now = () => clockMs;

    // Launch 1: non-GPU and clean-exit events are ignored; startup GPU crashes are recorded.
    const launch1 = createLinuxGpuStartupTracker({
      platform: "linux",
      userDataDir,
      startupWindowMs: 10_000,
      now,
      startedAtMs: clockMs,
    });
    launch1.armCleanStartupTimer();
    expect(launch1.recordChildProcessGone({ type: "Utility", reason: "crashed" })).toBe(false);
    expect(launch1.recordChildProcessGone({ type: "GPU", reason: "clean-exit" })).toBe(false);
    clockMs += 1_500;
    expect(launch1.recordChildProcessGone({ type: "GPU", reason: "crashed" })).toBe(true);
    clockMs += 1_500;
    expect(launch1.recordChildProcessGone({ type: "GPU", reason: "killed" })).toBe(true);
    // Clean timer was cancelled when a startup GPU crash occurred, so advancing time must not clear it.
    vi.advanceTimersByTime(20_000);
    expect(readLinuxGpuCrashMarker(userDataDir, clockMs)?.consecutiveStartupCrashes).toBe(2);
    launch1.dispose();

    // Launch 2: survives the clean startup window -> marker is cleared automatically.
    clockMs += 20_000;
    const launch2 = createLinuxGpuStartupTracker({
      platform: "linux",
      userDataDir,
      startupWindowMs: 10_000,
      now,
      startedAtMs: clockMs,
    });
    launch2.armCleanStartupTimer();
    vi.advanceTimersByTime(9_999);
    expect(readLinuxGpuCrashMarker(userDataDir, clockMs + 9_999)?.consecutiveStartupCrashes).toBe(
      2,
    );
    clockMs += 10_000;
    vi.advanceTimersByTime(1);
    expect(readLinuxGpuCrashMarker(userDataDir, clockMs)).toBeNull();
    expect(FS.existsSync(linuxGpuCrashMarkerPath(userDataDir))).toBe(false);

    // Late GPU crashes after the startup window elapsed do not re-arm startup fallback.
    clockMs += 5_000;
    expect(launch2.recordChildProcessGone({ type: "GPU", reason: "crashed" })).toBe(false);
    expect(FS.existsSync(linuxGpuCrashMarkerPath(userDataDir))).toBe(false);
    launch2.dispose();
  });

  it("is wired in main.ts before app.whenReady() and hooked into child-process-gone", () => {
    const mainSource = FS.readFileSync(
      Path.join(Path.dirname(fileURLToPath(import.meta.url)), "main.ts"),
      "utf8",
    );
    const gpuConfigIndex = mainSource.indexOf("configureLinuxGpuMode({");
    const readyCallIndex = mainSource.indexOf("app\n    .whenReady()");
    expect(gpuConfigIndex).toBeGreaterThan(0);
    expect(readyCallIndex).toBeGreaterThan(gpuConfigIndex);
    expect(mainSource).toContain("linuxGpuStartupTracker.recordChildProcessGone(details)");
    expect(mainSource).toContain("linuxGpuStartupTracker.armCleanStartupTimer()");
  });
});
