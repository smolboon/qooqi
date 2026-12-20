// FILE: sherpaOnnxWorkerHost.ts
// Purpose: Isolated child worker host for offline `sherpa-onnx` speech-to-text
//          inference over bounded NDJSON stdio RPC with credential-stripped env,
//          EnableCpuMemArena=0 memory hints, WAV/PCM validation, hard per-utterance
//          timeout + SIGKILL/verified teardown + clean respawn, and idle RAM unload.
// Layer: Server voice dictation local runtime

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";

import {
  VOICE_DICTATION_DEFAULT_IDLE_UNLOAD_MS,
  VOICE_DICTATION_DEFAULT_UTTERANCE_TIMEOUT_MS,
  VOICE_DICTATION_MAX_TRANSCRIPT_CHARS,
  type LocalVoiceAsrModelId,
  type VoiceDictationRequest,
} from "@qooqi/contracts";
import { spawnProcess } from "@qooqi/shared/processRuntime";

import {
  teardownChildProcessTree,
  teardownProviderProcessTree,
  type SupervisedProcessTeardownResult,
} from "../platform/supervisedProcessTeardown.ts";
import {
  stripQooqiControlPlaneEnvironment,
  withoutProviderCredentialEnvironment,
} from "../providerChildEnvironment.ts";
import { decodeAndValidateVoiceAudio } from "./audioValidation.ts";
import { VoiceDictationError } from "./errors.ts";
import { redactVoiceErrorMessage } from "./redaction.ts";

export const SHERPA_WORKER_MAX_RPC_BUFFER_BYTES = 1 * 1024 * 1024;
export const SHERPA_WORKER_DEFAULT_NUM_THREADS = 2;
export const SHERPA_WORKER_DEFAULT_FORCE_EXIT_MS = 2_000;
export const SHERPA_WORKER_DEFAULT_GRACEFUL_TERM_MS = 1_000;

const EXTRA_STRIPPED_ENV_KEYS = new Set([
  "GROQ_API_KEY",
  "ELEVENLABS_API_KEY",
  "XI_API_KEY",
  "HF_TOKEN",
  "HUGGING_FACE_HUB_TOKEN",
  "HUGGINGFACE_HUB_TOKEN",
  "TELEGRAM_BOT_TOKEN",
  "WHATSAPP_AGENT_API_KEY",
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
  "DISCORD_BOT_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "NPM_TOKEN",
  "STRIPE_API_KEY",
  "STRIPE_SECRET_KEY",
  "OP_SERVICE_ACCOUNT_TOKEN",
  "BW_SESSION",
  "BW_PASSWORD",
  "DATABASE_URL",
  "REDIS_URL",
]);

const SECRET_SUFFIX_ENV_PATTERN =
  /(?:^|_)(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SECRET|SECRET_KEY|PASSWORD|PASSWD|PASSPHRASE|PRIVATE_KEY|SESSION_TOKEN|BOT_TOKEN|BEARER_TOKEN|CREDENTIAL|CREDENTIALS)$/i;

export interface SherpaOnnxWorkerLaunchSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
}

export interface SherpaOnnxRuntimeProbeResult {
  readonly available: boolean;
  readonly launch?: SherpaOnnxWorkerLaunchSpec;
  readonly reason?: string;
}

export interface SherpaOnnxTranscribeInput {
  readonly request: VoiceDictationRequest;
  readonly modelId: LocalVoiceAsrModelId;
  readonly modelDir: string;
  readonly vadModelPath?: string | null;
  readonly language?: string;
  readonly utteranceTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface SherpaOnnxTranscribeOutput {
  readonly text: string;
  readonly language?: string;
  readonly processingMs: number;
  readonly workerPid: number | null;
}

export interface SherpaOnnxWorkerMetrics {
  readonly running: boolean;
  readonly activePid: number | null;
  readonly spawnCount: number;
  readonly respawnCount: number;
  readonly timeoutCount: number;
  readonly idleUnloadCount: number;
  readonly lastKilledPid: number | null;
  readonly lastTeardownEscalated: boolean;
  readonly lastUsedAt: string | null;
}

export interface SherpaOnnxWorkerHostOptions {
  /** Explicit worker launch command/args (for installed runtime binary or test workers). */
  readonly workerLaunch?: SherpaOnnxWorkerLaunchSpec;
  /** Optional filesystem path to a standalone `sherpa-onnx` NDJSON worker executable. */
  readonly runtimeBinaryPath?: string;
  /** Custom async runtime detector override. */
  readonly resolveRuntime?: () => Promise<SherpaOnnxRuntimeProbeResult>;
  /** Base environment to sanitize before spawning the worker (defaults to `process.env`). */
  readonly baseEnv?: NodeJS.ProcessEnv;
  /** Hard per-utterance timeout in ms (defaults to 30,000 ms). */
  readonly utteranceTimeoutMs?: number;
  /** Idle inactivity duration before unloading the worker to reclaim RAM (defaults to 5 min). */
  readonly idleUnloadMs?: number;
  /** Number of ONNX Runtime intra-op CPU threads (clamped to 1..4, defaults to 2). */
  readonly numThreads?: number;
  /** Forced SIGKILL exit verification budget in ms. */
  readonly forceExitMs?: number;
  /** Graceful SIGTERM budget on idle unload / shutdown in ms. */
  readonly gracefulTermMs?: number;
  /** Injectable wall-clock timestamp provider. */
  readonly now?: () => number;
  /** Optional lifecycle hook invoked when the idle timer unloads a worker. */
  readonly onIdleUnload?: (pid: number | null) => void;
  /** Optional teardown function override (defaults to `teardownProviderProcessTree`). */
  readonly teardownProcessTree?: typeof teardownProviderProcessTree;
}

interface PendingRpcRequest {
  readonly id: string;
  readonly resolve: (value: WorkerRpcSuccessResponse) => void;
  readonly reject: (error: VoiceDictationError) => void;
}

interface WorkerRpcSuccessResponse {
  readonly id: string;
  readonly ok: true;
  readonly text: string;
  readonly language?: string;
  readonly processingMs?: number;
}

interface WorkerRpcErrorResponse {
  readonly id: string;
  readonly ok: false;
  readonly code?: string;
  readonly error: string;
}

type WorkerRpcResponse = WorkerRpcSuccessResponse | WorkerRpcErrorResponse;

interface ActiveWorkerHandle {
  readonly child: ChildProcessWithoutNullStreams;
  readonly pid: number | null;
  pending: PendingRpcRequest | null;
  closed: boolean;
  protocolViolated: boolean;
}

function clampThreadCount(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return SHERPA_WORKER_DEFAULT_NUM_THREADS;
  }
  return Math.max(1, Math.min(4, Math.trunc(value)));
}

/**
 * Builds a credential-stripped, memory-safe child environment for the isolated
 * `sherpa-onnx` worker process. Removes all `QOOQI_*` control-plane variables,
 * Node/Bun injection hooks, provider/cloud API credentials, and sets ONNX
 * Runtime `EnableCpuMemArena=0` memory hints so arenas do not retain peak RAM.
 */
export function buildVoiceWorkerChildEnvironment(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: { readonly numThreads?: number } = {},
): NodeJS.ProcessEnv {
  const withoutControlPlane = stripQooqiControlPlaneEnvironment(baseEnv);
  const withoutProviders = withoutProviderCredentialEnvironment(withoutControlPlane);
  const filtered: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(withoutProviders)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (EXTRA_STRIPPED_ENV_KEYS.has(upper) || SECRET_SUFFIX_ENV_PATTERN.test(upper)) {
      continue;
    }
    filtered[key] = value;
  }

  const threads = String(clampThreadCount(options.numThreads));
  return {
    ...filtered,
    ORT_ENABLE_CPU_MEM_ARENA: "0",
    ONNXRUNTIME_ENABLE_CPU_MEM_ARENA: "0",
    SHERPA_ONNX_ENABLE_CPU_MEM_ARENA: "0",
    OMP_NUM_THREADS: threads,
    OMP_WAIT_POLICY: "PASSIVE",
    MALLOC_ARENA_MAX: "2",
  };
}

async function isExecutableFile(candidatePath: string): Promise<boolean> {
  try {
    await fs.access(candidatePath, fsConstants.X_OK);
    const stat = await fs.stat(candidatePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

function parseWorkerRpcResponse(line: string): WorkerRpcResponse | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.id !== "string" || record.id.length === 0) return null;
  if (record.ok === true) {
    if (typeof record.text !== "string") return null;
    if (record.text.length > VOICE_DICTATION_MAX_TRANSCRIPT_CHARS) return null;
    const language =
      typeof record.language === "string" && record.language.trim().length > 0
        ? record.language.trim().slice(0, 32)
        : undefined;
    const processingMs =
      typeof record.processingMs === "number" &&
      Number.isFinite(record.processingMs) &&
      record.processingMs >= 0
        ? Math.round(record.processingMs)
        : undefined;
    return {
      id: record.id,
      ok: true,
      text: record.text,
      ...(language !== undefined ? { language } : {}),
      ...(processingMs !== undefined ? { processingMs } : {}),
    };
  }
  if (record.ok === false) {
    const error =
      typeof record.error === "string" && record.error.trim().length > 0
        ? record.error
        : "Local voice worker returned an error.";
    const code = typeof record.code === "string" ? record.code : undefined;
    return {
      id: record.id,
      ok: false,
      error,
      ...(code !== undefined ? { code } : {}),
    };
  }
  return null;
}

/**
 * Supervises an isolated `sherpa-onnx` child worker process communicating via
 * bounded NDJSON RPC over stdio.
 */
export class SherpaOnnxWorkerHost {
  private readonly workerLaunch: SherpaOnnxWorkerLaunchSpec | undefined;
  private readonly runtimeBinaryPath: string | undefined;
  private readonly resolveRuntimeOverride:
    | (() => Promise<SherpaOnnxRuntimeProbeResult>)
    | undefined;
  private readonly baseEnv: NodeJS.ProcessEnv | undefined;
  private readonly defaultUtteranceTimeoutMs: number;
  private idleUnloadMs: number;
  private readonly numThreads: number;
  private readonly forceExitMs: number;
  private readonly gracefulTermMs: number;
  private readonly now: () => number;
  private readonly onIdleUnload: ((pid: number | null) => void) | undefined;
  private readonly teardownProcessTree: typeof teardownProviderProcessTree;

  private activeWorker: ActiveWorkerHandle | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private mutex: Promise<void> = Promise.resolve();
  private disposed = false;

  private spawnCount = 0;
  private respawnCount = 0;
  private timeoutCount = 0;
  private idleUnloadCount = 0;
  private lastKilledPid: number | null = null;
  private lastTeardownEscalated = false;
  private lastUsedAt: string | null = null;

  constructor(options: SherpaOnnxWorkerHostOptions = {}) {
    this.workerLaunch = options.workerLaunch;
    this.runtimeBinaryPath = options.runtimeBinaryPath;
    this.resolveRuntimeOverride = options.resolveRuntime;
    this.baseEnv = options.baseEnv;
    this.defaultUtteranceTimeoutMs =
      options.utteranceTimeoutMs ?? VOICE_DICTATION_DEFAULT_UTTERANCE_TIMEOUT_MS;
    this.idleUnloadMs = options.idleUnloadMs ?? VOICE_DICTATION_DEFAULT_IDLE_UNLOAD_MS;
    this.numThreads = clampThreadCount(options.numThreads);
    this.forceExitMs = options.forceExitMs ?? SHERPA_WORKER_DEFAULT_FORCE_EXIT_MS;
    this.gracefulTermMs = options.gracefulTermMs ?? SHERPA_WORKER_DEFAULT_GRACEFUL_TERM_MS;
    this.now = options.now ?? (() => Date.now());
    this.onIdleUnload = options.onIdleUnload;
    this.teardownProcessTree = options.teardownProcessTree ?? teardownProviderProcessTree;
  }

  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.mutex.then(operation, operation);
    this.mutex = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  getMetrics(): SherpaOnnxWorkerMetrics {
    const running =
      this.activeWorker !== null &&
      !this.activeWorker.closed &&
      this.activeWorker.child.exitCode === null &&
      this.activeWorker.child.signalCode === null;
    return {
      running,
      activePid: running ? (this.activeWorker?.pid ?? null) : null,
      spawnCount: this.spawnCount,
      respawnCount: this.respawnCount,
      timeoutCount: this.timeoutCount,
      idleUnloadCount: this.idleUnloadCount,
      lastKilledPid: this.lastKilledPid,
      lastTeardownEscalated: this.lastTeardownEscalated,
      lastUsedAt: this.lastUsedAt,
    };
  }

  /**
   * Probes whether the optional `sherpa-onnx` native runtime binary or worker
   * launch command is available on this host. Never throws.
   */
  async checkRuntimeAvailability(): Promise<SherpaOnnxRuntimeProbeResult> {
    if (this.resolveRuntimeOverride) {
      try {
        return await this.resolveRuntimeOverride();
      } catch (error) {
        return {
          available: false,
          reason: redactVoiceErrorMessage(error),
        };
      }
    }

    if (this.workerLaunch) {
      return { available: true, launch: this.workerLaunch };
    }

    if (this.runtimeBinaryPath && (await isExecutableFile(this.runtimeBinaryPath))) {
      return {
        available: true,
        launch: { command: this.runtimeBinaryPath, args: [] },
      };
    }

    return {
      available: false,
      reason: "Optional sherpa-onnx native runtime binary/addon is not installed.",
    };
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.disposed || this.idleUnloadMs <= 0 || this.activeWorker === null) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.runExclusive(async () => {
        if (!this.activeWorker || this.activeWorker.pending !== null) return;
        const unloadedPid = this.activeWorker.pid;
        await this.teardownActiveWorker("graceful");
        this.idleUnloadCount += 1;
        this.onIdleUnload?.(unloadedPid);
      }).catch(() => undefined);
    }, this.idleUnloadMs);
    this.idleTimer.unref?.();
  }

  private async spawnWorker(launch: SherpaOnnxWorkerLaunchSpec): Promise<ActiveWorkerHandle> {
    const env = buildVoiceWorkerChildEnvironment(this.baseEnv ?? process.env, {
      numThreads: this.numThreads,
    });

    const child = spawnProcess(launch.command, launch.args, {
      stdio: "pipe",
      ownProcessGroup: true,
      ...(launch.cwd !== undefined ? { cwd: launch.cwd } : {}),
      env,
    });

    const handle: ActiveWorkerHandle = {
      child,
      pid: child.pid ?? null,
      pending: null,
      closed: false,
      protocolViolated: false,
    };

    // Always drain stderr so a chatty native ONNX build cannot fill the pipe and deadlock.
    child.stderr.on("error", () => {
      // Ignore stream errors during forced teardown.
    });
    child.stderr.resume();
    child.stdout.on("error", () => {
      // Ignore stream errors during forced teardown.
    });

    const decoder = new StringDecoder("utf8");
    let buffered = "";
    let bufferedBytes = 0;

    const failProtocolOversized = () => {
      buffered = "";
      bufferedBytes = 0;
      handle.protocolViolated = true;
      const pending = handle.pending;
      handle.pending = null;
      pending?.reject(
        new VoiceDictationError({
          code: "WORKER_PROTOCOL_ERROR",
          provider: "local-sherpa-onnx",
          message: "Local voice worker exceeded maximum stdio RPC frame size.",
          retryable: true,
        }),
      );
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (handle.protocolViolated) return;
      if (bufferedBytes + chunk.byteLength > SHERPA_WORKER_MAX_RPC_BUFFER_BYTES) {
        const firstNewline = chunk.indexOf(0x0a);
        if (
          firstNewline < 0 ||
          bufferedBytes + firstNewline > SHERPA_WORKER_MAX_RPC_BUFFER_BYTES ||
          chunk.byteLength > SHERPA_WORKER_MAX_RPC_BUFFER_BYTES * 2
        ) {
          failProtocolOversized();
          return;
        }
      }
      buffered += decoder.write(chunk);
      bufferedBytes += chunk.byteLength;

      let cursor = 0;
      let newlineIndex: number;
      while ((newlineIndex = buffered.indexOf("\n", cursor)) >= 0) {
        const line = buffered.slice(cursor, newlineIndex).trim();
        cursor = newlineIndex + 1;
        if (!line) continue;

        const message = parseWorkerRpcResponse(line);
        if (!message) {
          buffered = "";
          bufferedBytes = 0;
          handle.protocolViolated = true;
          const pending = handle.pending;
          handle.pending = null;
          pending?.reject(
            new VoiceDictationError({
              code: "WORKER_PROTOCOL_ERROR",
              provider: "local-sherpa-onnx",
              message: "Local voice worker returned an invalid NDJSON RPC response.",
              retryable: true,
            }),
          );
          return;
        }

        const pending = handle.pending;
        if (!pending || pending.id !== message.id) {
          continue;
        }
        handle.pending = null;
        if (message.ok) {
          pending.resolve(message);
        } else {
          pending.reject(
            new VoiceDictationError({
              code:
                message.code === "RUNTIME_UNAVAILABLE"
                  ? "RUNTIME_UNAVAILABLE"
                  : message.code === "MODEL_NOT_INSTALLED"
                    ? "MODEL_NOT_INSTALLED"
                    : "WORKER_PROTOCOL_ERROR",
              provider: "local-sherpa-onnx",
              message: redactVoiceErrorMessage(message.error),
              retryable: true,
            }),
          );
        }
      }

      if (cursor > 0) {
        buffered = cursor >= buffered.length ? "" : buffered.slice(cursor);
        bufferedBytes = buffered.length === 0 ? 0 : Buffer.byteLength(buffered, "utf8");
      }
      if (bufferedBytes > SHERPA_WORKER_MAX_RPC_BUFFER_BYTES) {
        failProtocolOversized();
      }
    });

    child.stdin.on("error", () => {
      const pending = handle.pending;
      handle.pending = null;
      pending?.reject(
        new VoiceDictationError({
          code: "WORKER_CRASHED",
          provider: "local-sherpa-onnx",
          message: "Local voice worker input stream closed unexpectedly.",
          retryable: true,
        }),
      );
    });

    child.once("exit", (code, signal) => {
      handle.closed = true;
      if (this.activeWorker === handle) {
        this.activeWorker = null;
      }
      const pending = handle.pending;
      handle.pending = null;
      if (pending) {
        pending.reject(
          new VoiceDictationError({
            code: "WORKER_CRASHED",
            provider: "local-sherpa-onnx",
            message: `Local voice worker exited unexpectedly (code=${String(code)}, signal=${String(signal)}).`,
            retryable: true,
          }),
        );
      }
    });

    await new Promise<void>((resolve, reject) => {
      const onSpawn = () => {
        child.removeListener("error", onError);
        resolve();
      };
      const onError = (error: Error) => {
        child.removeListener("spawn", onSpawn);
        handle.closed = true;
        reject(
          new VoiceDictationError({
            code: "WORKER_SPAWN_ERROR",
            provider: "local-sherpa-onnx",
            message: `Failed to spawn local voice worker: ${redactVoiceErrorMessage(error)}`,
            retryable: true,
          }),
        );
      };
      child.once("spawn", onSpawn);
      child.once("error", onError);
    });

    // Keep an error listener attached post-spawn so runtime errors never become uncaught events.
    child.on("error", (error) => {
      handle.closed = true;
      if (this.activeWorker === handle) {
        this.activeWorker = null;
      }
      const pending = handle.pending;
      handle.pending = null;
      pending?.reject(
        new VoiceDictationError({
          code: "WORKER_CRASHED",
          provider: "local-sherpa-onnx",
          message: `Local voice worker process error: ${redactVoiceErrorMessage(error)}`,
          retryable: true,
        }),
      );
    });

    if (this.spawnCount > 0) {
      this.respawnCount += 1;
    }
    this.spawnCount += 1;
    this.activeWorker = handle;
    if (this.disposed) {
      await this.teardownActiveWorker("force").catch(() => undefined);
      throw new VoiceDictationError({
        code: "ABORTED",
        provider: "local-sherpa-onnx",
        message: "Local voice worker host has been disposed.",
      });
    }
    return handle;
  }

  private async ensureWorker(launch: SherpaOnnxWorkerLaunchSpec): Promise<ActiveWorkerHandle> {
    if (
      this.activeWorker &&
      !this.activeWorker.closed &&
      !this.activeWorker.protocolViolated &&
      this.activeWorker.child.exitCode === null &&
      this.activeWorker.child.signalCode === null
    ) {
      return this.activeWorker;
    }
    if (this.activeWorker) {
      await this.teardownActiveWorker("force");
    }
    return this.spawnWorker(launch);
  }

  private async teardownActiveWorker(
    mode: "graceful" | "force",
  ): Promise<SupervisedProcessTeardownResult | null> {
    this.clearIdleTimer();
    const handle = this.activeWorker;
    if (!handle) return null;
    this.activeWorker = null;
    handle.closed = true;

    const pending = handle.pending;
    handle.pending = null;
    if (pending) {
      pending.reject(
        new VoiceDictationError({
          code: "ABORTED",
          provider: "local-sherpa-onnx",
          message: "Local voice worker was shut down while an utterance was active.",
        }),
      );
    }

    if (mode === "graceful") {
      try {
        handle.child.stdin.end();
      } catch {
        // Ignore already-closed stdin.
      }
    }

    let result: SupervisedProcessTeardownResult;
    try {
      result = await teardownChildProcessTree(handle.child, (input) =>
        this.teardownProcessTree({
          ...input,
          // Hard timeout / protocol violation escalates immediately to SIGKILL
          // with verified exit proof across the process tree.
          termGraceMs: mode === "force" ? 1 : this.gracefulTermMs,
          forceExitMs: this.forceExitMs,
        }),
      );
    } finally {
      handle.child.stdin.destroy();
      handle.child.stdout.destroy();
      handle.child.stderr.destroy();
    }

    if (handle.pid !== null) {
      this.lastKilledPid = handle.pid;
    }
    this.lastTeardownEscalated = result.escalated;
    return result;
  }

  /**
   * Validates the audio payload and transcribes it inside the isolated
   * `sherpa-onnx` child process. On hard per-utterance timeout, kills the
   * child process with SIGKILL + verified exit so the next call respawns cleanly.
   */
  async transcribe(input: SherpaOnnxTranscribeInput): Promise<SherpaOnnxTranscribeOutput> {
    if (this.disposed) {
      throw new VoiceDictationError({
        code: "ABORTED",
        provider: "local-sherpa-onnx",
        message: "Local voice worker host has been disposed.",
      });
    }

    // Validate WAV/PCM framing, byte cap <= 25 MiB, and duration BEFORE touching the child process.
    const decoded = decodeAndValidateVoiceAudio(input.request);

    if (input.signal?.aborted) {
      throw new VoiceDictationError({
        code: "ABORTED",
        provider: "local-sherpa-onnx",
        message: "Voice dictation request was cancelled.",
      });
    }

    const probe = await this.checkRuntimeAvailability();
    if (!probe.available || !probe.launch) {
      throw new VoiceDictationError({
        code: "RUNTIME_UNAVAILABLE",
        provider: "local-sherpa-onnx",
        message: probe.reason ?? "Optional sherpa-onnx runtime is unavailable.",
        retryable: true,
      });
    }
    const launch = probe.launch;

    return this.runExclusive(async () => {
      if (this.disposed || input.signal?.aborted) {
        throw new VoiceDictationError({
          code: "ABORTED",
          provider: "local-sherpa-onnx",
          message: "Voice dictation request was cancelled.",
        });
      }

      this.clearIdleTimer();
      const startedAt = this.now();
      const worker = await this.ensureWorker(launch);
      const timeoutMs = input.utteranceTimeoutMs ?? this.defaultUtteranceTimeoutMs;
      const requestId = `utt_${randomUUID()}`;

      let timedOut = false;
      let aborted = false;

      try {
        const response = await new Promise<WorkerRpcSuccessResponse>((resolve, reject) => {
          let settled = false;
          let timer: ReturnType<typeof setTimeout> | undefined;

          const cleanup = () => {
            if (timer !== undefined) {
              clearTimeout(timer);
              timer = undefined;
            }
            input.signal?.removeEventListener("abort", onAbort);
            if (worker.pending?.id === requestId) {
              worker.pending = null;
            }
          };

          const settleResolve = (value: WorkerRpcSuccessResponse) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(value);
          };

          const settleReject = (error: VoiceDictationError) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(error);
          };

          const onAbort = () => {
            aborted = true;
            settleReject(
              new VoiceDictationError({
                code: "ABORTED",
                provider: "local-sherpa-onnx",
                message: "Voice dictation request was cancelled.",
              }),
            );
          };

          if (input.signal) {
            if (input.signal.aborted) {
              onAbort();
              return;
            }
            input.signal.addEventListener("abort", onAbort, { once: true });
          }

          timer = setTimeout(() => {
            timedOut = true;
            settleReject(
              new VoiceDictationError({
                code: "WORKER_TIMEOUT",
                provider: "local-sherpa-onnx",
                message: `Local voice dictation exceeded the ${timeoutMs}ms utterance timeout.`,
                retryable: true,
              }),
            );
          }, timeoutMs);
          timer.unref?.();

          worker.pending = {
            id: requestId,
            resolve: settleResolve,
            reject: settleReject,
          };

          const payload = JSON.stringify({
            id: requestId,
            method: "transcribe",
            params: {
              modelId: input.modelId,
              modelDir: input.modelDir,
              ...(input.vadModelPath ? { vadModelPath: input.vadModelPath } : {}),
              enableCpuMemArena: false,
              mimeType: decoded.mimeType,
              sampleRateHz: decoded.sampleRateHz,
              channels: decoded.channels,
              durationMs: decoded.durationMs,
              ...((input.language ?? input.request.language)
                ? { language: input.language ?? input.request.language }
                : {}),
              ...(input.request.prompt ? { prompt: input.request.prompt } : {}),
              audioBase64: decoded.audioBuffer.toString("base64"),
            },
          });

          try {
            worker.child.stdin.write(`${payload}\n`, (writeError) => {
              if (writeError) {
                settleReject(
                  new VoiceDictationError({
                    code: "WORKER_CRASHED",
                    provider: "local-sherpa-onnx",
                    message: "Failed to write utterance payload to local voice worker.",
                    retryable: true,
                  }),
                );
              }
            });
          } catch {
            settleReject(
              new VoiceDictationError({
                code: "WORKER_CRASHED",
                provider: "local-sherpa-onnx",
                message: "Failed to write utterance payload to local voice worker.",
                retryable: true,
              }),
            );
          }
        });

        this.lastUsedAt = new Date(this.now()).toISOString();
        this.armIdleTimer();

        return {
          text: response.text,
          ...(response.language !== undefined ? { language: response.language } : {}),
          processingMs: response.processingMs ?? Math.max(0, this.now() - startedAt),
          workerPid: worker.pid,
        };
      } catch (error) {
        if (timedOut) {
          this.timeoutCount += 1;
          // Force SIGKILL + verified exit before releasing the mutex so the next
          // utterance cleanly respawns a fresh isolated child worker.
          await this.teardownActiveWorker("force").catch(() => undefined);
        } else if (aborted || worker.protocolViolated || worker.closed) {
          await this.teardownActiveWorker("force").catch(() => undefined);
        } else {
          this.armIdleTimer();
        }
        throw error;
      }
    });
  }

  /** Updates the idle inactivity unload window dynamically. */
  setIdleUnloadMs(idleUnloadMs: number): void {
    this.idleUnloadMs = Math.max(0, Math.trunc(idleUnloadMs));
    if (this.activeWorker && this.activeWorker.pending === null) {
      this.armIdleTimer();
    }
  }

  /** Gracefully unloads any idle/running worker process to reclaim RAM. */
  async unload(): Promise<void> {
    await this.runExclusive(async () => {
      await this.teardownActiveWorker("graceful");
    });
  }

  /** Permanently shuts down the host, cancelling timers and verifying child exit. */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearIdleTimer();
    await this.runExclusive(async () => {
      await this.teardownActiveWorker("force");
    });
  }
}
