// FILE: windowsProcessSnapshot.ts
// Purpose: Maintains one bounded Windows process-table observer shared by runtime owners.
// Layer: Server Windows platform runtime

import { type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";

import { spawnProcess } from "@qooqi/shared/processRuntime";
import { resolveWindowsSystemRoot } from "@qooqi/shared/platformEnvironment";

import type { ProcessChildrenMap } from "./processTreeController";

const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
const DEFAULT_RETRY_BACKOFF_BASE_MS = 2_000;
const DEFAULT_RETRY_BACKOFF_MAX_MS = 30_000;
const TEARDOWN_RETRY_BACKOFF_BASE_MS = 100;
const TEARDOWN_RETRY_BACKOFF_MAX_MS = 250;
const MAX_SNAPSHOT_OUTPUT_BYTES = 8 * 1024 * 1024;

const SNAPSHOT_START_MARKER = "@snapshot";
const SNAPSHOT_END_MARKER = "@end";
const SNAPSHOT_ERROR_MARKER = "@error";

// EncodedCommand leaves stdin available for the request loop. CreationDate is
// included so delayed teardown never mistakes a reused Windows PID for the
// provider child that was originally captured.
// This owned child needs only the system CIM module. Avoid inherited module
// roots that can stall command discovery before the bounded query starts.
// Import the known manifest directly so a cold worker need not discover the
// CIM command by scanning every system module before its first request.
const WINDOWS_PROCESS_SNAPSHOT_SCRIPT = `
$ErrorActionPreference = 'Stop'
$env:PSModulePath = [System.IO.Path]::Combine($PSHOME, 'Modules')
Import-Module -Name ([System.IO.Path]::Combine($PSHOME, 'Modules', 'CimCmdlets', 'CimCmdlets.psd1')) -ErrorAction Stop
while (($request = [Console]::In.ReadLine()) -ne $null) {
  try {
    [Console]::Out.WriteLine('${SNAPSHOT_START_MARKER}')
    Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object {
      $command = if ($_.CommandLine) { [string]$_.CommandLine } else { [string]$_.Name }
      $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($command))
      [Console]::Out.WriteLine(("{0}\t{1}\t{2}\t{3}" -f $_.ProcessId, $_.ParentProcessId, ([string]$_.CreationDate), $encoded))
    }
    [Console]::Out.WriteLine('${SNAPSHOT_END_MARKER}')
    [Console]::Out.Flush()
  } catch {
    [Console]::Out.WriteLine('${SNAPSHOT_ERROR_MARKER}')
    [Console]::Out.Flush()
  }
}
`.trim();

export interface ProcessChildrenSnapshotWorker {
  capture(): Promise<ProcessChildrenMap>;
  dispose(): void;
}

export interface ProcessChildrenSnapshotObserver {
  capture(): Promise<ProcessChildrenMap | null>;
  retryDelayMs(): number;
  dispose(): void;
}

export interface TeardownProcessChildrenSnapshotObserver extends ProcessChildrenSnapshotObserver {
  captureWithin(timeoutMs: number): Promise<ProcessChildrenMap | null>;
  /** Prepared observers report a successful initial query, never process-exit evidence. */
  waitUntilReady?(): Promise<boolean>;
}

export interface PreparedTeardownProcessChildrenSnapshotObserver extends TeardownProcessChildrenSnapshotObserver {
  waitUntilReady(): Promise<boolean>;
}

interface PendingSnapshot {
  childrenByParentPid: ProcessChildrenMap;
  outputBytes: number;
  sawStartMarker: boolean;
  resolve: (snapshot: ProcessChildrenMap) => void;
  reject: (error: Error) => void;
}

interface PowerShellProcessSnapshotWorkerOptions {
  spawnProcess?: () => ChildProcessWithoutNullStreams;
}

export interface WindowsProcessSnapshotObserverOptions {
  createWorker?: () => ProcessChildrenSnapshotWorker;
  now?: () => number;
  probeTimeoutMs?: number;
  retryBackoffBaseMs?: number;
  retryBackoffMaxMs?: number;
}

type WindowsTeardownProcessSnapshotObserverOptions = Omit<
  WindowsProcessSnapshotObserverOptions,
  "retryBackoffBaseMs" | "retryBackoffMaxMs"
>;

function powershellExecutablePath(): string {
  return path.win32.join(
    resolveWindowsSystemRoot(),
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

function encodedPowerShellCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

const ENCODED_WINDOWS_PROCESS_SNAPSHOT_SCRIPT = encodedPowerShellCommand(
  WINDOWS_PROCESS_SNAPSHOT_SCRIPT,
);
const BASE64_COMMAND_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

function spawnPowerShellSnapshotProcess(): ChildProcessWithoutNullStreams {
  return spawnProcess(
    powershellExecutablePath(),
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      ENCODED_WINDOWS_PROCESS_SNAPSHOT_SCRIPT,
    ],
    {
      stdio: ["pipe", "pipe", "pipe"],
      platform: "win32",
    },
  );
}

function decodeSnapshotCommand(encodedCommand: string): string | null {
  if (encodedCommand.length % 4 !== 0 || !BASE64_COMMAND_PATTERN.test(encodedCommand)) {
    return null;
  }
  try {
    const command = Buffer.from(encodedCommand, "base64").toString("utf8").trim();
    return command.length > 0 ? command : null;
  } catch {
    return null;
  }
}

/** Parses one base64-delimited worker row without trusting command-line contents as separators. */
export function parseWindowsProcessSnapshotLine(
  line: string,
): { pid: number; ppid: number; command: string; startedAt?: string } | null {
  const firstTab = line.indexOf("\t");
  if (firstTab < 0) return null;
  const secondTab = line.indexOf("\t", firstTab + 1);
  if (secondTab < 0) return null;
  const thirdTab = line.indexOf("\t", secondTab + 1);
  let startedAtRaw: string | undefined;
  let encodedCommand: string;
  if (thirdTab < 0) {
    encodedCommand = line.slice(secondTab + 1);
  } else {
    if (line.indexOf("\t", thirdTab + 1) >= 0) return null;
    startedAtRaw = line.slice(secondTab + 1, thirdTab);
    encodedCommand = line.slice(thirdTab + 1);
  }
  if (!encodedCommand) return null;
  const pidRaw = line.slice(0, firstTab);
  const ppidRaw = line.slice(firstTab + 1, secondTab);
  if (pidRaw.length === 0 || ppidRaw.length === 0) return null;
  const pid = Number(pidRaw);
  const ppid = Number(ppidRaw);
  // Win32_Process includes the System Idle Process as PID 0. Root process-tree
  // APIs still require a positive PID, but rejecting this row invalidates every snapshot.
  if (!Number.isInteger(pid) || pid < 0 || !Number.isInteger(ppid) || ppid < 0) return null;
  const command = decodeSnapshotCommand(encodedCommand);
  if (command === null) return null;
  const startedAt = startedAtRaw?.trim();
  return {
    pid,
    ppid,
    command,
    ...(startedAt ? { startedAt } : {}),
  };
}

class PowerShellProcessSnapshotWorker implements ProcessChildrenSnapshotWorker {
  private readonly child: ChildProcessWithoutNullStreams;
  private stdoutCarry = "";
  private pending: PendingSnapshot | null = null;
  private terminalError: Error | null = null;
  private disposed = false;

  constructor(options: PowerShellProcessSnapshotWorkerOptions = {}) {
    this.child = (options.spawnProcess ?? spawnPowerShellSnapshotProcess)();
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.consumeStdout(chunk);
    });
    this.child.stderr.resume();
    this.child.once("error", (error) => {
      this.fail(new Error(`Windows process snapshot worker failed: ${error.message}`));
    });
    this.child.once("close", (code, signal) => {
      this.fail(
        new Error(
          `Windows process snapshot worker exited (code=${code ?? "null"}, signal=${signal ?? "null"}).`,
        ),
      );
    });
  }

  capture(): Promise<ProcessChildrenMap> {
    if (this.disposed) {
      return Promise.reject(
        this.terminalError ?? new Error("Windows process snapshot worker closed."),
      );
    }
    if (this.pending) {
      return Promise.reject(new Error("Windows process snapshot worker is already capturing."));
    }

    return new Promise<ProcessChildrenMap>((resolve, reject) => {
      this.pending = {
        childrenByParentPid: new Map(),
        outputBytes: 0,
        sawStartMarker: false,
        resolve,
        reject,
      };
      this.child.stdin.write("snapshot\n", (error) => {
        if (error) {
          this.fail(new Error(`Failed to request Windows process snapshot: ${error.message}`));
        }
      });
    });
  }

  dispose(): void {
    this.fail(new Error("Windows process snapshot worker disposed."));
  }

  private consumeStdout(chunk: string): void {
    if (this.disposed) return;
    const carry = this.stdoutCarry + chunk;
    let start = 0;
    while (!this.disposed) {
      const newlineIndex = carry.indexOf("\n", start);
      if (newlineIndex < 0) break;
      const end =
        newlineIndex > start && carry.charCodeAt(newlineIndex - 1) === 13
          ? newlineIndex - 1
          : newlineIndex;
      const line = carry.slice(start, end);
      start = newlineIndex + 1;
      this.consumeLine(line);
    }
    if (this.disposed) {
      this.stdoutCarry = "";
      return;
    }
    const remaining = start === 0 ? carry : start >= carry.length ? "" : carry.slice(start);
    if (remaining.length > 0) {
      const pending = this.pending;
      const remainingLimit = pending
        ? MAX_SNAPSHOT_OUTPUT_BYTES - pending.outputBytes
        : MAX_SNAPSHOT_OUTPUT_BYTES;
      if (
        remainingLimit <= 0 ||
        remaining.length > remainingLimit ||
        (remaining.length * 3 > remainingLimit &&
          Buffer.byteLength(remaining, "utf8") > remainingLimit)
      ) {
        this.stdoutCarry = "";
        this.fail(new Error("Windows process snapshot exceeded its output limit."));
        return;
      }
    }
    this.stdoutCarry = remaining;
  }

  private consumeLine(line: string): void {
    const pending = this.pending;
    if (!pending) return;

    pending.outputBytes += Buffer.byteLength(line, "utf8") + 1;
    if (pending.outputBytes > MAX_SNAPSHOT_OUTPUT_BYTES) {
      this.fail(new Error("Windows process snapshot exceeded its output limit."));
      return;
    }
    if (line === SNAPSHOT_START_MARKER) {
      pending.sawStartMarker = true;
      pending.childrenByParentPid.clear();
      return;
    }
    if (line === SNAPSHOT_ERROR_MARKER) {
      this.fail(new Error("Windows process snapshot query failed."));
      return;
    }
    if (line === SNAPSHOT_END_MARKER) {
      if (!pending.sawStartMarker) {
        this.fail(new Error("Windows process snapshot ended before it started."));
        return;
      }
      this.pending = null;
      pending.resolve(pending.childrenByParentPid);
      return;
    }
    if (!pending.sawStartMarker) return;

    const process = parseWindowsProcessSnapshotLine(line);
    if (!process) {
      this.fail(new Error("Windows process snapshot contained a malformed process row."));
      return;
    }
    let siblings = pending.childrenByParentPid.get(process.ppid);
    if (!siblings) {
      siblings = [];
      pending.childrenByParentPid.set(process.ppid, siblings);
    }
    siblings.push({
      pid: process.pid,
      command: process.command,
      ...(process.startedAt ? { startedAt: process.startedAt } : {}),
    });
  }

  private fail(error: Error): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stdoutCarry = "";
    this.terminalError = error;
    const pending = this.pending;
    this.pending = null;
    pending?.reject(error);
    this.child.stdin.destroy();
    this.child.kill();
  }
}

export function createPowerShellProcessSnapshotWorker(
  options: PowerShellProcessSnapshotWorkerOptions = {},
): ProcessChildrenSnapshotWorker {
  return new PowerShellProcessSnapshotWorker(options);
}

function retryBackoffMs(failureCount: number, baseMs: number, maxMs: number): number {
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, failureCount - 1));
}

const captureWithTimeout = (
  activeWorker: ProcessChildrenSnapshotWorker,
  timeoutMs: number,
): Promise<ProcessChildrenMap> =>
  new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`Windows process snapshot timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    timeout.unref?.();
    activeWorker.capture().then(
      (snapshot) => {
        clearTimeout(timeout);
        resolve(snapshot);
      },
      (error: unknown) => {
        clearTimeout(timeout);
        reject(error);
      },
    );
  });

export function createWindowsProcessSnapshotObserver(
  options: WindowsProcessSnapshotObserverOptions = {},
): ProcessChildrenSnapshotObserver {
  return createWindowsProcessSnapshotObserverWithInitialTimeout(options);
}

function createWindowsProcessSnapshotObserverWithInitialTimeout(
  options: WindowsProcessSnapshotObserverOptions,
  initialProbeTimeoutMs?: number,
): ProcessChildrenSnapshotObserver {
  const createWorker = options.createWorker ?? createPowerShellProcessSnapshotWorker;
  const now = options.now ?? Date.now;
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const retryBackoffBaseMs = options.retryBackoffBaseMs ?? DEFAULT_RETRY_BACKOFF_BASE_MS;
  const retryBackoffMaxMs = options.retryBackoffMaxMs ?? DEFAULT_RETRY_BACKOFF_MAX_MS;

  let worker: ProcessChildrenSnapshotWorker | null = null;
  let inFlight: Promise<ProcessChildrenMap | null> | null = null;
  let consecutiveFailures = 0;
  let nextAttemptAt = 0;
  let disposed = false;
  let nextProbeTimeoutMs = initialProbeTimeoutMs ?? probeTimeoutMs;

  return {
    capture: () => {
      if (disposed || now() < nextAttemptAt) return Promise.resolve(null);
      if (inFlight) return inFlight;

      const attempt = Promise.resolve()
        .then(() => {
          // A queued capture must not create a worker after its owner disposes.
          if (disposed) return null;
          worker ??= createWorker();
          const timeoutMs = nextProbeTimeoutMs;
          // Only the discarded initialization query can use the startup budget.
          // Every subsequent query retains the ordinary three-second policy.
          nextProbeTimeoutMs = probeTimeoutMs;
          return captureWithTimeout(worker, timeoutMs);
        })
        .then(
          (snapshot) => {
            consecutiveFailures = 0;
            nextAttemptAt = 0;
            return snapshot;
          },
          () => {
            worker?.dispose();
            worker = null;
            consecutiveFailures += 1;
            nextAttemptAt =
              now() + retryBackoffMs(consecutiveFailures, retryBackoffBaseMs, retryBackoffMaxMs);
            return null;
          },
        )
        .finally(() => {
          if (inFlight === attempt) inFlight = null;
        });
      inFlight = attempt;
      return attempt;
    },
    retryDelayMs: () => Math.max(0, nextAttemptAt - now()),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      worker?.dispose();
      worker = null;
    },
  };
}

/** Keeps teardown recovery inside its short proof windows without spawning fallback probes. */
export function createWindowsTeardownProcessSnapshotObserver(
  options: WindowsTeardownProcessSnapshotObserverOptions = {},
): TeardownProcessChildrenSnapshotObserver {
  return createWindowsTeardownProcessSnapshotObserverWithInitialTimeout(options);
}

function createWindowsTeardownProcessSnapshotObserverWithInitialTimeout(
  options: WindowsTeardownProcessSnapshotObserverOptions,
  initialProbeTimeoutMs?: number,
): TeardownProcessChildrenSnapshotObserver {
  const now = options.now ?? Date.now;
  const observer = createWindowsProcessSnapshotObserverWithInitialTimeout(
    {
      ...options,
      retryBackoffBaseMs: TEARDOWN_RETRY_BACKOFF_BASE_MS,
      retryBackoffMaxMs: TEARDOWN_RETRY_BACKOFF_MAX_MS,
    },
    initialProbeTimeoutMs,
  );

  const captureUntil = (deadline: number): Promise<ProcessChildrenMap | null> => {
    const remainingMs = deadline - now();
    if (remainingMs <= 0) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      const timeout = setTimeout(() => {
        settled = true;
        resolve(null);
      }, remainingMs);
      timeout.unref?.();
      observer.capture().then(
        (snapshot) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          resolve(snapshot);
        },
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          resolve(null);
        },
      );
    });
  };

  return {
    ...observer,
    captureWithin: async (timeoutMs) => {
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return null;
      const deadline = now() + timeoutMs;
      const firstSnapshot = await captureUntil(deadline);
      if (firstSnapshot !== null) return firstSnapshot;

      const retryDelayMs = observer.retryDelayMs();
      const remainingMs = deadline - now();
      if (retryDelayMs <= 0 || retryDelayMs >= remainingMs) return null;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, retryDelayMs);
        timer.unref?.();
      });
      return captureUntil(deadline);
    },
  };
}

/** Prepares the owned worker before provider admission; preparation is never exit evidence. */
export function createPreparedWindowsTeardownProcessSnapshotObserver(
  options: WindowsTeardownProcessSnapshotObserverOptions & {
    /** Charged to startup before provider creation, separate from all teardown proof windows. */
    readonly preparationTimeoutMs?: number;
  } = {},
): PreparedTeardownProcessChildrenSnapshotObserver {
  const now = options.now ?? Date.now;
  const observer = createWindowsTeardownProcessSnapshotObserverWithInitialTimeout(
    options,
    options.preparationTimeoutMs,
  );
  let disposed = false;
  let preparationSettled = false;
  const preparationWaiters = new Set<(prepared: boolean) => void>();
  let resolveReadiness!: (ready: boolean) => void;
  const readiness = new Promise<boolean>((resolve) => {
    resolveReadiness = resolve;
  });
  // Discard this process table. Descendants may start after preparation begins,
  // so teardown must wait for it to drain before requesting a fresh snapshot.
  const finishPreparation = (snapshot: ProcessChildrenMap | null) => {
    preparationSettled = true;
    resolveReadiness(!disposed && snapshot !== null);
    for (const finish of preparationWaiters) finish(!disposed);
  };
  void observer.capture().then(finishPreparation, () => finishPreparation(null));

  const captureWithin = async (timeoutMs: number): Promise<ProcessChildrenMap | null> => {
    if (disposed || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return null;
    const deadline = now() + timeoutMs;
    const prepared =
      preparationSettled ||
      (await new Promise<boolean>((resolve) => {
        const finish = (ready: boolean) => {
          clearTimeout(timeout);
          preparationWaiters.delete(finish);
          resolve(ready);
        };
        const timeout = setTimeout(() => finish(false), timeoutMs);
        timeout.unref?.();
        preparationWaiters.add(finish);
      }));
    // Waiting for preparation consumes the original proof budget. Never add a
    // second full window, or coalesce teardown with the older preparation map.
    if (!prepared || disposed) return null;
    return observer.captureWithin(deadline - now());
  };

  return {
    waitUntilReady: () => readiness.then((ready) => ready && !disposed),
    capture: () => captureWithin(options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS),
    captureWithin,
    retryDelayMs: () => observer.retryDelayMs(),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      resolveReadiness(false);
      for (const finish of preparationWaiters) finish(false);
      observer.dispose();
    },
  };
}

/** One-shot fallback for callers that do not own a shared observer. */
export async function captureWindowsProcessChildrenMap(): Promise<ProcessChildrenMap | null> {
  const observer = createWindowsProcessSnapshotObserver();
  try {
    return await observer.capture();
  } finally {
    observer.dispose();
  }
}
