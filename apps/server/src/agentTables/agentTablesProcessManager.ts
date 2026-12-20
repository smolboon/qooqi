// FILE: agentTablesProcessManager.ts
// Purpose: Manages per-scope out-of-process node:sqlite workers with hard timeouts, kill/respawn, and teardown.
// Layer: Server agent tables runtime

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { signalOwnedChildProcess, spawnProcess } from "@qooqi/shared/processRuntime";

import {
  teardownChildProcessTree,
  teardownProviderProcessTree,
} from "../platform/supervisedProcessTeardown.ts";
import {
  stripQooqiControlPlaneEnvironment,
  withoutProviderCredentialEnvironment,
} from "../providerChildEnvironment.ts";
import { AgentTablesPathError, resolveContainedScopeDbPath } from "./agentTablesPaths.ts";
import {
  DEFAULT_QUERY_TIMEOUT_MS,
  MAX_RPC_MESSAGE_BYTES,
  clampMaxBytes,
  clampMaxRows,
  clampTimeoutMs,
  isValidAccessLevel,
  isValidOwnerId,
  isValidScopeId,
  isValidShareTargetOwnerId,
  validateSqlParams,
  validateTableNameValue,
  type AgentTablesDescribeTableInput,
  type AgentTablesDescribeTableResult,
  type AgentTablesErrorCode,
  type AgentTablesListTablesInput,
  type AgentTablesQueryInput,
  type AgentTablesQueryResult,
  type AgentTablesShareTableInput,
  type AgentTablesTableSummary,
  type AgentTablesUnshareTableInput,
  type WorkerRpcMessage,
  type WorkerRpcRequest,
} from "./agentTablesProtocol.ts";
import { AgentTablesError } from "./agentTablesSchema.ts";
import { redactAgentTableText, redactAndBoundQueryResult } from "./secretRedaction.ts";
import { validateAndClassifySql } from "./sqlGuard.ts";

const WORKER_STARTUP_TIMEOUT_MS = 5_000;
const GRACEFUL_CLOSE_WAIT_MS = 300;
const MAX_STDERR_BYTES = 4 * 1024;
const DEFAULT_MAX_WORKERS = 16;

interface PendingRpc {
  readonly id: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: AgentTablesError) => void;
}

interface ActiveWorker {
  readonly child: ChildProcessWithoutNullStreams;
  readonly pid: number;
  readonly scopeId: string;
  pending: PendingRpc | null;
  exited: boolean;
  stopping: boolean;
  stderrSnippet: string;
}

interface ScopeSlot {
  readonly scopeId: string;
  worker: ActiveWorker | null;
  queueTail: Promise<void>;
  activeOps: number;
  lastUsedAt: number;
}

export interface AgentTablesManagerOptions {
  readonly rootDir: string;
  readonly defaultTimeoutMs?: number | undefined;
  readonly maxWorkers?: number | undefined;
  readonly workerScriptPath?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

function resolveDefaultWorkerScriptPath(): string {
  const isSource = import.meta.url.endsWith(".ts");
  return fileURLToPath(
    new URL(isSource ? "./agentTablesWorker.ts" : "./agentTablesWorker.mjs", import.meta.url),
  );
}

function buildWorkerEnvironment(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const sanitized = withoutProviderCredentialEnvironment(
    stripQooqiControlPlaneEnvironment(baseEnv),
  );
  if (process.versions.electron) {
    sanitized.ELECTRON_RUN_AS_NODE = "1";
  }
  return sanitized;
}

function makeError(code: AgentTablesErrorCode, message: string, cause?: unknown): AgentTablesError {
  return new AgentTablesError({
    code,
    message: redactAgentTableText(message),
    ...(cause !== undefined ? { cause } : {}),
  });
}

function waitForExitOrTimeout(
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (exited: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener("exit", onTerminal);
      child.removeListener("close", onTerminal);
      child.removeListener("error", onTerminal);
      resolve(exited);
    };
    const onTerminal = () => finish(true);
    const timer = setTimeout(() => {
      finish(child.exitCode !== null || child.signalCode !== null);
    }, timeoutMs);
    timer.unref?.();
    child.once("exit", onTerminal);
    child.once("close", onTerminal);
    child.once("error", onTerminal);
  });
}

export class AgentTablesProcessManager {
  readonly rootDir: string;
  private readonly defaultTimeoutMs: number;
  private readonly maxWorkers: number;
  private readonly workerScriptPath: string;
  private readonly platform: NodeJS.Platform;
  private readonly slots = new Map<string, ScopeSlot>();
  private requestSeq = 0;
  private disposed = false;

  constructor(options: AgentTablesManagerOptions) {
    this.rootDir = options.rootDir;
    this.defaultTimeoutMs = clampTimeoutMs(options.defaultTimeoutMs, DEFAULT_QUERY_TIMEOUT_MS);
    this.maxWorkers = Math.max(1, Math.floor(options.maxWorkers ?? DEFAULT_MAX_WORKERS));
    this.workerScriptPath = options.workerScriptPath ?? resolveDefaultWorkerScriptPath();
    this.platform = options.platform ?? process.platform;
  }

  getWorkerPid(scopeId: string): number | null {
    const slot = this.slots.get(scopeId);
    if (!slot?.worker || slot.worker.exited) return null;
    return slot.worker.pid;
  }

  async query(input: AgentTablesQueryInput): Promise<AgentTablesQueryResult> {
    this.assertNotDisposed();
    this.validateScopeAndOwner(input.scopeId, input.ownerId);

    const sqlValidation = validateAndClassifySql(input.sql);
    if (!sqlValidation.ok) {
      throw makeError("SQL_NOT_ALLOWED", sqlValidation.reason);
    }
    const paramsValidation = validateSqlParams(input.params);
    if (!paramsValidation.ok) {
      throw makeError("INVALID_INPUT", paramsValidation.message);
    }

    const offset = input.offset ?? 0;
    if (!Number.isInteger(offset) || offset < 0) {
      throw makeError("INVALID_INPUT", "Pagination offset must be a non-negative integer.");
    }
    if (offset > 0 && sqlValidation.statement.kind !== "select") {
      throw makeError(
        "INVALID_INPUT",
        "Non-zero pagination offset is only supported for SELECT queries.",
      );
    }

    const maxRows = clampMaxRows(input.maxRows);
    const maxBytes = clampMaxBytes(input.maxBytes);
    const timeoutMs = clampTimeoutMs(input.timeoutMs, this.defaultTimeoutMs);

    const raw = (await this.runScopeRpc(
      input.scopeId,
      (id) => ({
        id,
        op: "query",
        ownerId: input.ownerId,
        sql: input.sql,
        ...(input.params !== undefined ? { params: input.params } : {}),
        maxRows,
        maxBytes,
        offset,
      }),
      timeoutMs,
    )) as AgentTablesQueryResult;

    return redactAndBoundQueryResult(raw, maxBytes, offset);
  }

  async listTables(input: AgentTablesListTablesInput): Promise<readonly AgentTablesTableSummary[]> {
    this.assertNotDisposed();
    this.validateScopeAndOwner(input.scopeId, input.ownerId);
    const timeoutMs = clampTimeoutMs(input.timeoutMs, this.defaultTimeoutMs);
    return (await this.runScopeRpc(
      input.scopeId,
      (id) => ({ id, op: "listTables", ownerId: input.ownerId }),
      timeoutMs,
    )) as readonly AgentTablesTableSummary[];
  }

  async describeTable(
    input: AgentTablesDescribeTableInput,
  ): Promise<AgentTablesDescribeTableResult> {
    this.assertNotDisposed();
    this.validateScopeAndOwner(input.scopeId, input.ownerId);
    const tableError = validateTableNameValue(input.tableName);
    if (tableError !== null) {
      throw makeError("INVALID_TABLE_NAME", tableError);
    }
    const timeoutMs = clampTimeoutMs(input.timeoutMs, this.defaultTimeoutMs);
    const raw = (await this.runScopeRpc(
      input.scopeId,
      (id) => ({
        id,
        op: "describeTable",
        ownerId: input.ownerId,
        tableName: input.tableName,
      }),
      timeoutMs,
    )) as AgentTablesDescribeTableResult;

    return {
      table: raw.table,
      columns: raw.columns.map((column) => ({
        cid: column.cid,
        name: column.name,
        type: column.type,
        notnull: column.notnull,
        defaultValue:
          column.defaultValue === null ? null : redactAgentTableText(column.defaultValue),
        pk: column.pk,
      })),
    };
  }

  async shareTable(input: AgentTablesShareTableInput): Promise<AgentTablesTableSummary> {
    this.assertNotDisposed();
    this.validateScopeAndOwner(input.scopeId, input.ownerId);
    if (!isValidShareTargetOwnerId(input.targetOwnerId)) {
      throw makeError("INVALID_OWNER_ID", `Invalid targetOwnerId "${input.targetOwnerId}".`);
    }
    if (!isValidAccessLevel(input.access)) {
      throw makeError("INVALID_INPUT", `Invalid access level "${String(input.access)}".`);
    }
    const tableError = validateTableNameValue(input.tableName);
    if (tableError !== null) {
      throw makeError("INVALID_TABLE_NAME", tableError);
    }
    const timeoutMs = clampTimeoutMs(input.timeoutMs, this.defaultTimeoutMs);
    return (await this.runScopeRpc(
      input.scopeId,
      (id) => ({
        id,
        op: "shareTable",
        ownerId: input.ownerId,
        tableName: input.tableName,
        targetOwnerId: input.targetOwnerId,
        access: input.access,
      }),
      timeoutMs,
    )) as AgentTablesTableSummary;
  }

  async unshareTable(input: AgentTablesUnshareTableInput): Promise<AgentTablesTableSummary> {
    this.assertNotDisposed();
    this.validateScopeAndOwner(input.scopeId, input.ownerId);
    if (!isValidShareTargetOwnerId(input.targetOwnerId)) {
      throw makeError("INVALID_OWNER_ID", `Invalid targetOwnerId "${input.targetOwnerId}".`);
    }
    const tableError = validateTableNameValue(input.tableName);
    if (tableError !== null) {
      throw makeError("INVALID_TABLE_NAME", tableError);
    }
    const timeoutMs = clampTimeoutMs(input.timeoutMs, this.defaultTimeoutMs);
    return (await this.runScopeRpc(
      input.scopeId,
      (id) => ({
        id,
        op: "unshareTable",
        ownerId: input.ownerId,
        tableName: input.tableName,
        targetOwnerId: input.targetOwnerId,
      }),
      timeoutMs,
    )) as AgentTablesTableSummary;
  }

  async closeScope(scopeId: string): Promise<void> {
    if (!isValidScopeId(scopeId)) {
      throw makeError("INVALID_SCOPE_ID", `Invalid scopeId "${scopeId}".`);
    }
    const slot = this.slots.get(scopeId);
    if (!slot) return;
    await this.stopWorker(slot, {
      force: slot.worker?.pending !== null,
      reason: makeError("SERVICE_CLOSED", `Agent tables scope "${scopeId}" was closed.`),
    });
    if (slot.activeOps === 0 && slot.worker === null) {
      this.slots.delete(scopeId);
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const shutdownError = makeError("SERVICE_CLOSED", "AgentTablesService shut down.");
    const slots = [...this.slots.values()];
    this.slots.clear();
    await Promise.allSettled(
      slots.map((slot) =>
        this.stopWorker(slot, {
          force: slot.worker?.pending !== null,
          reason: shutdownError,
        }),
      ),
    );
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw makeError("SERVICE_CLOSED", "AgentTablesService has been shut down.");
    }
  }

  private validateScopeAndOwner(scopeId: string, ownerId: string): void {
    if (!isValidScopeId(scopeId)) {
      throw makeError(
        "INVALID_SCOPE_ID",
        `Invalid scopeId "${scopeId}": must match /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.`,
      );
    }
    if (!isValidOwnerId(ownerId)) {
      throw makeError(
        "INVALID_OWNER_ID",
        `Invalid ownerId "${ownerId}": must match /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.`,
      );
    }
  }

  private getOrCreateSlot(scopeId: string): ScopeSlot {
    let slot = this.slots.get(scopeId);
    if (!slot) {
      slot = {
        scopeId,
        worker: null,
        queueTail: Promise.resolve(),
        activeOps: 0,
        lastUsedAt: Date.now(),
      };
      this.slots.set(scopeId, slot);
    }
    return slot;
  }

  private async evictIdleWorkerIfAtCapacity(exceptScopeId: string): Promise<void> {
    let activeCount = 0;
    let oldestIdle: ScopeSlot | null = null;
    for (const [scopeId, slot] of this.slots) {
      if (slot.worker && !slot.worker.exited) {
        activeCount += 1;
        if (
          scopeId !== exceptScopeId &&
          slot.activeOps === 0 &&
          slot.worker.pending === null &&
          (oldestIdle === null || slot.lastUsedAt < oldestIdle.lastUsedAt)
        ) {
          oldestIdle = slot;
        }
      } else if (scopeId !== exceptScopeId && slot.activeOps === 0) {
        this.slots.delete(scopeId);
      }
    }
    if (activeCount >= this.maxWorkers && oldestIdle !== null) {
      await this.stopWorker(oldestIdle, { force: false });
      if (oldestIdle.activeOps === 0 && oldestIdle.worker === null) {
        this.slots.delete(oldestIdle.scopeId);
      }
    }
  }

  private async runScopeRpc(
    scopeId: string,
    buildRequest: (id: string) => WorkerRpcRequest,
    timeoutMs: number,
  ): Promise<unknown> {
    let realRootDir: string;
    try {
      const resolved = await resolveContainedScopeDbPath(this.rootDir, scopeId, this.platform);
      realRootDir = resolved.realRootDir;
    } catch (error) {
      if (error instanceof AgentTablesPathError) {
        throw makeError(error.code, error.message, error);
      }
      throw makeError(
        "PATH_CONTAINMENT_VIOLATION",
        error instanceof Error ? error.message : String(error),
        error,
      );
    }

    const slot = this.getOrCreateSlot(scopeId);
    slot.activeOps += 1;

    const execute = async (): Promise<unknown> => {
      try {
        this.assertNotDisposed();
        slot.lastUsedAt = Date.now();
        const worker = await this.ensureWorker(slot, realRootDir);
        const id = `req-${++this.requestSeq}`;
        const request = buildRequest(id);
        return await this.sendRpcWithTimeout(slot, worker, request, timeoutMs);
      } finally {
        slot.lastUsedAt = Date.now();
        slot.activeOps -= 1;
        if (
          slot.activeOps === 0 &&
          (slot.worker === null || slot.worker.exited) &&
          this.slots.get(scopeId) === slot
        ) {
          this.slots.delete(scopeId);
        }
      }
    };

    const previous = slot.queueTail;
    let releaseQueue!: () => void;
    slot.queueTail = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });

    await previous;
    try {
      return await execute();
    } finally {
      releaseQueue();
    }
  }

  private async ensureWorker(slot: ScopeSlot, realRootDir: string): Promise<ActiveWorker> {
    if (
      slot.worker &&
      !slot.worker.exited &&
      !slot.worker.stopping &&
      !slot.worker.child.stdin.destroyed
    ) {
      return slot.worker;
    }
    await this.evictIdleWorkerIfAtCapacity(slot.scopeId);
    const worker = await this.spawnScopeWorker(slot, realRootDir);
    if (this.disposed) {
      slot.worker = worker;
      await this.stopWorker(slot, { force: true });
      throw makeError("SERVICE_CLOSED", "AgentTablesService shut down during worker startup.");
    }
    slot.worker = worker;
    return worker;
  }

  private async spawnScopeWorker(slot: ScopeSlot, realRootDir: string): Promise<ActiveWorker> {
    const child = spawnProcess(
      process.execPath,
      [this.workerScriptPath, "--scope-id", slot.scopeId, "--root-dir", realRootDir],
      {
        stdio: "pipe",
        ownProcessGroup: true,
        env: buildWorkerEnvironment(),
        platform: this.platform,
      },
    );

    const active: ActiveWorker = {
      child,
      pid: child.pid ?? -1,
      scopeId: slot.scopeId,
      pending: null,
      exited: false,
      stopping: false,
      stderrSnippet: "",
    };

    let readySettled = false;
    let resolveReady!: () => void;
    let rejectReady!: (error: AgentTablesError) => void;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    const readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    const clearStartupTimer = (): void => {
      if (startupTimer !== undefined) {
        clearTimeout(startupTimer);
        startupTimer = undefined;
      }
    };

    const settleReadySuccess = (): void => {
      if (readySettled) return;
      readySettled = true;
      clearStartupTimer();
      resolveReady();
    };

    const settleReadyError = (error: AgentTablesError): void => {
      if (readySettled) return;
      readySettled = true;
      clearStartupTimer();
      rejectReady(error);
    };

    const stderrDecoder = new StringDecoder("utf8");
    let stderrBytes = 0;
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_STDERR_BYTES) return;
      const remaining = MAX_STDERR_BYTES - stderrBytes;
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrBytes += slice.byteLength;
      active.stderrSnippet += stderrDecoder.write(slice);
    });

    child.stdin.on("error", () => {
      // Handled via exit/pending failure paths.
    });

    const lineChunks: Buffer[] = [];
    let lineBytes = 0;
    let protocolFailed = false;

    const resetLineBuffer = (): void => {
      lineChunks.length = 0;
      lineBytes = 0;
    };

    const failProtocol = (message: string): void => {
      if (protocolFailed) return;
      protocolFailed = true;
      resetLineBuffer();
      active.stopping = true;
      if (slot.worker === active) {
        slot.worker = null;
      }
      const err = makeError("PROTOCOL_ERROR", message);
      // Settle startup readiness immediately so `exit` from SIGKILL cannot replace
      // PROTOCOL_ERROR with WORKER_UNAVAILABLE; spawnScopeWorker's catch awaits forceKillChild.
      settleReadyError(err);
      const pending = active.pending;
      active.pending = null;
      void this.forceKillChild(child)
        .catch(() => undefined)
        .finally(() => {
          if (pending) {
            pending.reject(err);
          }
        });
    };

    const handleStdoutLine = (line: string): boolean => {
      if (line.length === 0) return true;
      let message: WorkerRpcMessage;
      try {
        message = JSON.parse(line) as WorkerRpcMessage;
      } catch {
        failProtocol("Worker emitted malformed JSON message.");
        return false;
      }

      if (message.type === "ready") {
        settleReadySuccess();
        return true;
      }

      if (message.type === "response" && active.pending && active.pending.id === message.id) {
        const pending = active.pending;
        active.pending = null;
        if (message.ok) {
          pending.resolve(message.result);
        } else {
          pending.reject(makeError(message.code, message.message));
        }
      }
      return true;
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (protocolFailed || chunk.byteLength === 0) return;

      let offset = 0;
      while (offset < chunk.byteLength) {
        const newlineIndex = chunk.indexOf(0x0a, offset);
        if (newlineIndex === -1) {
          const tailLen = chunk.byteLength - offset;
          if (lineBytes + tailLen > MAX_RPC_MESSAGE_BYTES) {
            failProtocol("Worker response exceeded maximum RPC frame size.");
            return;
          }
          lineChunks.push(offset === 0 ? chunk : chunk.subarray(offset));
          lineBytes += tailLen;
          return;
        }

        const partLen = newlineIndex - offset;
        if (lineBytes + partLen > MAX_RPC_MESSAGE_BYTES) {
          failProtocol("Worker response exceeded maximum RPC frame size.");
          return;
        }

        let line: string;
        if (lineChunks.length === 0) {
          line = chunk.toString("utf8", offset, newlineIndex).trim();
        } else {
          if (partLen > 0) {
            lineChunks.push(chunk.subarray(offset, newlineIndex));
          }
          line = Buffer.concat(lineChunks, lineBytes + partLen)
            .toString("utf8")
            .trim();
          resetLineBuffer();
        }

        if (!handleStdoutLine(line)) return;
        offset = newlineIndex + 1;
      }
    });

    const releaseDeadSlot = (): void => {
      resetLineBuffer();
      if (slot.worker === active) slot.worker = null;
      if (slot.activeOps === 0 && this.slots.get(slot.scopeId) === slot) {
        this.slots.delete(slot.scopeId);
      }
    };

    child.once("error", (error) => {
      active.exited = true;
      releaseDeadSlot();
      const wrapped = makeError(
        "WORKER_UNAVAILABLE",
        `Failed to spawn agent-tables worker: ${error.message}`,
        error,
      );
      settleReadyError(wrapped);
      if (active.pending) {
        const pending = active.pending;
        active.pending = null;
        pending.reject(wrapped);
      }
    });

    child.once("exit", (code, signal) => {
      active.exited = true;
      active.stderrSnippet += stderrDecoder.end();
      releaseDeadSlot();
      const detail = active.stderrSnippet.trim()
        ? ` (${active.stderrSnippet.trim().split("\n")[0]})`
        : "";
      const exitError = makeError(
        "WORKER_UNAVAILABLE",
        `Agent-tables worker exited unexpectedly (code=${String(code)}, signal=${String(signal)})${detail}.`,
      );
      settleReadyError(exitError);
      if (active.pending) {
        const pending = active.pending;
        active.pending = null;
        pending.reject(exitError);
      }
    });

    startupTimer = setTimeout(() => {
      startupTimer = undefined;
      settleReadyError(
        makeError(
          "WORKER_UNAVAILABLE",
          `Agent-tables worker did not become ready within ${WORKER_STARTUP_TIMEOUT_MS} ms.`,
        ),
      );
    }, WORKER_STARTUP_TIMEOUT_MS);
    startupTimer.unref?.();

    try {
      await readyPromise;
      return active;
    } catch (error) {
      await this.forceKillChild(child).catch(() => undefined);
      throw error;
    } finally {
      clearStartupTimer();
    }
  }

  private async sendRpcWithTimeout(
    slot: ScopeSlot,
    worker: ActiveWorker,
    request: WorkerRpcRequest,
    timeoutMs: number,
  ): Promise<unknown> {
    const serialized = `${JSON.stringify(request)}\n`;
    if (Buffer.byteLength(serialized, "utf8") > MAX_RPC_MESSAGE_BYTES) {
      throw makeError("INVALID_INPUT", "RPC request exceeds maximum frame size.");
    }
    if (worker.exited || worker.stopping || worker.child.stdin.destroyed) {
      throw makeError("WORKER_UNAVAILABLE", "Agent-tables worker is not available.");
    }

    let settled = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    return await new Promise<unknown>((resolve, reject) => {
      const cleanup = () => {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
      };

      const finishResolve = (value: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };

      const finishReject = (error: AgentTablesError) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };

      worker.pending = {
        id: request.id,
        resolve: finishResolve,
        reject: finishReject,
      };

      timeoutTimer = setTimeout(() => {
        timeoutTimer = undefined;
        if (settled) return;
        settled = true;
        worker.pending = null;
        const timeoutError = makeError(
          "QUERY_TIMEOUT",
          `Query timed out after ${timeoutMs} ms; worker process was forcibly terminated.`,
        );
        // Ensure the runaway worker is completely killed and reaped BEFORE rejecting
        // so zero orphan processes remain and the next query can safely open the DB.
        void this.stopWorker(slot, { force: true, targetWorker: worker })
          .catch(() => undefined)
          .finally(() => reject(timeoutError));
      }, timeoutMs);
      timeoutTimer.unref?.();

      try {
        worker.child.stdin.write(serialized, (writeError) => {
          if (writeError && !settled) {
            worker.pending = null;
            finishReject(
              makeError("WORKER_UNAVAILABLE", "Failed to write request to agent-tables worker."),
            );
          }
        });
      } catch (writeError) {
        worker.pending = null;
        finishReject(
          makeError(
            "WORKER_UNAVAILABLE",
            "Failed to write request to agent-tables worker.",
            writeError,
          ),
        );
      }
    });
  }

  private async forceKillChild(child: ChildProcessWithoutNullStreams): Promise<void> {
    try {
      child.stdin.destroy();
    } catch {
      // Ignore already-closed stdin.
    }
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      signalOwnedChildProcess(child, "SIGKILL", this.platform);
    }
    await teardownChildProcessTree(child, (input) =>
      teardownProviderProcessTree(
        {
          ...input,
          termGraceMs: 50,
          forceExitMs: 1_500,
        },
        { platform: this.platform },
      ),
    ).catch(() => undefined);
  }

  private async stopWorker(
    slot: ScopeSlot,
    options: {
      readonly force: boolean;
      readonly reason?: AgentTablesError | undefined;
      readonly targetWorker?: ActiveWorker | undefined;
    },
  ): Promise<void> {
    const worker = options.targetWorker ?? slot.worker;
    if (!worker) return;
    if (slot.worker === worker) {
      slot.worker = null;
    }
    if (worker.stopping) {
      if (worker.exited || worker.child.exitCode !== null || worker.child.signalCode !== null) {
        return;
      }
      if (options.force) {
        await this.forceKillChild(worker.child);
        return;
      }
      await waitForExitOrTimeout(worker.child, 1_500);
      return;
    }
    worker.stopping = true;

    if (worker.pending) {
      const pending = worker.pending;
      worker.pending = null;
      pending.reject(
        options.reason ?? makeError("WORKER_UNAVAILABLE", "Agent-tables worker stopped."),
      );
    }

    if (worker.exited || worker.child.exitCode !== null || worker.child.signalCode !== null) {
      return;
    }

    if (options.force) {
      await this.forceKillChild(worker.child);
      return;
    }

    try {
      worker.child.stdin.end();
    } catch {
      // Ignore already-closed stdin.
    }

    const exitedGracefully = await waitForExitOrTimeout(worker.child, GRACEFUL_CLOSE_WAIT_MS);
    if (exitedGracefully) return;

    await teardownChildProcessTree(worker.child, (input) =>
      teardownProviderProcessTree(
        {
          ...input,
          termGraceMs: 300,
          forceExitMs: 1_500,
        },
        { platform: this.platform },
      ),
    ).catch(() => undefined);
  }
}
