// FILE: cliProcessRunner.ts
// Purpose: Hardened process runner for `op` and `bw` CLIs using `@qooqi/shared/processRuntime`
//          with argv arrays only, stripped Qooqi control-plane env, bounded stdio, and tree teardown.
// Layer: Server external password vaults runtime

import type { ChildProcessWithoutNullStreams } from "node:child_process";

import {
  EXTERNAL_VAULT_DEFAULT_TIMEOUT_MS,
  EXTERNAL_VAULT_MAX_TIMEOUT_MS,
  EXTERNAL_VAULT_MIN_TIMEOUT_MS,
} from "@qooqi/contracts";
import { signalOwnedChildProcess, spawnProcess } from "@qooqi/shared/processRuntime";

import {
  teardownChildProcessTree,
  teardownProviderProcessTree,
} from "../platform/supervisedProcessTeardown.ts";
import {
  stripQooqiControlPlaneEnvironment,
  withoutProviderCredentialEnvironment,
} from "../providerChildEnvironment.ts";
import { ExternalPasswordVaultError, scrubVaultDiagnosticText } from "./errors.ts";

export const EXTERNAL_VAULT_MAX_STDOUT_BYTES = 4 * 1024 * 1024;
export const EXTERNAL_VAULT_MAX_STDERR_BYTES = 16 * 1024;

export interface VaultCliRunRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly maxStdoutBytes?: number | undefined;
  readonly maxStderrBytes?: number | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface VaultCliRunResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type VaultCliRunner = (request: VaultCliRunRequest) => Promise<VaultCliRunResult>;

export function clampVaultCliTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
    return EXTERNAL_VAULT_DEFAULT_TIMEOUT_MS;
  }
  return Math.min(
    EXTERNAL_VAULT_MAX_TIMEOUT_MS,
    Math.max(EXTERNAL_VAULT_MIN_TIMEOUT_MS, Math.floor(timeoutMs)),
  );
}

/**
 * Strips Qooqi control-plane keys (`QOOQI_*`), inherited runtime injection hooks
 * (`NODE_OPTIONS`, `BUN_OPTIONS`, `ELECTRON_RUN_AS_NODE`, etc.), LLM provider credentials,
 * and ambient `OP_VAULT` defaults so vault CLIs never inherit unexpected authority or vault scopes.
 */
export function buildVaultCliEnvironment(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const sanitized = withoutProviderCredentialEnvironment(
    stripQooqiControlPlaneEnvironment(baseEnv),
  );
  return Object.fromEntries(
    Object.entries(sanitized).filter(([key]) => key.toUpperCase() !== "OP_VAULT"),
  );
}

function assertSafeArgv(command: string, args: readonly string[]): void {
  if (command.length === 0 || command.includes("\0")) {
    throw new ExternalPasswordVaultError({
      code: "INVALID_CONFIG",
      message: "Vault CLI command must be a non-empty executable path without NUL bytes.",
    });
  }
  for (const arg of args) {
    if (arg.includes("\0")) {
      throw new ExternalPasswordVaultError({
        code: "INVALID_INPUT",
        message: "Vault CLI arguments must not contain NUL bytes.",
      });
    }
  }
}

async function forceTeardownCliChild(
  child: ChildProcessWithoutNullStreams,
  platform: NodeJS.Platform,
): Promise<void> {
  try {
    child.stdin.destroy();
  } catch {
    // Ignore already-closed stdin.
  }
  try {
    if (child.exitCode === null && child.signalCode === null) {
      signalOwnedChildProcess(child, "SIGKILL", platform);
    }
    await teardownChildProcessTree(child, (input) =>
      teardownProviderProcessTree(
        {
          ...input,
          termGraceMs: 50,
          forceExitMs: 1_500,
        },
        { platform },
      ),
    ).catch(() => undefined);
  } finally {
    child.stdout.destroy();
    child.stderr.destroy();
  }
}

/**
 * Default process runner that spawns `op` / `bw` strictly through `@qooqi/shared/processRuntime`
 * with argv arrays only (never shell strings), enforces hard timeouts with supervised process-tree
 * teardown, and caps captured stdout/stderr bytes.
 */
export async function defaultVaultCliRunner(
  request: VaultCliRunRequest,
): Promise<VaultCliRunResult> {
  assertSafeArgv(request.command, request.args);
  const timeoutMs = clampVaultCliTimeoutMs(request.timeoutMs);
  const maxStdoutBytes = request.maxStdoutBytes ?? EXTERNAL_VAULT_MAX_STDOUT_BYTES;
  const maxStderrBytes = request.maxStderrBytes ?? EXTERNAL_VAULT_MAX_STDERR_BYTES;
  const platform = request.platform ?? process.platform;

  if (request.signal?.aborted) {
    throw new ExternalPasswordVaultError({
      code: "CLI_TIMEOUT",
      message: "Vault CLI invocation was aborted before launch.",
    });
  }

  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawnProcess(request.command, request.args, {
      stdio: "pipe",
      ownProcessGroup: true,
      env: request.env,
      platform,
    });
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    throw new ExternalPasswordVaultError({
      code: code === "ENOENT" ? "CLI_NOT_FOUND" : "CLI_EXECUTION_FAILED",
      message:
        code === "ENOENT"
          ? `External vault CLI "${request.command}" was not found.`
          : `Failed to launch external vault CLI: ${scrubVaultDiagnosticText(cause instanceof Error ? cause.message : String(cause))}`,
    });
  }

  child.stdin.on("error", () => {
    // Ignore EPIPE when child exits before stdin closes.
  });
  child.stdout.on("error", () => {
    // Ignore stream errors during forced teardown.
  });
  child.stderr.on("error", () => {
    // Ignore stream errors during forced teardown.
  });
  try {
    child.stdin.end();
  } catch {
    // Ignore already-closed stdin.
  }

  return await new Promise<VaultCliRunResult>((resolve, reject) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanupListeners = () => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      request.signal?.removeEventListener("abort", onAbort);
    };

    const finishResolve = (result: VaultCliRunResult) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolve(result);
    };

    const finishReject = (error: ExternalPasswordVaultError) => {
      if (settled) return;
      settled = true;
      stdoutChunks.length = 0;
      stderrChunks.length = 0;
      cleanupListeners();
      reject(error);
    };

    const terminateAndReject = (error: ExternalPasswordVaultError) => {
      if (settled) return;
      settled = true;
      stdoutChunks.length = 0;
      stderrChunks.length = 0;
      cleanupListeners();
      void forceTeardownCliChild(child, platform).finally(() => {
        reject(error);
      });
    };

    const onAbort = () => {
      terminateAndReject(
        new ExternalPasswordVaultError({
          code: "CLI_TIMEOUT",
          message: "External vault CLI command was aborted.",
        }),
      );
    };

    if (request.signal?.aborted) {
      onAbort();
      return;
    }
    request.signal?.addEventListener("abort", onAbort, { once: true });

    timeoutTimer = setTimeout(() => {
      terminateAndReject(
        new ExternalPasswordVaultError({
          code: "CLI_TIMEOUT",
          message: `External vault CLI command timed out after ${timeoutMs} ms.`,
        }),
      );
    }, timeoutMs);
    timeoutTimer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > maxStdoutBytes) {
        terminateAndReject(
          new ExternalPasswordVaultError({
            code: "CLI_OUTPUT_TOO_LARGE",
            message: "External vault CLI stdout exceeded the maximum allowed size.",
          }),
        );
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (settled || stderrBytes >= maxStderrBytes) return;
      const remaining = maxStderrBytes - stderrBytes;
      const bounded = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrBytes += bounded.byteLength;
      stderrChunks.push(bounded);
    });

    child.on("error", (cause) => {
      const code = (cause as NodeJS.ErrnoException).code;
      finishReject(
        new ExternalPasswordVaultError({
          code: code === "ENOENT" ? "CLI_NOT_FOUND" : "CLI_EXECUTION_FAILED",
          message:
            code === "ENOENT"
              ? `External vault CLI "${request.command}" was not found.`
              : `External vault CLI failed to spawn: ${scrubVaultDiagnosticText(cause.message)}`,
        }),
      );
    });

    child.once("close", (exitCode, signal) => {
      finishResolve({
        exitCode,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

/**
 * Formats a concise, secret-redacted first line of stderr for CLI error reporting.
 * Never includes stdout.
 */
export function formatRedactedStderrSnippet(stderr: string, maxLength = 240): string {
  const firstLine = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return "";
  const redacted = scrubVaultDiagnosticText(firstLine);
  return redacted.length > maxLength ? `${redacted.slice(0, maxLength)}...` : redacted;
}
