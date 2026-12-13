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
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.removeListener("exit", onExit);
      resolve(child.exitCode !== null || child.signalCode !== null);
    }, timeoutMs);
    timer.unref();
    child.once("exit", onExit);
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
    for (const slot of this.slots.values()) {
      if (slot.worker && !slot.worker.exited) {
        activeCount += 1;
        if (
          slot.scopeId !== exceptScopeId &&
          slot.activeOps === 0 &&
          slot.worker.pending === null &&
          (oldestIdle === null || slot.lastUsedAt < oldestIdle.lastUsedAt)
        ) {
          oldestIdle = slot;
        }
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
    if (slot.worker && !slot.worker.exited && !slot.worker.stopping) {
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
    const readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    const settleReadyError = (error: AgentTablesError): void => {
      if (readySettled) return;
      readySettled = true;
      rejectReady(error);
    };

    child.stderr.on("data", (chunk: Buffer) => {
      if (Buffer.byteLength(active.stderrSnippet, "utf8") < MAX_STDERR_BYTES) {
        active.stderrSnippet = `${active.stderrSnippet}${chunk.toString("utf8")}`.slice(
          0,
          MAX_STDERR_BYTES,
        );
      }
    });

    child.stdin.on("error", () => {
      // Handled via exit/pending failure paths.
    });

    const decoder = new StringDecoder("utf8");
    let buffered = "";

    child.stdout.on("data", (chunk: Buffer) => {
      buffered += decoder.write(chunk);
      if (Buffer.byteLength(buffered, "utf8") > MAX_RPC_MESSAGE_BYTES) {
        buffered = "";
        const err = makeError("PROTOCOL_ERROR", "Worker response exceeded maximum RPC frame size.");
        settleReadyError(err);
        if (active.pending) {
          const pending = active.pending;
          active.pending = null;
          pending.reject(err);
        }
        void this.forceKillChild(child);
        return;
      }

      let newlineIndex: number;
      while ((newlineIndex = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, newlineIndex).trim();
        buffered = buffered.slice(newlineIndex + 1);
        if (line.length === 0) continue;

        let message: WorkerRpcMessage;
        try {
          message = JSON.parse(line) as WorkerRpcMessage;
        } catch {
          const err = makeError("PROTOCOL_ERROR", "Worker emitted malformed JSON message.");
          settleReadyError(err);
          if (active.pending) {
            const pending = active.pending;
            active.pending = null;
            pending.reject(err);
          }
          void this.forceKillChild(child);
          return;
        }

        if (message.type === "ready") {
          if (!readySettled) {
            readySettled = true;
            resolveReady();
          }
          continue;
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
      }
    });

    child.once("error", (error) => {
      active.exited = true;
      if (slot.worker === active) slot.worker = null;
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
      if (slot.worker === active) slot.worker = null;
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

    const startupTimer = setTimeout(() => {
      settleReadyError(
        makeError(
          "WORKER_UNAVAILABLE",
          `Agent-tables worker did not become ready within ${WORKER_STARTUP_TIMEOUT_MS} ms.`,
        ),
      );
    }, WORKER_STARTUP_TIMEOUT_MS);
    startupTimer.unref();

    try {
      await readyPromise;
      return active;
    } catch (error) {
      await this.forceKillChild(child).catch(() => undefined);
      throw error;
    } finally {
      clearTimeout(startupTimer);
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
      timeoutTimer.unref();

      worker.child.stdin.write(serialized, (writeError) => {
        if (writeError && !settled) {
          worker.pending = null;
          finishReject(
            makeError("WORKER_UNAVAILABLE", "Failed to write request to agent-tables worker."),
          );
        }
      });
    });
  }

  private async forceKillChild(child: ChildProcessWithoutNullStreams): Promise<void> {
    try {
      child.stdin.destroy();
    } catch {
      // Ignore already-closed stdin.
    }
    if (child.exitCode === null && child.signalCode === null) {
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
